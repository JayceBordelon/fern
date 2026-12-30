//! The criteria of a task and their grades. They stay between the Orchestrator and the user: an agent
//! gets a clear task and never hears that its work is graded. Work is accepted once every criterion has
//! a pass with evidence about the work as it is now. All of this stays on this machine: no text here
//! reaches a log, a failure report, telemetry or sync. `tasks` stores what these rules decide.
use crate::{
    store::{attempts::Tally, tasks::Task},
    tasks::only_fields,
};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeSet, io::Read, path::Path, sync::LazyLock};

/// A kind of work in the library has up to 12 criteria, and the rules of the project come on top.
pub(crate) const MAX_CRITERIA: usize = 16;
const MAX_ID: usize = 12;
/// About twice the longest text in the library and the graded samples (162 characters).
const MAX_TEXT: usize = 300;
/// A command with the lines of its output that matter, or some places in files.
const MAX_EVIDENCE: usize = 1000;
/// For the rules of the project and the user, which no area of the library covers.
const PROJECT: &str = "project";

static LIBRARY: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../prompts/rubric-library.json"))
        .expect("prompts/rubric-library.json")
});

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Grade {
    Pass,
    Fail,
    /// The grader could not tell. Its evidence says what is missing.
    Unknown,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Look {
    pub by: String,
    pub evidence: String,
}

/// Where a criterion comes from. Without one it would ask for something nobody said.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Basis {
    /// `task`, `project` or `practice`.
    pub kind: String,
    /// The words of the task, the file with the rule, or the title of the library entry.
    pub text: String,
}

/// What a basis is checked against.
pub(crate) struct Said<'a> {
    /// The task and what the agent was told since.
    pub text: &'a str,
    /// Where the agent works, for the files of the project.
    pub dir: &'a Path,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Criterion {
    pub id: String,
    /// An area of the library or `project`. The only word about a criterion that other runs read.
    pub area: String,
    /// One sentence that is true or false.
    pub pass: String,
    pub check: String,
    pub basis: Basis,
    pub result: Option<Grade>,
    pub evidence: Option<String>,
    /// Who checked it: the grader, or the agent it had check this.
    pub by: Option<String>,
    /// The second look at a fail. Without it the fail is still to be confirmed.
    pub confirmed: Option<Look>,
    /// What the agent reads when this goes back: what is wrong, where, and what is required.
    pub follow_up: Option<String>,
    /// The agent has worked on since this result, so it says nothing about the work as it is now.
    pub stale: bool,
}

impl Criterion {
    fn now(&self, grade: Grade) -> bool {
        self.result == Some(grade) && !self.stale
    }
    fn passes(&self) -> bool {
        self.now(Grade::Pass) && self.evidence.as_ref().is_some_and(|e| !e.is_empty())
    }
    /// The evidence of the latest look.
    fn proof(&self) -> &str {
        let second = self.confirmed.as_ref().map(|look| &look.evidence);
        second.or(self.evidence.as_ref()).map_or("", String::as_str)
    }
    fn line(&self) -> String {
        format!(
            "- {} ({}): {} Check: {}",
            self.id, self.area, self.pass, self.check
        )
    }
}

/// How a criterion was changed, added or dropped after the task was queued.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Change {
    pub id: String,
    /// `changed`, `added` or `dropped`.
    pub action: String,
    pub reason: String,
    /// `{area, pass, check, basis, result, evidence}` before. Null for an added one.
    pub old: Value,
    pub by: String,
    pub at_ms: i64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Failed {
    pub id: String,
    pub area: String,
    pub evidence: String,
    pub follow_up: String,
}

/// Work that went back, to the same agent or to a new one.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Return {
    pub agent: String,
    pub model: String,
    pub branch: Option<String>,
    pub attempt: i64,
    pub at_ms: i64,
    pub failed: Vec<Failed>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Rubric {
    pub criteria: Vec<Criterion>,
    pub changes: Vec<Change>,
    pub returns: Vec<Return>,
    /// The latest grade.
    pub graded_ms: Option<i64>,
    /// Every criterion passed. A single fail on accepted work is only a doubt: this stays until a
    /// second look confirms it.
    pub accepted: bool,
}

/// One line of text within its limit, or what is wrong with it.
fn line(value: &Value, key: &str, max: usize) -> Result<String, String> {
    let text = value[key].as_str().unwrap_or_default();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match text.chars().count() {
        0 => Err(format!("give it {key}")),
        n if n > max => Err(format!("shorten {key} from {n} to {max} characters")),
        _ => Ok(text),
    }
}

/// Text without case, white space and markup, to find a quote in it.
fn plain(text: &str) -> String {
    let text = text
        .chars()
        .filter(|&c| !c.is_whitespace() && !"`*_#-\"'“”‘’".contains(c));
    text.flat_map(char::to_lowercase).collect()
}

/// The first sentence of a quote that is not in `said`, which is a `plain` text.
fn unsaid<'a>(said: &str, quote: &'a str) -> Option<&'a str> {
    static ENDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[.:;,]*(?:\s*(?:\.\.\.|…|\n)|[.:;]\s|[.:;,]$)").expect("sentence ends")
    });
    let mut sentences = ENDS.split(quote).map(|part| (part, plain(part)));
    let mut some = false;
    let missing = sentences.find(|(_, part)| {
        some |= !part.is_empty();
        !said.contains(part.as_str())
    });
    missing
        .map(|(part, _)| part.trim())
        .or((!some).then_some(quote))
}

/// The amounts in a text, in digits or in words. 0 and 1 are no amounts, they mean none and one. The
/// digits of a name such as p95 or UTF-8 count only with `names`, those of a commit never.
fn amounts(text: &str, names: bool) -> Vec<String> {
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b([0-9a-f]{7,40})\b|([\p{L}_]-?)?(\d+(?:[.,]\d+)*)|\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b")
            .expect("number pattern")
    });
    const WORDS: [&str; 11] = [
        "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
    ];
    let mut out = Vec::new();
    for found in NUMBER.captures_iter(text) {
        let long = found.get(1).map(|id| id.as_str());
        let amount = match (found.get(3), found.get(4)) {
            _ if long.is_some_and(|id| id.contains(|c: char| c.is_alphabetic())) => continue,
            (None, None) => long.unwrap_or_default().to_owned(),
            (Some(digits), _) if names || found.get(2).is_none() => {
                digits.as_str().replace(',', "")
            }
            (None, Some(word)) => {
                let word = word.as_str().to_lowercase();
                let at = WORDS.iter().position(|w| *w == word).unwrap_or_default();
                (at + 2).to_string()
            }
            _ => continue,
        };
        if !matches!(amount.trim_start_matches('0'), "" | "1") {
            out.push(amount);
        }
    }
    out
}

/// The text of a file of the project, given as `path` or `path:line`.
fn project_file(dir: &Path, name: &str) -> Option<String> {
    let path = match name.rsplit_once(':') {
        Some((path, line)) if line.parse::<usize>().is_ok() => path,
        _ => name,
    };
    let dir = dir.canonicalize().ok()?;
    // A task may start below the folder that holds the rules.
    let root = dir.ancestors().find(|d| d.join(".git").exists());
    let root = root.unwrap_or(&dir);
    let bases = [dir.as_path(), root];
    let mut found = bases
        .iter()
        .filter_map(|d| d.join(path).canonicalize().ok());
    let file = found.find(|file| file.starts_with(root) && file.is_file())?;
    let mut text = Vec::new();
    let file = std::fs::File::open(file).ok()?;
    file.take(1 << 20).read_to_end(&mut text).ok()?;
    Some(String::from_utf8_lossy(&text).into_owned())
}

/// The amounts in the files of the project that `text` names.
fn amounts_in_files(dir: &Path, text: &str) -> Vec<String> {
    let words = text.split(|c: char| c.is_whitespace() || "`\"'()[]{}<>,;".contains(c));
    let paths: BTreeSet<_> = words
        .map(|word| word.trim_end_matches(['.', ':', '?', '!']))
        .filter(|word| word.contains(['.', '/']))
        .collect();
    let files = paths.iter().filter_map(|path| project_file(dir, path));
    files.flat_map(|file| amounts(&file, true)).collect()
}

/// The title and text of a library entry, by ID or by its title. Only what anybody delivers without
/// being told has a title.
fn practice(name: &str) -> Option<(&'static str, &'static str)> {
    let areas = LIBRARY["areas"].as_object()?.values();
    let mut all = areas.flat_map(|area| area["criteria"].as_array().into_iter().flatten());
    let entry = all.find(|c| c["id"] == name || c["practice"] == name)?;
    Some((
        entry["practice"].as_str().unwrap_or_default(),
        entry["pass"].as_str().unwrap_or_default(),
    ))
}

/// The basis of a criterion, if it is true.
fn basis(value: &Value, pass: &str, check: &str, said: &Said) -> Result<Basis, String> {
    const PUT: &str = "Put it in the task or drop the criterion";
    only_fields(value, &["kind", "text"]).map_err(|_| {
        "give its basis: kind (task, project or practice) and text (the words of the task, the file with the rule, or the ID of a library entry marked practice)".to_owned()
    })?;
    let text = line(value, "text", MAX_EVIDENCE)
        .map_err(|_| "say in the text of its basis where it comes from".to_owned())?;
    let kind = value["kind"].as_str().unwrap_or_default();
    let (text, source) = match kind {
        "task" => match unsaid(&plain(said.text), &text) {
            Some(part) => return Err(format!("the task does not say \"{part}\". {PUT}")),
            None => (text, String::new()),
        },
        "project" => match project_file(said.dir, &text) {
            Some(rules) => (text, rules),
            None => return Err(format!("the project has no file {text}. {PUT}")),
        },
        "practice" => match practice(&text) {
            Some((title, entry)) if !title.is_empty() => (title.into(), entry.into()),
            Some(_) => {
                return Err(format!(
                    "{text} does not go without saying, so the agent has to be told. {PUT}"
                ));
            }
            None => return Err(format!("the library has no {text}. {PUT}")),
        },
        _ => return Err("set the kind of its basis to task, project or practice".into()),
    };
    let known = [amounts(said.text, true), amounts(&source, true)].concat();
    // One more or less than a limit is how the limit is tested.
    let at_limit = |n: &String| {
        let n = n.parse::<u64>().ok();
        n.is_some_and(|n| {
            [n - 1, n.saturating_add(1)]
                .iter()
                .any(|n| known.contains(&n.to_string()))
        })
    };
    let mut unknown = amounts(pass, false);
    unknown.retain(|n| !known.contains(n) && !at_limit(n));
    if !unknown.is_empty() {
        // What is there today is no invention, when the task or the criterion says where.
        let there = amounts_in_files(said.dir, &format!("{} {pass} {check}", said.text));
        unknown.retain(|n| !there.contains(n));
    }
    match unknown.first() {
        Some(n) => Err(format!("nobody asked for {n}. {PUT}")),
        None => Ok(Basis {
            kind: kind.into(),
            text,
        }),
    }
}

fn evidence(value: &Value, id: &str) -> Result<String> {
    let text = value["evidence"].as_str().unwrap_or_default().trim();
    let n = text.chars().count();
    ensure!(
        n > 0,
        "{id}: give evidence. Name the command and its output, or the file and line."
    );
    ensure!(
        n <= MAX_EVIDENCE,
        "{id}: shorten the evidence from {n} to {MAX_EVIDENCE} characters. Keep the lines that decide it."
    );
    Ok(text.into())
}

pub(crate) fn areas() -> Vec<&'static str> {
    let areas = LIBRARY["areas"].as_object().expect("library areas");
    areas.keys().map(String::as_str).chain([PROJECT]).collect()
}

fn known_area(area: &str) -> Result<(), String> {
    let known = areas();
    match known.contains(&area) {
        true => Ok(()),
        false => Err(format!("choose its area from {}", known.join(", "))),
    }
}

fn criterion(value: &Value, said: &Said) -> Result<Criterion, String> {
    let fields = ["id", "area", "pass", "check", "basis"];
    only_fields(value, &fields).map_err(|e| e.to_string().trim_end_matches('.').to_owned())?;
    let id = line(value, "id", MAX_ID)?;
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("use letters, digits and - in its id".into());
    }
    let area = line(value, "area", MAX_TEXT)?;
    known_area(&area)?;
    let pass = line(value, "pass", MAX_TEXT)?;
    let check = line(value, "check", MAX_TEXT)?;
    Ok(Criterion {
        id,
        area,
        basis: basis(&value["basis"], &pass, &check, said)?,
        pass,
        check,
        ..Default::default()
    })
}

fn names<'a>(ids: impl IntoIterator<Item = &'a Criterion>) -> String {
    let ids: Vec<_> = ids.into_iter().map(|c| c.id.as_str()).collect();
    ids.join(", ")
}

impl Rubric {
    /// The criteria of a new task. Says everything that is wrong with them at once.
    pub fn parse(value: &Value, title: &str, said: &Said) -> Result<Self> {
        let given = value.as_array().map(Vec::as_slice).unwrap_or_default();
        ensure!(
            !given.is_empty(),
            "\"{title}\" has no criteria. Give it 1 to {MAX_CRITERIA}, each with id, area, pass (one sentence that is true or false), check (how to find out) and basis (where it comes from). rubric_guide has examples."
        );
        ensure!(
            given.len() <= MAX_CRITERIA,
            "\"{title}\" has {} criteria. Keep the {MAX_CRITERIA} that matter most, or split the task.",
            given.len()
        );
        let mut rubric = Self::default();
        let mut wrong = Vec::new();
        for (n, value) in given.iter().enumerate() {
            let name = value["id"].as_str().filter(|id| id.len() <= MAX_ID);
            let name = name.map_or_else(|| format!("criterion {}", n + 1), Into::into);
            match criterion(value, said) {
                Ok(new) if rubric.find(&new.id).is_some() => {
                    wrong.push(format!("{name} is there twice, give each its own id"));
                }
                Ok(new) => rubric.criteria.push(new),
                Err(why) => wrong.push(format!("{name}: {why}")),
            }
        }
        ensure!(wrong.is_empty(), "\"{title}\": {}.", wrong.join(". "));
        rubric.unnamed(said.text)?;
        Ok(rubric)
    }

    /// Refuses a text for an agent that names a criterion. One whose ID has no digit can be a word.
    pub fn unnamed(&self, text: &str) -> Result<()> {
        let mut words = text.split(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        let named = words
            .find(|word| word.contains(|c: char| c.is_ascii_digit()) && self.find(word).is_some());
        match named {
            Some(id) => bail!(
                "This text is for the agent and names {id}, but no agent hears of criteria. Say in plain words what is wanted, or give the criterion another id."
            ),
            None => Ok(()),
        }
    }

    /// Whether a new text of the task still says what the criteria take from it.
    pub fn told_by(&self, task: &str) -> Result<()> {
        self.unnamed(task)?;
        let text = plain(task);
        let lost = self
            .criteria
            .iter()
            .find(|c| c.basis.kind == "task" && unsaid(&text, &c.basis.text).is_some());
        match lost {
            Some(c) => bail!(
                "The task no longer says \"{}\", which {} checks. Write it into prompt, or correct {} with task_amend.",
                c.basis.text,
                c.id,
                c.id
            ),
            None => Ok(()),
        }
    }

    /// One criterion that nobody has graded.
    #[cfg(test)]
    pub fn one() -> Self {
        Self {
            criteria: vec![Criterion {
                id: "C1".into(),
                area: "tests".into(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn find(&self, id: &str) -> Option<&Criterion> {
        self.criteria.iter().find(|c| c.id == id)
    }

    fn find_mut(&mut self, id: &str) -> Result<&mut Criterion> {
        let known = names(&self.criteria);
        let found = self.criteria.iter_mut().find(|c| c.id == id);
        found.with_context(|| format!("No criterion \"{id}\". This task has {known}."))
    }

    fn all(&self, is: impl Fn(&Criterion) -> bool) -> Vec<&Criterion> {
        self.criteria.iter().filter(|c| is(c)).collect()
    }

    /// Every criterion passes, with evidence, on the work as it is now.
    pub fn accepted(&self) -> bool {
        self.accepted
    }

    /// Works out acceptance after any change. Nothing else sets it.
    fn settle(&mut self) {
        let doubt = |c: &Criterion| self.accepted && c.now(Grade::Fail) && c.confirmed.is_none();
        self.accepted =
            !self.criteria.is_empty() && self.criteria.iter().all(|c| c.passes() || doubt(c));
    }

    pub fn passed(&self) -> usize {
        self.all(Criterion::passes).len()
    }

    pub fn score(&self) -> String {
        format!("{} of {}", self.passed(), self.criteria.len())
    }

    /// Failed once. Nothing goes back before a second look.
    fn doubted(&self) -> Vec<&Criterion> {
        self.all(|c| c.now(Grade::Fail) && c.confirmed.is_none())
    }

    /// Failed on both looks. This is what goes back.
    pub fn failed(&self) -> Vec<&Criterion> {
        self.all(|c| c.now(Grade::Fail) && c.confirmed.is_some())
    }

    /// Records grades, all or none. `caller` grades, but may name another agent that checked. A fail
    /// is confirmed when a later call repeats it.
    pub fn grade(
        &mut self,
        grades: &Value,
        caller: &str,
        may_check: impl Fn(&str) -> Result<()>,
        now: i64,
    ) -> Result<()> {
        let grades = grades
            .as_array()
            .filter(|list| !list.is_empty())
            .context("Set grades to a list of id, result and evidence.")?;
        let mut next = self.clone();
        let mut seen = Vec::new();
        for grade in grades {
            only_fields(grade, &["id", "result", "evidence", "by", "follow_up"])?;
            let id = grade["id"]
                .as_str()
                .context("Name the id of each criterion.")?;
            ensure!(
                !seen.contains(&id),
                "{id} is graded twice in one call. Check it again before you grade it again."
            );
            seen.push(id);
            let criterion = next.find_mut(id)?;
            let result = serde_json::from_value(grade["result"].clone())
                .with_context(|| format!("{id}: set result to pass, fail or unknown."))?;
            let evidence = evidence(grade, id)?;
            let by = crate::tasks::optional(grade, "by")?
                .unwrap_or(caller)
                .to_owned();
            if by != caller {
                may_check(&by)?;
            }
            let follow_up = match grade["follow_up"].is_null() {
                true => None,
                false => Some(
                    line(grade, "follow_up", MAX_EVIDENCE)
                        .map_err(|why| anyhow::anyhow!("{id}: {why}."))?,
                ),
            };
            if result == Grade::Fail && criterion.now(Grade::Fail) {
                criterion.follow_up = follow_up.or(criterion.follow_up.take());
                ensure!(
                    criterion.follow_up.is_some(),
                    "{id}: give follow_up, the next task for the agent: what is wrong, where, what is required and how to reproduce it."
                );
                criterion.confirmed = Some(Look { by, evidence });
            } else {
                criterion.result = Some(result);
                criterion.evidence = Some(evidence);
                criterion.by = Some(by);
                criterion.confirmed = None;
                criterion.follow_up = follow_up.filter(|_| result == Grade::Fail);
            }
            criterion.stale = false;
            if let Some(text) = &criterion.follow_up {
                self.unnamed(text)?;
            }
        }
        next.graded_ms = Some(now);
        next.settle();
        *self = next;
        Ok(())
    }

    /// Changes, adds or drops one criterion. What it was and the reason stay for the user to see. The
    /// new text has no grade yet.
    pub fn amend(&mut self, args: &Value, by: &str, now: i64, said: &Said) -> Result<()> {
        let id = line(args, "id", MAX_ID).map_err(|why| anyhow::anyhow!("Criterion: {why}."))?;
        let reason = line(args, "reason", MAX_EVIDENCE).map_err(|_| {
            anyhow::anyhow!(
                "Give the reason, in up to {MAX_EVIDENCE} characters. The user sees it."
            )
        })?;
        let drop = args["drop"] == true;
        let at = self.criteria.iter().position(|c| c.id == id);
        let old = at.map(|at| self.criteria[at].clone());
        let action = match (at, drop) {
            (Some(at), true) => {
                ensure!(
                    self.criteria.len() > 1,
                    "{id} is the last criterion. Change it instead, because a task needs one."
                );
                self.criteria.remove(at);
                "dropped"
            }
            (None, true) => bail!(
                "No criterion \"{id}\". This task has {}.",
                names(&self.criteria)
            ),
            (at, false) => {
                let mut new = json!({"id":id});
                for key in ["area", "pass", "check"] {
                    let before = old.as_ref().map(|c| match key {
                        "area" => &c.area,
                        "pass" => &c.pass,
                        _ => &c.check,
                    });
                    new[key] = match args.get(key).filter(|v| !v.is_null()) {
                        Some(value) => value.clone(),
                        None => json!(before),
                    };
                }
                new["basis"] = match args["basis"].is_null() {
                    true => json!(old.as_ref().map(|c| &c.basis)),
                    false => args["basis"].clone(),
                };
                let new = criterion(&new, said).map_err(|why| anyhow::anyhow!("{id}: {why}."))?;
                if let Some(old) = &old {
                    ensure!(
                        (&old.area, &old.pass, &old.check, &old.basis)
                            != (&new.area, &new.pass, &new.check, &new.basis),
                        "{id} already says that. Give it a new pass or check, or set drop."
                    );
                }
                match at {
                    Some(at) => {
                        self.criteria[at] = new;
                        "changed"
                    }
                    None => {
                        ensure!(
                            self.criteria.len() < MAX_CRITERIA,
                            "This task already has {MAX_CRITERIA} criteria."
                        );
                        self.criteria.push(new);
                        "added"
                    }
                }
            }
        };
        self.changes.push(Change {
            id,
            action: action.into(),
            reason,
            old: old.map_or(Value::Null, |c| {
                json!({"area":c.area,"pass":c.pass,"check":c.check,"basis":c.basis,
                    "result":c.result,"evidence":c.evidence})
            }),
            by: by.into(),
            at_ms: now,
        });
        self.settle();
        Ok(())
    }

    /// Whether the work may go back now. Every fail needs its second look first.
    pub fn may_return(&self, task: &str) -> Result<()> {
        let doubted = self.doubted();
        ensure!(
            doubted.is_empty(),
            "{} failed once. Look at the work again and call task_grade for {task} a second time before it goes back.",
            names(doubted)
        );
        Ok(())
    }

    /// The agent works on, or a new one takes over. Every grade so far was about the work before, so
    /// it has to be given again: a fix for one criterion can break another, and Heldout cannot know what
    /// a criterion covers. Confirmed fails become the reason of a return.
    pub fn work(&mut self, from: Return) {
        let failed: Vec<_> = self
            .failed()
            .into_iter()
            .map(|c| Failed {
                id: c.id.clone(),
                area: c.area.clone(),
                evidence: c.proof().into(),
                follow_up: c.follow_up.clone().unwrap_or_default(),
            })
            .collect();
        if !failed.is_empty() {
            self.returns.push(Return { failed, ..from });
        }
        for criterion in &mut self.criteria {
            criterion.stale = criterion.result.is_some();
        }
        self.settle();
    }

    /// How often the work went back to this agent, and the areas that failed in it. A criterion that
    /// turned out to be wrong says nothing about the work.
    pub fn sent_back(&self, agent: &str) -> (i64, Vec<&str>) {
        let returns = || self.returns.iter().filter(|r| r.agent == agent);
        let back = returns().flat_map(|r| r.failed.iter().filter(|f| !self.changed(f, r.at_ms)));
        let now = self.failed().into_iter().map(|c| c.area.as_str());
        let mut areas: Vec<_> = back.map(|f| f.area.as_str()).chain(now).collect();
        areas.sort_unstable();
        areas.dedup();
        (returns().count() as i64, areas)
    }

    /// What still has to change, for the agent that goes on with its work. Nothing in it says why
    /// Heldout sends it. Empty without a confirmed fail.
    pub fn follow_up(&self) -> String {
        points(self.failed().iter().filter_map(|c| c.follow_up.as_deref()))
    }

    /// What a new agent reads below its task: where the earlier work is and what still has to change.
    /// With `fresh` it reads what went wrong and is not told where that work is.
    pub fn earlier(&self, fresh: bool) -> Option<String> {
        let last = self.returns.last()?;
        // One that was corrected or dropped since is no longer asked for.
        let open = last.failed.iter().filter(|f| !self.changed(f, last.at_ms));
        let open = points(open.map(|f| f.follow_up.as_str()));
        if open.is_empty() {
            return None;
        }
        let branch = last.branch.as_ref();
        let branch = branch.map(|b| format!(" It is on branch {b}."));
        let text = match fresh {
            true => crate::prompts::fill(
                include_str!("../../prompts/earlier-work-fresh.txt"),
                &[("HELDOUT_OPEN", &open)],
            ),
            false => crate::prompts::fill(
                include_str!("../../prompts/earlier-work.txt"),
                &[
                    ("HELDOUT_BRANCH", &branch.unwrap_or_default()),
                    ("HELDOUT_OPEN", &open),
                ],
            ),
        };
        Some(text.trim_end().into())
    }

    /// The criterion turned out to be wrong after the work went back over it.
    fn changed(&self, failed: &Failed, at_ms: i64) -> bool {
        let mut later = self.changes.iter().filter(|c| c.at_ms >= at_ms);
        later.any(|c| c.id == failed.id)
    }

    /// What is left to do before finished work is accepted, for the Orchestrator. With `again`
    /// each outdated grade comes with its check and evidence, so that the check is repeated and not
    /// worked out anew.
    pub fn next(&self, task: &Task, attempts: i64, again: bool) -> String {
        let id = &task.id;
        let doubted = self.doubted();
        if self.accepted() && doubted.is_empty() {
            return match self.returns.len() {
                0 => format!("{id} is accepted."),
                1 => format!("{id} is accepted after 1 follow-up."),
                n => format!("{id} is accepted after {n} follow-ups."),
            };
        }
        if self.accepted() {
            return format!(
                "{id} stays accepted until {} fails on a second look too. Look at it once more, word by word. Then grade it again.",
                names(doubted)
            );
        }
        let mut next = Vec::new();
        let stale = self.all(|c| c.stale);
        if !stale.is_empty() {
            let mut text = format!(
                "The agent has worked on since {} was graded. Repeat each check on the work as it is now.",
                names(stale.iter().copied())
            );
            for c in stale.iter().filter(|_| again) {
                let was = json!(c.result);
                text.push_str(&format!(
                    "\n{}\n  Outdated {}: {}",
                    c.line(),
                    was.as_str().unwrap_or_default(),
                    c.proof().replace('\n', "\n  ")
                ));
            }
            if again {
                text.push('\n');
            }
            next.push(text);
        }
        let open = self.all(|c| c.result.is_none());
        if !open.is_empty() {
            next.push(format!("Not graded: {}.", names(open)));
        }
        let unknown = self.all(|c| c.now(Grade::Unknown));
        if !unknown.is_empty() {
            next.push(format!(
                "Unknown is not a pass. Find out about {}.",
                names(unknown)
            ));
        }
        if !doubted.is_empty() {
            next.push(format!(
                "Look at {} once more, word by word, before the work goes back. Then grade it again.",
                names(doubted)
            ));
        }
        let failed = self.failed();
        if !failed.is_empty() {
            let failed = names(failed);
            next.push(if task.attempt >= attempts {
                format!(
                    "{failed} failed and {id} has used its {attempts} attempts. It stays not accepted. Tell the user which criteria still fail and why, and ask how to go on."
                )
            } else {
                format!(
                    "{failed} failed on both looks. Once the rest is graded, write to {} with worker_send if its approach is sound, or call task_retry, with fresh if it is not. Heldout adds your follow_up texts and says nothing about grading. Neither should you.",
                    task.claimed_by.as_deref().unwrap_or("its agent")
                )
            });
        }
        format!(
            "{id} is not accepted, {} pass. {}",
            self.score(),
            next.join(" ")
        )
    }

    /// The rubric as clients see it. A stream of every run leaves it out.
    pub fn wire(&self) -> Value {
        let state = if self.accepted() {
            "accepted"
        } else if !self.failed().is_empty() {
            "failed"
        } else if self.criteria.iter().any(|c| c.result.is_some() && !c.stale) {
            "grading"
        } else {
            "open"
        };
        json!({"state":state,"passed":self.passed(),"total":self.criteria.len(),
            "criteria":self.criteria,"changes":self.changes,"returns":self.returns,
            "graded_ms":self.graded_ms})
    }

    /// The rubric with the rules for grading it.
    pub fn sheet(&self) -> Value {
        json!({"criteria":self.criteria,"changes":self.changes,"rules":LIBRARY["grading"]})
    }
}

/// One text as it is, several as a list.
fn points<'a>(texts: impl Iterator<Item = &'a str>) -> String {
    let texts: Vec<_> = texts.collect();
    match texts[..] {
        [one] => one.into(),
        _ => texts
            .iter()
            .map(|t| format!("- {t}"))
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

/// How the first grading of an agent's work ended.
pub(crate) struct Outcome {
    pub model: String,
    pub kind: String,
    pub at: i64,
    /// The areas that failed. Empty when the work was accepted at once.
    pub failed: Vec<String>,
}

/// One outcome for each agent whose work was graded. A return over a criterion that turned out to be
/// wrong says nothing about the model.
pub(crate) fn outcomes(tasks: &[Task]) -> Vec<Outcome> {
    let mut out = Vec::new();
    for task in tasks {
        let Some(rubric) = &task.extra.rubric else {
            continue;
        };
        let mut seen: Vec<&str> = Vec::new();
        let mut add = |agent, model: &str, at, failed| {
            if !seen.contains(&agent) {
                seen.push(agent);
                out.push(Outcome {
                    model: model.into(),
                    kind: task.kind.clone(),
                    at,
                    failed,
                });
            }
        };
        for back in &rubric.returns {
            let failed = back.failed.iter();
            let failed = failed.filter(|f| !rubric.changed(f, back.at_ms));
            let failed: Vec<_> = failed.map(|f| f.area.clone()).collect();
            if !failed.is_empty() {
                add(&back.agent, &back.model, back.at_ms, failed);
            }
        }
        let failed = rubric.failed();
        if let (Some(agent), Some(at)) = (task.claimed_by.as_deref(), rubric.graded_ms)
            && (rubric.accepted() || !failed.is_empty())
        {
            let areas = failed.iter().map(|c| c.area.clone()).collect();
            add(agent, &task.ran_model(), at, areas);
        }
    }
    out
}

/// What `rubric_guide` returns: how to write criteria and which kinds and areas there are, or the
/// criteria of one kind and of the named areas. `tallies` tell which areas failed in this project.
pub(crate) fn guide(args: &Value, tallies: &[Tally]) -> Result<String> {
    if !args.is_null() {
        only_fields(args, &["kind", "areas"])?;
    }
    let (kinds, known) = (&LIBRARY["kinds"], &LIBRARY["areas"]);
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let list = |value: &Value| -> Vec<String> {
        value.as_array().into_iter().flatten().map(text).collect()
    };
    let entry = |area: &str, c: &Value| {
        let basis = match c["practice"].is_string() {
            true => "Goes without saying: practice",
            false => "Only if your task says it",
        };
        format!(
            "- {} ({area}): {} Check: {} When: {}. {basis}.\n",
            text(&c["id"]),
            text(&c["pass"]),
            text(&c["check"]),
            text(&c["when"])
        )
    };
    let wanted = list(&args["areas"]);
    let mut out = String::new();
    if wanted.is_empty() || !args["kind"].is_null() {
        out.push_str("Writing criteria\n");
        for rule in list(&LIBRARY["writing"]) {
            out.push_str(&format!("- {rule}\n"));
        }
        let mut back = tallies.iter().filter(|t| t.at_once < t.graded).peekable();
        if back.peek().is_some() {
            out.push_str("\nWhat failed in this project, by kind of task\n");
        }
        for t in back {
            out.push_str(&format!(
                "- {}: {} of {} went back: {}\n",
                t.kind,
                t.graded - t.at_once,
                t.graded,
                t.areas.join(", ")
            ));
        }
    }
    if let Some(kind) = args["kind"].as_str() {
        let names: Vec<_> = kinds
            .as_object()
            .into_iter()
            .flatten()
            .map(|(k, _)| k.as_str())
            .collect();
        let kind = kinds
            .get(kind)
            .with_context(|| format!("Choose kind from {}.", names.join(", ")))?;
        out.push_str(&format!("\n{}. Take what fits:\n", text(&kind["title"])));
        for id in list(&kind["core"]) {
            let areas = known.as_object().into_iter().flatten();
            let all = areas.flat_map(|(area, a)| {
                a["criteria"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(move |c| (area, c))
            });
            for (area, c) in all.filter(|(_, c)| c["id"] == *id) {
                out.push_str(&entry(area, c));
            }
        }
        let more = list(&kind["add"]);
        if !more.is_empty() {
            out.push_str("\nMore for this kind, by areas:\n");
            for area in more {
                out.push_str(&format!("- {area}, when {}\n", text(&known[&area]["when"])));
            }
        }
    } else if wanted.is_empty() {
        out.push_str("\nCall again with one kind for its criteria:\n");
        for (name, kind) in kinds.as_object().into_iter().flatten() {
            out.push_str(&format!("- {name}: {}\n", text(&kind["title"])));
        }
        out.push_str(&format!("\nAreas: {}.\n", areas().join(", ")));
    }
    for area in wanted {
        let found = known
            .get(&area)
            .with_context(|| format!("Choose areas from {}.", areas().join(", ")))?;
        out.push_str(&format!("\n{}\n", text(&found["title"])));
        for c in found["criteria"].as_array().into_iter().flatten() {
            out.push_str(&entry(&area, c));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TASK: &str = "Show the list.\n\nIt has at most 20 rows, and\n  loads in 1,500 ms.";

    fn said(dir: &Path) -> Said<'_> {
        Said { text: TASK, dir }
    }

    fn new(id: &str) -> Value {
        json!({"id":id,"area":"tests","pass":"It holds.","check":"Run it.",
            "basis":{"kind":"task","text":"Show the list."}})
    }

    fn parse(value: &Value) -> Result<Rubric> {
        Rubric::parse(value, "one", &said(Path::new("/")))
    }

    fn rubric(ids: &[&str]) -> Rubric {
        let all: Vec<_> = ids.iter().map(|id| new(id)).collect();
        parse(&json!(all)).unwrap()
    }

    fn grade(rubric: &mut Rubric, id: &str, result: &str) {
        let fix = (result == "fail").then_some("Fix it.");
        let grades = json!([{"id":id,"result":result,"evidence":result,"follow_up":fix}]);
        rubric.grade(&grades, "lead", |_| Ok(()), 1).unwrap();
    }

    fn from(agent: &str, at_ms: i64) -> Return {
        Return {
            agent: agent.into(),
            model: "m".into(),
            at_ms,
            ..Default::default()
        }
    }

    #[test]
    fn a_refusal_says_everything_that_is_wrong_with_the_criteria() {
        let with = |key: &str, value: &str| {
            let mut one = new("C1");
            one[key] = value.into();
            json!([one])
        };
        let many: Vec<_> = (0..17).map(|n| new(&format!("C{n}"))).collect();
        let mut both = new("C 1");
        both["pass"] = "".into();
        for (given, parts) in [
            (Value::Null, vec!["\"one\" has no criteria", "rubric_guide"]),
            (json!([]), vec!["has no criteria"]),
            (json!(many), vec!["17 criteria", "Keep the 16"]),
            (json!([new("C1"), new("C1")]), vec!["C1 is there twice"]),
            (with("pass", " "), vec!["C1: give it pass"]),
            (with("check", ""), vec!["C1: give it check"]),
            (
                with("pass", &"é".repeat(301)),
                vec!["shorten pass from 301 to 300"],
            ),
            (
                with("area", "beauty"),
                vec!["choose its area from", "project"],
            ),
            (
                with("weight", "2"),
                vec!["C1: Supply only id, area, pass, check, basis."],
            ),
            (
                json!([both, with("check", "")[0]]),
                vec!["C 1: use letters", "C1: give it check"],
            ),
        ] {
            let error = parse(&given).err().expect("refused").to_string();
            for part in parts {
                assert!(error.contains(part), "no {part:?}: {error}");
            }
            assert!(!error.contains(".."), "{error}");
        }
        let fits = parse(&with("pass", &"é".repeat(300))).unwrap();
        assert_eq!(fits.criteria[0].pass.chars().count(), 300);
    }

    /// Each row: the basis, the sentence of the criterion, and what is stored or the reason why not.
    #[test]
    fn a_criterion_asks_only_for_what_somebody_said() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("repo/app");
        std::fs::create_dir_all(&dir).unwrap();
        for (file, text) in [
            ("repo/.git", ""),
            ("repo/AGENTS.md", "Texts have at most 45 characters."),
            ("repo/app/rules.md", "No jQuery."),
            ("outside.md", "Anything, 960 pixels wide."),
        ] {
            std::fs::write(home.path().join(file), text).unwrap();
        }
        let holds = "It holds.";
        let t8 = "The tests pass and none is switched off";
        for (kind, text, pass, expected) in [
            ("task", "at most 20 rows", holds, Ok("at most 20 rows")),
            // Case and line breaks are no difference.
            (
                "task",
                "20 rows, and loads IN",
                holds,
                Ok("20 rows, and loads IN"),
            ),
            // Neither is its markup.
            (
                "task",
                "- `at most` 20 **rows**",
                holds,
                Ok("- `at most` 20 **rows**"),
            ),
            ("task", "**", holds, Err("the task does not say \"**\"")),
            // Sentences can be left out between two others, but none can be added.
            (
                "task",
                "Show the list. Loads in 1,500 ms",
                holds,
                Ok("Show the list. Loads in 1,500 ms"),
            ),
            (
                "task",
                "It has at most 20 rows.",
                holds,
                Ok("It has at most 20 rows."),
            ),
            (
                "task",
                "Show ... at most 20 rows",
                holds,
                Ok("Show ... at most 20 rows"),
            ),
            (
                "task",
                "Show the list. Sort it.",
                holds,
                Err("the task does not say \"Sort it\""),
            ),
            (
                "task",
                "at least 20 rows",
                holds,
                Err("the task does not say \"at least 20 rows\""),
            ),
            ("project", "rules.md", holds, Ok("rules.md")),
            ("project", "rules.md:1", holds, Ok("rules.md:1")),
            ("project", "AGENTS.md", holds, Ok("AGENTS.md")),
            (
                "project",
                "missing.md",
                holds,
                Err("the project has no file missing.md"),
            ),
            (
                "project",
                "../../outside.md",
                holds,
                Err("the project has no file"),
            ),
            ("project", "..", holds, Err("the project has no file")),
            ("practice", "T8", holds, Ok(t8)),
            ("practice", t8, holds, Ok(t8)),
            (
                "practice",
                "C1",
                holds,
                Err("C1 does not go without saying"),
            ),
            (
                "practice",
                "Good style",
                holds,
                Err("the library has no Good style"),
            ),
            ("habit", "x", holds, Err("set the kind of its basis")),
            ("task", " ", holds, Err("say in the text of its basis")),
            // Every number was asked for, in the task or where the rule is.
            (
                "task",
                "Show the list.",
                "It has 20 rows.",
                Ok("Show the list."),
            ),
            (
                "task",
                "Show the list.",
                "It loads in 1500 ms.",
                Ok("Show the list."),
            ),
            (
                "task",
                "Show the list.",
                "It has 25 rows.",
                Err("nobody asked for 25"),
            ),
            (
                "task",
                "Show the list.",
                "It names five sources.",
                Err("nobody asked for 5"),
            ),
            (
                "practice",
                "T8",
                "At least 80% are covered.",
                Err("nobody asked for 80"),
            ),
            (
                "project",
                "AGENTS.md",
                "No text has over 45 characters.",
                Ok("AGENTS.md"),
            ),
            (
                "task",
                "Show the list.",
                "No text has over 45 characters.",
                Err("nobody asked for 45"),
            ),
            // The step over a limit, and what a file has today that the criterion names.
            (
                "task",
                "at most 20 rows",
                "21 rows are refused.",
                Ok("at most 20 rows"),
            ),
            (
                "task",
                "at most 20 rows",
                "22 rows are refused.",
                Err("nobody asked for 22"),
            ),
            (
                "task",
                "Show the list.",
                "No text is longer than AGENTS.md says, 45 characters.",
                Ok("Show the list."),
            ),
            (
                "task",
                "Show the list.",
                "It is as wide as `../../outside.md` says, 960 pixels.",
                Err("nobody asked for 960"),
            ),
            // None, one, a name and a commit are no amounts.
            (
                "task",
                "Show the list.",
                "It has 0 errors, 1 title, is UTF-8 and shows p95, unlike 773823d.",
                Ok("Show the list."),
            ),
            (
                "task",
                "Show the list.",
                "It has 7738231 rows.",
                Err("nobody asked for 7738231"),
            ),
            // Neither is one with zeros in front, as in a time.
            (
                "task",
                "at most 20 rows",
                "It has 00 errors, 01 title and 20:00 is no time.",
                Ok("at most 20 rows"),
            ),
        ] {
            let mut one = new("C1");
            one["pass"] = pass.into();
            // How it is checked may need any number.
            one["check"] = "Run it 7 times.".into();
            one["basis"] = json!({"kind":kind,"text":text});
            let is = Rubric::parse(&json!([one]), "one", &said(&dir));
            match (is, expected) {
                (Ok(is), Ok(stored)) => {
                    assert_eq!(is.criteria[0].basis.kind, kind);
                    assert_eq!(is.criteria[0].basis.text, stored);
                }
                (Err(error), Err(why)) => {
                    let error = error.to_string();
                    assert!(error.contains(&format!("C1: {why}")), "{why}: {error}");
                    // The way out is always the same: say it, or do not ask for it.
                    let way = error.contains("Put it in the task or drop the criterion");
                    assert_eq!(way, !matches!(kind, "habit") && text != " ", "{error}");
                }
                (Ok(_), Err(why)) => panic!("{kind} {text} went through, not {why}"),
                (Err(error), Ok(_)) => panic!("{kind} {text}: {error}"),
            }
        }
        let mut bare = new("C1");
        bare.as_object_mut().unwrap().remove("basis");
        let error = parse(&json!([bare])).err().expect("refused").to_string();
        assert!(error.contains("C1: give its basis: kind"), "{error}");
    }

    #[test]
    fn a_text_for_an_agent_names_no_criterion_and_says_what_is_asked() {
        let one = rubric(&["C1", "rows"]);
        for (text, why) in [
            (TASK, None),
            ("SHOW THE LIST. 30 rows.", None),
            ("Show the list. C1 matters most.", Some("names C1")),
            ("Show the list. C12 and AC1 are cells.", None),
            (
                "Show the table.",
                Some("no longer says \"Show the list.\", which C1 checks"),
            ),
        ] {
            match (one.told_by(text), why) {
                (Ok(()), None) => {}
                (Err(error), Some(why)) => assert!(error.to_string().contains(why), "{error}"),
                (is, _) => panic!("{text}: {is:?}"),
            }
        }
        // The first text of the task is held to the same.
        let mut own = new("20");
        own["pass"] = "It holds.".into();
        let error = parse(&json!([own])).err().expect("refused").to_string();
        assert!(error.contains("names 20"), "{error}");
    }

    #[test]
    fn a_second_fail_needs_the_next_task_for_the_agent() {
        let mut one = rubric(&["C1"]);
        let fail = |follow_up: Value| json!([{"id":"C1","result":"fail","evidence":"x","follow_up":follow_up}]);
        let mut say = |grades: Value| match one.grade(&grades, "lead", |_| Ok(()), 1) {
            Ok(()) => one.follow_up(),
            Err(error) => error.to_string(),
        };
        assert_eq!(say(fail(Value::Null)), "");
        assert!(say(fail(Value::Null)).contains("C1: give follow_up"));
        assert!(say(fail(json!("C1 fails."))).contains("names C1"));
        assert!(say(fail(json!("x".repeat(1001)))).contains("shorten follow_up from 1001"));
        assert_eq!(say(fail(json!("Close the file."))), "Close the file.");
    }

    /// Each row: what is recorded for the only criterion one after the other, then whether the work
    /// is accepted, whether it failed for good, and whether a second look is due. `work` is a turn.
    #[test]
    fn a_grade_counts_once_it_is_sure_and_only_for_the_work_as_it_is() {
        for (steps, accepted, failed, doubted) in [
            ("", false, false, false),
            ("pass", true, false, false),
            ("unknown", false, false, false),
            ("fail", false, false, true),
            ("fail fail", false, true, false),
            ("fail pass", true, false, false),
            ("fail unknown fail", false, false, true),
            ("fail fail pass", true, false, false),
            ("pass work", false, false, false),
            ("pass work pass", true, false, false),
            ("fail work fail", false, false, true),
            ("fail fail work", false, false, false),
            // Accepted work stays accepted through a doubt, but through nothing else.
            ("pass fail", true, false, true),
            ("pass fail fail", false, true, false),
            ("pass fail pass", true, false, false),
            ("pass fail unknown", false, false, false),
            ("pass fail work", false, false, false),
            ("pass unknown", false, false, false),
        ] {
            let mut one = rubric(&["C1"]);
            for step in steps.split_whitespace() {
                match step {
                    "work" => one.work(from("w1", 1)),
                    result => grade(&mut one, "C1", result),
                }
            }
            let is = (
                one.accepted(),
                !one.failed().is_empty(),
                !one.doubted().is_empty(),
            );
            assert_eq!(is, (accepted, failed, doubted), "{steps}");
            assert_eq!(one.may_return("t1").is_ok(), !doubted, "{steps}");
        }
    }

    #[test]
    fn both_looks_at_a_fail_keep_who_looked() {
        let mut one = rubric(&["C1"]);
        for by in ["w2", "w3"] {
            let grades =
                json!([{"id":"C1","result":"fail","evidence":by,"by":by,"follow_up":"Fix it."}]);
            one.grade(&grades, "lead", |_| Ok(()), 1).unwrap();
        }
        let wire = one.wire();
        let c = &wire["criteria"][0];
        assert_eq!((&c["by"], &c["evidence"]), (&json!("w2"), &json!("w2")));
        assert_eq!(c["confirmed"], json!({"by":"w3","evidence":"w3"}));
        assert_eq!(wire["state"], "failed");
    }

    #[test]
    fn a_dropped_criterion_is_asked_of_nobody_and_the_last_one_stays() {
        let mut two = rubric(&["C1", "C2"]);
        for (id, fix) in [("C1", "Sort it."), ("C2", "Color it.")] {
            let fail = json!([{"id":id,"result":"fail","evidence":"seen","follow_up":fix}]);
            for _ in 0..2 {
                two.grade(&fail, "lead", |_| Ok(()), 1).unwrap();
            }
        }
        two.work(from("w1", 5));
        let earlier = two.earlier(false).unwrap();
        assert!(earlier.contains("- Sort it.\n- Color it."), "{earlier}");
        let mut drop = |id: &str| {
            let args = json!({"id":id,"drop":true,"reason":"Nobody asked for it."});
            two.amend(&args, "lead", 6, &said(Path::new("/")))
        };
        drop("C2").unwrap();
        let error = drop("C1").expect_err("refused").to_string();
        assert!(error.contains("C1 is the last criterion"), "{error}");
        let earlier = two.earlier(false).unwrap();
        assert!(
            earlier.ends_with("Sort it.") && !earlier.contains("Color"),
            "{earlier}"
        );
    }

    /// Models learn from the first grading of each agent's work. A criterion that was corrected after
    /// the work came back says nothing about the model.
    #[test]
    fn each_agent_counts_once_and_not_for_a_wrong_criterion() {
        let task = |rubric: Rubric, agent: &str| Task {
            kind: "implement".into(),
            claimed_by: Some(agent.into()),
            extra: crate::store::tasks::Extra {
                rubric: Some(rubric),
                ..Default::default()
            },
            ..Default::default()
        };
        let read = |task: Task| -> Vec<Vec<String>> {
            outcomes(&[task]).into_iter().map(|o| o.failed).collect()
        };
        let fail = |rubric: &mut Rubric| {
            grade(rubric, "C1", "fail");
            grade(rubric, "C1", "fail");
        };
        let tests = || vec!["tests".to_owned()];
        assert!(read(task(rubric(&["C1"]), "w1")).is_empty(), "not graded");
        let mut one = rubric(&["C1"]);
        fail(&mut one);
        assert_eq!(read(task(one.clone(), "w1")), [tests()]);
        // Its second turn is accepted, and the first still counts.
        one.work(from("w1", 5));
        grade(&mut one, "C1", "pass");
        assert_eq!(read(task(one.clone(), "w1")), [tests()]);
        // Another agent had to finish it.
        assert_eq!(read(task(one.clone(), "w2")), [tests(), vec![]]);
        let change = json!({"id":"C1","pass":"It holds here.","reason":"wrong"});
        one.amend(&change, "lead", 9, &said(Path::new("/")))
            .unwrap();
        grade(&mut one, "C1", "pass");
        assert_eq!(read(task(one, "w1")), [Vec::<String>::new()]);
    }

    #[test]
    fn the_guide_gives_a_kind_an_area_or_the_way_there() {
        let guide = |args: Value| guide(&args, &[]);
        let all = guide(json!({})).unwrap();
        assert!(
            all.contains("Call again with one kind") && all.contains("project"),
            "{all}"
        );
        for (kind, _) in LIBRARY["kinds"].as_object().unwrap() {
            assert!(all.contains(&format!("- {kind}: ")), "{kind}");
            let one = guide(json!({"kind":kind})).unwrap();
            let core = LIBRARY["kinds"][kind]["core"].as_array().unwrap();
            for id in core {
                assert!(
                    one.contains(&format!("- {} (", id.as_str().unwrap())),
                    "{kind} {id}"
                );
            }
        }
        let tests = guide(json!({"areas":["tests"]})).unwrap();
        assert!(!tests.contains("Writing criteria"), "{tests}");
        let ends = |id: &str| tests.lines().find(|l| l.starts_with(id)).unwrap();
        assert!(ends("- T8 ").ends_with(" Goes without saying: practice."));
        assert!(ends("- T1 ").ends_with(" Only if your task says it."));
        for (args, why) in [
            (json!({"kind":"poem"}), "Choose kind from"),
            (json!({"areas":["beauty"]}), "Choose areas from"),
            (json!({"size":"small"}), "Supply only kind, areas."),
        ] {
            let error = guide(args).unwrap_err().to_string();
            assert!(error.contains(why), "{error}");
        }
    }

    #[test]
    fn the_tools_offer_every_area_and_kind_of_the_library_and_its_limits() {
        let tools = crate::prompts::tools(true);
        let tool = |name: &str| {
            let found = tools.iter().find(|t| t["name"] == name);
            found.unwrap()["inputSchema"]["properties"].clone()
        };
        let list = &tool("task_queue")["tasks"]["items"]["properties"]["criteria"];
        assert_eq!(list["maxItems"], MAX_CRITERIA);
        let given = &list["items"]["properties"];
        let amend = tool("task_amend");
        for basis in [&given["basis"], &amend["basis"]] {
            assert_eq!(basis["properties"]["text"]["maxLength"], MAX_EVIDENCE);
            for kind in basis["properties"]["kind"]["enum"].as_array().unwrap() {
                let mut one = new("C1");
                one["basis"] = json!({"kind":kind,"text":"x"});
                let error = parse(&json!([one])).err().expect("no basis").to_string();
                assert!(!error.contains("set the kind"), "{kind}: {error}");
            }
        }
        let offered = given["area"]["enum"].as_array().unwrap();
        assert_eq!(offered.len(), areas().len());
        assert!(
            areas().iter().all(|area| offered.contains(&json!(area))),
            "{offered:?}"
        );
        for text in [
            &given["pass"],
            &given["check"],
            &amend["pass"],
            &amend["check"],
        ] {
            assert_eq!(text["maxLength"], MAX_TEXT);
        }
        assert_eq!(given["id"]["maxLength"], MAX_ID);
        let evidence = &tool("task_grade")["grades"]["items"]["properties"]["evidence"];
        assert_eq!(evidence["maxLength"], MAX_EVIDENCE);
        let kinds = tool("rubric_guide")["kind"]["enum"].clone();
        let kinds: Vec<_> = kinds
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let known = LIBRARY["kinds"].as_object().unwrap();
        assert_eq!(kinds.len(), known.len());
        assert!(
            kinds.iter().all(|kind| known.contains_key(*kind)),
            "{kinds:?}"
        );
    }
}
