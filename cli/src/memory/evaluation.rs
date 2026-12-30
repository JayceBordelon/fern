//! Everyday situations with a known right answer, for scoring a ranker or a change to the learning rules.
//! Each case runs offline on its own database and folder with a fixed clock, so the same code always gives
//! the same report. Reports name failures only.
//!
//! See them with `cargo test memory::evaluation -- --nocapture`.
use super::{
    Note, apply_at,
    recall::{Lexical, Match, Ranker},
    tests::{DAY, HERE, Names, OTHER, project},
};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const CASES: &str = include_str!("cases.json");
/// What shared words and known topics can't tell. A better ranker shortens this list.
const KNOWN: [&str; 3] = [
    "a paraphrase",
    "an implied subject",
    "the same word with another meaning",
];

#[derive(Deserialize)]
struct Case {
    name: String,
    /// Requests sent in order. `in` moves one to another workspace, `later` to the next day.
    events: Vec<Value>,
    message: String,
    /// The notes to offer for the message, best first.
    #[serde(default)]
    offers: Vec<String>,
    /// The suggestions that may ask to be confirmed.
    #[serde(default)]
    ready: Vec<String>,
}

/// One way to run every case.
struct Arm<'a> {
    ranker: &'a dyn Ranker,
    /// Hears only what went wrong, the way worker routing does, and nothing about what helped.
    failures_only: bool,
}

#[derive(Debug, PartialEq)]
struct Report {
    cases: usize,
    /// Each failed case with what it gave instead.
    failed: BTreeMap<String, String>,
}

fn run(arm: &Arm<'_>) -> Result<Report> {
    let cases: Vec<Case> = serde_json::from_str(CASES)?;
    let mut failed = BTreeMap::new();
    for case in &cases {
        let (offers, ready) = replay(case, arm).with_context(|| case.name.clone())?;
        if (&offers, &ready) != (&case.offers, &case.ready) {
            failed.insert(
                case.name.clone(),
                format!("offered {offers:?} and suggested {ready:?}"),
            );
        }
    }
    let cases = cases.len();
    Ok(Report { cases, failed })
}

fn replay(case: &Case, arm: &Arm<'_>) -> Result<(Vec<String>, Vec<String>)> {
    let mut conn = Connection::open_in_memory()?;
    conn.execute_batch(super::SCHEMA)?;
    let home = tempfile::tempdir()?;
    let mut names = Names::default();
    let mut now = 1_798_000_000_000;
    let mut send = |request: &Value| -> Result<Value> {
        now += if request["later"] == true { DAY } else { 1000 };
        let mut request = names.full(request.clone());
        request["profile_id"] = "local".into();
        let workspace = match request["in"] == "other" {
            true => OTHER,
            false => HERE,
        };
        request["workspace_id"] = workspace.into();
        let project = project(workspace);
        let reply = apply_at(&mut conn, home.path(), &project, &request, now, arm.ranker)?;
        let reply = names.short(&reply);
        // A refused event would leave the case testing something else.
        ensure!(reply["refused"].is_null(), "{request} was refused");
        ensure!(reply["conflicts"].is_null(), "{request} needs a choice");
        Ok(reply)
    };
    for event in &case.events {
        if arm.failures_only && event["kind"] == "helpful" {
            continue;
        }
        send(event)?;
    }
    let texts = |rows: &Value, wanted: fn(&Value) -> bool| {
        let rows = rows.as_array().into_iter().flatten();
        rows.filter(|row| wanted(row))
            .filter_map(|row| row["text"].as_str().map(str::to_owned))
            .collect::<Vec<_>>()
    };
    let offer = send(&json!({"op": "recall", "query": case.message, "stage": "chat"}))?;
    let list = send(&json!({"op": "list"}))?;
    Ok((
        texts(&offer["items"], |_| true),
        texts(&list["suggestions"], |row| row["ready"] == true),
    ))
}

/// Cases that only one of the two fails: those the candidate breaks, then those it fixes.
fn compare<'a>(baseline: &'a Report, candidate: &'a Report) -> (Vec<&'a str>, Vec<&'a str>) {
    let only = |this: &'a Report, that: &Report| {
        let names = this.failed.keys().map(String::as_str);
        names
            .filter(|name| !that.failed.contains_key(*name))
            .collect()
    };
    (only(candidate, baseline), only(baseline, candidate))
}

fn print(name: &str, report: &Report) {
    let passed = report.cases - report.failed.len();
    println!("{name}: {passed} of {} passed", report.cases);
    for (case, got) in &report.failed {
        println!("  {case}: {got}");
    }
}

#[test]
fn the_baseline_repeats_and_fails_only_known_cases() -> Result<()> {
    let arm = Arm {
        ranker: &Lexical,
        failures_only: false,
    };
    let report = run(&arm)?;
    print("baseline", &report);
    assert_eq!(report.failed.keys().collect::<Vec<_>>(), KNOWN);
    assert_eq!(run(&arm)?, report);
    Ok(())
}

#[test]
fn hearing_only_failures_does_worse() -> Result<()> {
    let [baseline, failures] = [false, true].map(|failures_only| {
        run(&Arm {
            ranker: &Lexical,
            failures_only,
        })
    });
    let (baseline, failures) = (baseline?, failures?);
    print("failures only", &failures);
    let (broken, fixed) = compare(&baseline, &failures);
    assert_eq!(
        broken,
        [
            "a helpful note breaks a tie",
            "a helpful note outweighs two corrections"
        ]
    );
    assert!(fixed.is_empty(), "{fixed:?}");
    Ok(())
}

/// Stands in for a candidate that forgets everything, to show the comparison would catch it.
struct Silent;
impl Ranker for Silent {
    fn rank(&self, _: &str, notes: &[&Note]) -> Vec<Option<Match>> {
        notes.iter().map(|_| None).collect()
    }
}

#[test]
fn a_weaker_ranker_shows_up_as_broken_cases() -> Result<()> {
    let [baseline, silent] = [&Lexical as &dyn Ranker, &Silent].map(|ranker| {
        run(&Arm {
            ranker,
            failures_only: false,
        })
    });
    let (baseline, silent) = (baseline?, silent?);
    let (broken, fixed) = compare(&baseline, &silent);
    assert!(broken.contains(&"a shared word"));
    // Saying nothing is right exactly where the baseline says too much.
    assert_eq!(fixed, ["the same word with another meaning"]);
    Ok(())
}

#[test]
fn selective_recall_filters_ambiguous_matches_without_regressions() -> Result<()> {
    let baseline = run(&Arm {
        ranker: &Lexical,
        failures_only: false,
    })?;
    let selective = run(&Arm {
        ranker: &super::recall::Selective,
        failures_only: false,
    })?;
    print("selective", &selective);
    let (broken, fixed) = compare(&baseline, &selective);
    assert!(broken.is_empty(), "{broken:?}");
    assert!(fixed.contains(&"the same word with another meaning"));
    Ok(())
}
