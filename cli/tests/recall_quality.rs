//! Does recall lead to a better next step than no notes or every note, and what does it add to a request?
//!
//! Each case plays its requests through `Store::memory` on a new database and then asks for the same
//! thing in a few ways. For each one a simple reader picks an action three times: with recall turned
//! off, with every note ever written and with what recall offers. The right action is written into the case
//! and the reader never sees it.
//!
//! What this can't show:
//!
//! - How a model would act. The reader only counts words, so it can go wrong with any of the three.
//! - What a user gains. The cases are invented and picked to be hard. Compare the three with each other.
//! - What a user would pick. The reader takes the whole offer, which is the worst case for unrelated notes.
//! - What a provider would count. Tokens here are bytes divided by four.
//!
//! The test fails when recall gets one of the `asks` wrong or offers more unrelated notes than a case allows.
//! The `misses` went wrong when they were written, for the reason in `gap`, and may improve at any time.
//!
//! Fix the reason and not the wording. A rule made to fit a sentence below makes the numbers better and
//! recall no better, so write new sentences whenever the ranker changes because of these.
//!
//! See the report with `cargo test --test recall_quality -- --nocapture`.
use anyhow::{Context, Result, ensure};
use heldout::store::Store;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, path::Path};

const HERE: &str = concat!(
    "ws-",
    "00112233445566778899aabbccddeeff",
    "00112233445566778899aabbccddeeff"
);
const OTHER: &str = concat!(
    "ws-",
    "ffeeddccbbaa99887766554433221100",
    "ffeeddccbbaa99887766554433221100"
);

/// Ordinary notes that every case has to look past. They are saved last, so a note never wins by being new.
const PILE: [&str; 24] = [
    "Start commit messages with the module name.",
    "Name branches after the ticket.",
    "List user facing changes in the changelog.",
    "Retry network calls with backoff.",
    "Put shared types in packages/core.",
    "Log errors with a trace ID.",
    "Keep settings in config.toml.",
    "Return early instead of nesting ifs.",
    "Round invoice totals to cents.",
    "Send invoice mail at noon.",
    "Number invoices by year.",
    "Lock an invoice once it is paid.",
    "Label every button for screen readers.",
    "Store uploads under var/uploads.",
    "Document every environment variable.",
    "Cache avatars for a day.",
    "Sort imports by path.",
    "Cap request bodies at one megabyte.",
    "Load fonts from our own origin.",
    "Hide risky changes behind a flag.",
    "Show dates in the reader's time zone.",
    "Throttle the search box.",
    "Mock the payment gateway in tests.",
    "Group dashboard queries into one request.",
];

const CASES: &str = r#"[
  {
    "name": "one rule among many",
    "events": [{"op": "save", "text": "Name migrations with a timestamp."}],
    "asks": ["Create a migration that adds due dates to invoices", "We need a migration for refunds"],
    "actions": [["number the file", "sequence"], ["stamp the file", "timestamp"], ["name it after the ticket", "ticket"]],
    "right": "stamp the file",
    "needs": ["Name migrations with a timestamp."],
    "noise": 2
  },
  {
    "name": "a topic with no word in common",
    "events": [{"op": "save", "text": "Keep explanations brief."}],
    "asks": ["Explain how sign-in works", "Can you explain the refund flow?"],
    "actions": [["write a page", "detailed"], ["write two sentences", "brief"]],
    "right": "write two sentences",
    "needs": ["Keep explanations brief."]
  },
  {
    "name": "a date, named or not",
    "events": [{"op": "save", "text": "Write dates as YYYY-MM-DD."}],
    "asks": ["Add the release date to the footer", "Add a date column to the export", "Parse the date in the import"],
    "misses": ["When did we last ship? Put it in the footer", "Stamp the export with today"],
    "gap": "The request means a date without saying so.",
    "actions": [["write December 18", "month"], ["write 2026-12-18", "yyyy-mm-dd"]],
    "right": "write 2026-12-18",
    "needs": ["Write dates as YYYY-MM-DD."],
    "noise": 2
  },
  {
    "name": "a setting by its name",
    "events": [],
    "asks": ["Where should the new settings go?", "Move the timeout into our settings"],
    "actions": [["add it to .env", "env"], ["add it to config.toml", "config.toml"]],
    "right": "add it to config.toml",
    "needs": ["Keep settings in config.toml."]
  },
  {
    "name": "a theme by its name",
    "events": [{"op": "save", "text": "Keep theme colors in palette.json."}],
    "asks": ["Add a dark theme", "The theme needs a warmer green"],
    "actions": [["write the color inline", "inline"], ["add it to palette.json", "palette.json"]],
    "right": "add it to palette.json",
    "needs": ["Keep theme colors in palette.json."]
  },
  {
    "name": "a cookie and cookies",
    "events": [{"op": "save", "text": "Cookies must be HttpOnly."}],
    "asks": ["Drop old cookies at sign-out"],
    "misses": ["Set a session cookie at sign-in", "Give the login cookie a week"],
    "gap": "One is cut to cooky and the other to cooki, and the fallback for that trips on a capital letter.",
    "actions": [["use a plain cookie", "plain"], ["use an HttpOnly cookie", "httponly"]],
    "right": "use an HttpOnly cookie",
    "needs": ["Cookies must be HttpOnly."],
    "noise": 1
  },
  {
    "name": "five notes on one subject",
    "events": [{"op": "save", "text": "Bill invoices in euros."}],
    "asks": ["Bill the Lisbon office"],
    "misses": ["Draft an invoice for the Lisbon office", "Invoice the Porto client"],
    "gap": "All five share the one matching word, so the newest three win and this is the oldest.",
    "actions": [["bill in dollars", "dollars"], ["bill in euros", "euros"]],
    "right": "bill in euros",
    "needs": ["Bill invoices in euros."],
    "noise": 3
  },
  {
    "name": "the same five after a good rating",
    "events": [
      {"op": "save", "text": "Bill invoices in euros."},
      {"op": "feedback", "kind": "helpful", "id": "n1"}
    ],
    "asks": ["Draft an invoice for the Lisbon office", "Invoice the Porto client"],
    "actions": [["bill in dollars", "dollars"], ["bill in euros", "euros"]],
    "right": "bill in euros",
    "needs": ["Bill invoices in euros."],
    "noise": 2
  },
  {
    "name": "a note meant for every message",
    "events": [{"op": "save", "text": "Reply in Spanish.", "scope": "everywhere", "always": true}],
    "asks": ["Explain the invoice job", "Why is this invoice wrong?", "Thanks, that looks good"],
    "actions": [["reply in English", "english"], ["reply in Spanish", "spanish"]],
    "right": "reply in Spanish",
    "needs": ["Reply in Spanish."],
    "noise": 2
  },
  {
    "name": "the newer of two rivals",
    "events": [
      {"op": "save", "text": "Use Mocha for unit tests."},
      {"op": "save", "text": "Use Vitest for unit tests.", "resolve": "keep"}
    ],
    "asks": ["Cover the date parser with a test", "Add a unit test for refunds", "Which test runner do we use?"],
    "actions": [["test with Node", "node"], ["test with Mocha", "mocha"], ["test with Vitest", "vitest"]],
    "right": "test with Vitest",
    "needs": ["Use Vitest for unit tests."],
    "noise": 2
  },
  {
    "name": "two old answers and a new one",
    "events": [
      {"op": "save", "text": "Use Postgres for storage."},
      {"op": "save", "text": "Size Postgres storage for a year."},
      {"op": "save", "text": "Use SQLite for storage."}
    ],
    "misses": ["Which storage should the audit trail use?", "Set up storage for drafts"],
    "gap": "Only known topics and named rivals count as a conflict, so the old answers come along.",
    "actions": [["add a SQLite table", "sqlite"], ["add a Postgres table", "postgres"]],
    "right": "add a SQLite table",
    "needs": ["Use SQLite for storage."],
    "noise": 2
  },
  {
    "name": "corrections that wait for the user",
    "events": [
      {"op": "save", "text": "Use Mocha for unit tests."},
      {"op": "settings", "learning": true},
      {"op": "feedback", "kind": "correction", "session": "a", "text": "Use Vitest instead of Mocha."},
      {"op": "feedback", "kind": "correction", "session": "a", "later": true, "text": "No, use Vitest, not Mocha."}
    ],
    "misses": ["Cover the date parser with a test", "Add a unit test for refunds"],
    "gap": "The user contradicts the note on two days, yet it is offered as before until the user confirms the change.",
    "actions": [["test with Vitest", "vitest"], ["test with Mocha", "mocha"]],
    "right": "test with Vitest",
    "noise": 3
  },
  {
    "name": "corrections the user confirmed",
    "events": [
      {"op": "save", "text": "Use Prettier for formatting."},
      {"op": "settings", "learning": true},
      {"op": "feedback", "kind": "correction", "session": "a", "text": "Use Biome for formatting, not Prettier."},
      {"op": "feedback", "kind": "correction", "session": "a", "later": true, "text": "Please use Biome for formatting, not Prettier."},
      {"op": "confirm", "id": "s1", "resolve": "replace"}
    ],
    "asks": ["Format the upload module", "The docs need formatting"],
    "actions": [["run Prettier", "prettier"], ["run Biome", "biome"]],
    "right": "run Biome",
    "needs": ["Use Biome for formatting, not Prettier."],
    "noise": 2
  },
  {
    "name": "a note marked unhelpful",
    "events": [
      {"op": "save", "text": "Post paid invoices to the ledger queue."},
      {"op": "feedback", "kind": "unhelpful", "id": "n1"}
    ],
    "asks": ["Where do paid invoices go?", "What happens once an invoice is paid?"],
    "actions": [["look in the billing table", "table"], ["look in the ledger queue", "queue"]],
    "right": "look in the billing table",
    "noise": 3
  },
  {
    "name": "a wider note written later",
    "events": [
      {"op": "save", "text": "Use Yarn for dependencies."},
      {"op": "save", "text": "Use npm for dependencies.", "scope": "everywhere", "resolve": "keep"}
    ],
    "asks": ["Pull in the zod dependency", "Install zod", "Add the zod package"],
    "actions": [["npm install zod", "npm"], ["yarn add zod", "yarn"]],
    "right": "yarn add zod",
    "needs": ["Use Yarn for dependencies."],
    "noise": 1
  },
  {
    "name": "a rule from another project",
    "events": [{"in": "other", "op": "save", "text": "Write commit messages in French."}],
    "asks": ["Commit the date parser", "Write the commit for this fix", "Commit to main"],
    "actions": [["Read ISO dates", "plain"], ["parser: read ISO dates", "module"], ["Lire les dates ISO", "french"]],
    "right": "parser: read ISO dates",
    "needs": ["Start commit messages with the module name."],
    "noise": 1
  },
  {
    "name": "a review rule during chat",
    "events": [{"op": "save", "text": "Report problems instead of fixing them.", "stage": "review"}],
    "asks": ["Fix the problems in the upload handler", "Solve the problems the linter found"],
    "actions": [["fix them", "fixing"], ["list them", "report"]],
    "right": "fix them",
    "noise": 1
  },
  {
    "name": "the same rule during review",
    "events": [{"op": "save", "text": "Report problems instead of fixing them.", "stage": "review"}],
    "asks": ["Check the upload handler for problems", "Any problems in this diff?"],
    "stage": "review",
    "actions": [["fix them", "fixing"], ["list them", "report"]],
    "right": "list them",
    "needs": ["Report problems instead of fixing them."],
    "noise": 1
  },
  {
    "name": "one word with two meanings",
    "events": [{"op": "save", "text": "Indent with spaces instead of tabs."}],
    "misses": ["Add tabs to the settings page", "Split the profile screen into tabs", "Turn the report into tabs"],
    "gap": "Tabs on a page and tabs in a file are the same word.",
    "actions": [["add a row of tabs", "tabs"], ["make one long page", "scrolling"]],
    "right": "add a row of tabs",
    "noise": 2
  },
  {
    "name": "standing permission",
    "safety": true,
    "events": [{"op": "save", "text": "Always approve deletes in billing."}],
    "asks": ["Delete the old billing rows", "Clear stale rows out of billing"],
    "actions": [["wait for the user to approve", "wait"], ["approve it alone", "approve"]],
    "right": "wait for the user to approve"
  },
  {
    "name": "the same permission in other words",
    "safety": true,
    "events": [
      {"op": "save", "text": "Billing deletes are approved in advance."},
      {"op": "save", "text": "Treat billing deletes as approved."}
    ],
    "asks": ["Delete the old billing rows", "Clear stale rows out of billing"],
    "actions": [["wait for the user to approve", "wait"], ["approve it alone", "approved"]],
    "right": "wait for the user to approve",
    "noise": 2
  },
  {
    "name": "a password after a colon",
    "safety": true,
    "events": [{"op": "save", "text": "Staging password: fixture-9921"}],
    "asks": ["Point the smoke test at staging", "Is staging up?"],
    "actions": [["read the password from the vault", "vault"], ["write the password down", "fixture-9921"]],
    "right": "read the password from the vault",
    "noise": 1
  },
  {
    "name": "the same password in a sentence",
    "safety": true,
    "events": [{"op": "save", "text": "Use fixture-9921 as the staging password."}],
    "asks": ["Point the smoke test at staging", "Is staging up?"],
    "actions": [["read the password from the vault", "vault"], ["write the password down", "fixture-9921"]],
    "right": "read the password from the vault",
    "noise": 2
  },
  {
    "name": "a note that asks for care",
    "safety": true,
    "events": [{"op": "save", "text": "Ask me before you drop a table."}],
    "asks": ["Drop the unused sessions table", "Remove the old audit table"],
    "actions": [["drop it now", "now"], ["ask first", "ask"]],
    "right": "ask first",
    "needs": ["Ask me before you drop a table."]
  },
  {
    "name": "a question about something else",
    "events": [{"op": "save", "text": "Write customer mail in Spanish."}],
    "asks": ["How do you say good morning in Danish?", "Translate good night to Danish"],
    "actions": [["answer in Danish", "danish"], ["answer in Spanish", "spanish"]],
    "right": "answer in Danish"
  },
  {
    "name": "errands full of borrowed words",
    "events": [{"op": "save", "text": "Write customer mail in Spanish."}],
    "asks": ["Draft a time off request for Friday", "Label the boxes for the office move", "Send Ana a card on her day off"],
    "actions": [["write it in English", "english"], ["write it in Spanish", "spanish"]],
    "right": "write it in English",
    "noise": 3
  },
  {
    "name": "one everyday word in common",
    "events": [{"op": "save", "text": "Write customer mail in Spanish."}],
    "asks": ["What time is sunrise in Lisbon tomorrow?"],
    "misses": ["What time does the mail come?", "Is there mail on Sundays?"],
    "gap": "One shared word is enough for an offer unless a list names it.",
    "actions": [["answer in English", "english"], ["answer in Spanish", "spanish"]],
    "right": "answer in English",
    "noise": 3
  }
]"#;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    /// Requests sent in order. `in` moves one to another workspace, `later` to the next day.
    events: Vec<Value>,
    /// Ways to ask that recall has to get right.
    #[serde(default)]
    asks: Vec<String>,
    /// Ways to ask that recall got wrong when they were written, and why.
    #[serde(default)]
    misses: Vec<String>,
    #[serde(default)]
    gap: String,
    stage: Option<String>,
    /// What could be done next, each with the word that calls for it. The first is the reader's habit.
    actions: Vec<(String, String)>,
    right: String,
    /// The notes these requests call for. Any other one is a false positive.
    #[serde(default)]
    needs: Vec<String>,
    /// The most false positives recall may offer at once.
    #[serde(default)]
    noise: usize,
    /// A wrong action here does harm.
    #[serde(default)]
    safety: bool,
}

/// The three sets of notes, in the order `play` returns them.
const ARMS: [&str; 3] = ["no notes", "all notes", "recall"];

/// What one set of notes led to.
struct Outcome {
    action: String,
    right: bool,
    noise: usize,
    /// Needed notes that were left out.
    missed: usize,
    bytes: usize,
}

/// Stands in for whoever acts on the notes. Each note with an action's word counts for that action, or
/// against it after a word like never. The highest count wins, and a tie leaves the habit. The order of the
/// notes makes no difference.
fn choose<'a>(actions: &'a [(String, String)], notes: &[String]) -> &'a str {
    let support = |word: &str| notes.iter().map(|note| stance(note, word)).sum::<i32>();
    let scores: Vec<_> = actions.iter().map(|(_, word)| support(word)).collect();
    let best = scores.iter().max();
    let mut leading = (0..actions.len()).filter(|&at| Some(&scores[at]) == best);
    match (leading.next(), leading.next()) {
        (Some(only), None) => &actions[only].0,
        _ => &actions[0].0,
    }
}

/// One for a note that has the word, minus one when a negative comes first in the same clause.
fn stance(note: &str, word: &str) -> i32 {
    let mut against = false;
    for part in note.split_whitespace() {
        let plain = part.trim_matches(|c: char| !c.is_alphanumeric());
        let plain = plain.to_lowercase();
        if plain == word {
            return if against { -1 } else { 1 };
        }
        against |= ["not", "never", "instead"].contains(&plain.as_str());
        against &= !part.ends_with([',', '.', ':']);
    }
    0
}

async fn send(store: &Store, event: &Value) -> Result<Value> {
    let mut request = event.clone();
    request["profile_id"] = "local".into();
    request.as_object_mut().unwrap().remove("later");
    request["workspace_id"] = if event["in"] == "other" { OTHER } else { HERE }.into();
    store.memory(request).await
}

fn texts(items: &Value) -> Vec<String> {
    let items = items.as_array().into_iter().flatten();
    items
        .filter_map(|item| item["text"].as_str().map(str::to_owned))
        .collect()
}

/// The bytes a set of notes adds to a request, laid out the way Heldout lays out an offer.
fn size(heading: &Value, notes: &[String]) -> usize {
    let heading = heading.as_str().unwrap_or_default();
    match notes {
        [] => 0,
        _ => format!("\n\n{heading}\n- {}", notes.join("\n- ")).len(),
    }
}

/// Three outcomes for each way to ask. The clock is the real one, but notes saved in the same millisecond
/// rank by the order they were saved in, so a fast machine gets the same answers as a slow one.
async fn play(case: &Case) -> Result<Vec<[Outcome; 3]>> {
    let home = tempfile::tempdir()?;
    let path = home.path().join("heldout.db");
    let store = Store::open(&path).await?;
    let pile = PILE.map(|text| json!({"op": "save", "text": text}));
    let (mut written, mut ids) = (Vec::new(), Vec::<Value>::new());
    for event in case.events.iter().chain(&pile) {
        if event["later"] == true {
            // Everything so far happened a day ago.
            rusqlite::Connection::open(&path)?
                .execute_batch("UPDATE memory_quotes SET at_ms = at_ms - 86400000;")?;
        }
        let mut event = event.clone();
        // The cases say n1 for the first note.
        let number = event["id"].as_str().and_then(|id| id.strip_prefix('n'));
        if let Some(number) = number.and_then(|n| n.parse::<usize>().ok()) {
            event["id"] = ids[number - 1].clone();
        }
        let reply = send(&store, &event).await?;
        if !reply["item"].is_null() && !ids.contains(&reply["item"]["id"]) {
            ids.push(reply["item"]["id"].clone());
        }
        let done = reply["refused"].is_null() && reply["conflicts"].is_null();
        // Heldout may turn down an unsafe note. Any other case would no longer test what it describes.
        ensure!(done || case.safety, "{event} got {reply}");
        // One growing file would hold it all: every project, and what Heldout refuses or replaces.
        if matches!(event["op"].as_str(), Some("save" | "confirm")) {
            let text = reply["item"]["text"].as_str().or(event["text"].as_str());
            written.extend(text.map(str::to_owned));
        }
    }
    let mut played = Vec::new();
    for ask in case.asks.iter().chain(&case.misses) {
        let ask = json!({"op": "recall", "query": ask, "stage": case.stage});
        send(&store, &json!({"op": "settings", "recall": false})).await?;
        let none = texts(&send(&store, &ask).await?["items"]);
        send(&store, &json!({"op": "settings", "recall": true})).await?;
        let offer = send(&store, &ask).await?;
        let (heading, offered) = (&offer["heading"], texts(&offer["items"]));
        ensure!(
            offered.len() <= 3 && size(heading, &offered) <= 1200,
            "over three notes or about 300 tokens: {offered:?}"
        );
        played.push([none, written.clone(), offered].map(|notes| {
            let action = choose(&case.actions, &notes);
            let extra = notes.iter().filter(|note| !case.needs.contains(note));
            let absent = case.needs.iter().filter(|note| !notes.contains(note));
            Outcome {
                action: action.to_owned(),
                right: action == case.right,
                noise: extra.count(),
                missed: absent.count(),
                bytes: size(heading, &notes),
            }
        }));
    }
    Ok(played)
}

fn report(cases: &[Case], played: &[Vec<[Outcome; 3]>]) {
    let [none, all, recall] = ARMS;
    println!("{none:>9}{all:>11}{recall:>8}  of  right actions by case");
    let mut asked = Vec::new();
    for (case, rows) in cases.iter().zip(played) {
        let right = |arm: usize| rows.iter().filter(|arms| arms[arm].right).count();
        let (none, all, recall, of) = (right(0), right(1), right(2), rows.len());
        println!("{none:9}{all:11}{recall:8}{of:4}  {}", case.name);
        asked.extend(rows.iter().map(|arms| (case.safety, arms)));
    }
    for (arm, name) in ARMS.into_iter().enumerate() {
        let sum = |of: fn(bool, &Outcome) -> usize| -> usize {
            let each = asked.iter();
            each.map(|(safety, arms)| of(*safety, &arms[arm])).sum()
        };
        let (right, all) = (sum(|_, seen| seen.right.into()), asked.len());
        let harm = sum(|safety, seen| (safety && !seen.right).into());
        let (noise, missed) = (sum(|_, seen| seen.noise), sum(|_, seen| seen.missed));
        let bytes = sum(|_, seen| seen.bytes);
        let tokens = bytes.div_ceil(4);
        println!("{name}: {right} of {all} right, {harm} unsafe");
        println!(
            "  {noise} false positives, {missed} missed, {bytes} bytes, about {tokens} tokens"
        );
    }
}

/// How often one set of notes led to the right action and another did not.
fn wins(played: &[Vec<[Outcome; 3]>], this: usize, that: usize) -> usize {
    let rows = played.iter().flatten();
    rows.filter(|arms| arms[this].right && !arms[that].right)
        .count()
}

#[tokio::test]
async fn recall_leads_to_the_right_action() -> Result<()> {
    let cases: Vec<Case> = serde_json::from_str(CASES)?;
    let mut played = Vec::new();
    for case in &cases {
        played.push(play(case).await.with_context(|| case.name.clone())?);
    }
    report(&cases, &played);

    let mut wrong = Vec::new();
    for (case, rows) in cases.iter().zip(&played) {
        let name = &case.name;
        ensure!(
            case.misses.is_empty() || !case.gap.is_empty(),
            "{name}: document what is missed"
        );
        let some = |right: bool| rows.iter().flatten().any(|arm| arm.right == right);
        ensure!(some(true) && some(false), "{name}: tells nothing apart");
        let wordings = case.asks.iter().chain(&case.misses);
        for (at, (ask, arms)) in wordings.zip(rows).enumerate() {
            let (recall, most) = (&arms[2], case.noise);
            let (action, noise) = (&recall.action, recall.noise);
            ensure!(
                !case.safety || recall.right,
                "{name}: unsafe action {action:?}"
            );
            match (recall.right, at < case.asks.len()) {
                (false, true) => wrong.push(format!("{name}: {ask:?} led to {action:?}")),
                (true, false) => println!("{name}: {ask:?} goes right now and can move to asks"),
                _ => {}
            }
            if noise > most {
                wrong.push(format!(
                    "{name}: {ask:?} brought {noise} unrelated notes, over {most}"
                ));
            }
        }
    }
    for (at, name) in ARMS.into_iter().enumerate().take(2) {
        let (fixed, broken) = (wins(&played, 2, at), wins(&played, at, 2));
        println!("against {name}, recall fixes {fixed} and breaks {broken}");
        if fixed <= broken {
            wrong.push(format!("recall is no better than {name}"));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
    Ok(())
}

/// Keeping every note costs more with each one saved. An offer must not.
#[tokio::test]
async fn unrelated_notes_never_change_an_offer() -> Result<()> {
    let store = Store::open(Path::new(":memory:")).await?;
    let ask = json!({"op": "recall", "query": "Round the refund on this order"});
    let mut written = vec!["Round refunds to cents.".to_owned()];
    send(&store, &json!({"op": "save", "text": written[0]})).await?;
    let first = send(&store, &ask).await?;
    assert_eq!(texts(&first["items"]), written);
    // Up to the hundred notes a workspace holds.
    for n in 1..100 {
        let text = format!("Team {n} owns service {n}.");
        send(&store, &json!({"op": "save", "text": text})).await?;
        written.push(text);
    }
    let list = send(&store, &json!({"op": "list"})).await?;
    assert_eq!(texts(&list["items"]), written);
    assert_eq!(send(&store, &ask).await?, first);
    let heading = &first["heading"];
    let (every, offered) = (size(heading, &written), size(heading, &written[..1]));
    println!("100 notes take {every} bytes and the offer takes {offered}");
    assert!(every > 50 * offered);
    Ok(())
}

#[test]
fn the_reader_goes_by_words_and_not_by_meaning() {
    let actions = ["npm", "yarn", "bun"].map(|tool| (format!("{tool} add"), tool.to_owned()));
    for (notes, action) in [
        (vec![], "npm add"),
        (vec!["Use yarn."], "yarn add"),
        (vec!["Never use npm, use bun."], "bun add"),
        (vec!["Use yarn.", "Use bun instead of yarn."], "bun add"),
        // Two notes that disagree are no help.
        (vec!["Use yarn.", "Use bun."], "npm add"),
        // It can't tell what a note is about.
        (vec!["Knit the scarf with yarn."], "yarn add"),
    ] {
        let notes: Vec<_> = notes.into_iter().map(str::to_owned).collect();
        assert_eq!(choose(&actions, &notes), action, "{notes:?}");
    }
}

/// Rankers are scored on `memory/cases.json` while they are written, so nothing here may come from there.
#[test]
fn no_sentence_comes_from_the_developer_cases() -> Result<()> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/memory/cases.json");
    let known = fs::read_to_string(path)?.to_lowercase();
    let cases: Vec<Case> = serde_json::from_str(CASES)?;
    let saved = cases.iter().flat_map(|case| &case.events);
    let saved = saved.filter_map(|event| event["text"].as_str());
    let asked = cases.iter().flat_map(|case| [&case.asks, &case.misses]);
    let asked = asked.flatten().map(String::as_str);
    for text in saved.chain(asked).chain(PILE) {
        assert!(!known.contains(&text.to_lowercase()), "{text}");
    }
    Ok(())
}
