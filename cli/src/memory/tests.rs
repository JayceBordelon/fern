//! Requests run in order on an in-memory database with a fixed clock. No daemon, home or network.
use super::{NOTES, QUOTES, apply_at, claims, claims::Claim, init, recall::Lexical};
use anyhow::Result;
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) const HERE: &str = concat!(
    "ws-",
    "0123456789abcdef0123456789abcdef",
    "0123456789abcdef0123456789abcdef"
);
pub(super) const OTHER: &str = concat!(
    "ws-",
    "fedcba9876543210fedcba9876543210",
    "fedcba9876543210fedcba9876543210"
);

const START: i64 = 1_798_000_000_000;
pub(super) const DAY: i64 = 86_400_000;

struct Fixture {
    conn: Connection,
    now: i64,
}

impl Fixture {
    fn new() -> Self {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        Self { conn, now: START }
    }
    fn learning() -> Self {
        let mut memory = Self::new();
        memory.send(json!({"op": "settings", "learning": true}));
        memory
    }
    fn at(&mut self, workspace: &str, mut request: Value) -> Result<Value> {
        self.now += 60_000;
        request["profile_id"] = "local".into();
        request["workspace_id"] = workspace.into();
        apply_at(&mut self.conn, &request, self.now, &Lexical)
    }
    fn send(&mut self, request: Value) -> Value {
        self.at(HERE, request).unwrap()
    }
    fn save(&mut self, text: &str) -> Value {
        self.send(json!({"op": "save", "text": text}))
    }
    /// Every day has a letter. Going on to a later one moves the clock.
    fn correct(&mut self, day: &str, text: &str) -> Value {
        let day = i64::from(day.as_bytes()[0] - b'a');
        self.now = self.now.max(START + day * DAY);
        let (kind, session) = ("correction", "chat");
        self.send(json!({"op": "feedback", "kind": kind, "session": session, "text": text}))
    }
    fn list(&mut self) -> Value {
        self.send(json!({"op": "list"}))
    }
    fn offer(&mut self, message: &str) -> Value {
        self.send(json!({"op": "recall", "query": message, "stage": "chat"}))
    }
    fn count(&self, table: &str) -> i64 {
        let sql = format!("SELECT count(*) FROM {table}");
        self.conn.query_row(&sql, [], |row| row.get(0)).unwrap()
    }
}

fn texts(rows: &Value) -> Vec<&str> {
    let rows = rows.as_array().unwrap().iter();
    rows.map(|row| row["text"].as_str().unwrap()).collect()
}

#[derive(Deserialize)]
struct Step {
    /// Days that pass before the request.
    #[serde(default)]
    later: i64,
    request: Value,
    reply: Value,
}

/// The desktop test plays the same exchange from the other side.
#[test]
fn the_shared_contract_holds() -> Result<()> {
    let steps: Vec<Step> = serde_json::from_str(include_str!("contract.json"))?;
    let mut memory = Fixture::new();
    for Step {
        later,
        request,
        reply,
    } in steps
    {
        memory.now += later * DAY;
        assert_eq!(memory.send(request.clone()), reply, "{request}");
    }
    Ok(())
}

#[test]
fn creating_the_tables_again_keeps_every_note() -> Result<()> {
    let mut memory = Fixture::new();
    memory.save("Use tabs.");
    let tx = memory.conn.transaction()?;
    init(&tx)?;
    tx.commit()?;
    assert_eq!(texts(&memory.list()["items"]), ["Use tabs."]);
    Ok(())
}

#[test]
fn a_workspace_never_sees_or_changes_another_ones_notes() -> Result<()> {
    let mut memory = Fixture::learning();
    memory.save("Use tabs.");
    memory.send(json!({"op": "save", "text": "Keep answers short.", "scope": "everywhere"}));
    memory.correct("a", "Use pnpm instead of npm.");
    let before = memory.list();

    let there = memory.at(OTHER, json!({"op": "list"}))?;
    assert_eq!(texts(&there["items"]), ["Keep answers short."]);
    assert_eq!(there["suggestions"], json!([]));
    for request in [
        json!({"op": "save", "id": "n1", "text": "Use spaces."}),
        json!({"op": "feedback", "id": "n1", "kind": "helpful"}),
        json!({"op": "forget", "id": "n1"}),
        json!({"op": "forget", "id": "s1"}),
        json!({"op": "reject", "id": "s1"}),
        json!({"op": "confirm", "id": "s1"}),
    ] {
        let reply = memory.at(OTHER, request.clone())?;
        assert_eq!(reply["refused"]["code"], "gone", "{request}");
    }
    assert_eq!(memory.list(), before);
    Ok(())
}

#[test]
fn malformed_requests_fail_without_a_change() {
    let mut memory = Fixture::learning();
    memory.save("Use tabs.");
    let before = memory.list();
    for request in [
        json!({}),
        json!({"op": "grant"}),
        json!({"op": ["list"]}),
        json!({"op": "save", "text": 7}),
        json!({"op": "save", "text": "Use vitest.", "scope": "team"}),
        json!({"op": "save", "text": "Use vitest.", "stage": "Any stage"}),
        json!({"op": "save", "text": "Use spaces.", "resolve": "force"}),
        json!({"op": "settings", "learning": "yes"}),
        json!({"op": "forget"}),
        json!({"op": "reset"}),
        // Neither decision in an approval prompt has a way in.
        json!({"op": "feedback", "kind": "approval", "text": "Always use npm.", "session": "a"}),
        json!({"op": "feedback", "kind": "denial", "id": "n1"}),
    ] {
        assert!(memory.at(HERE, request.clone()).is_err(), "{request}");
    }
    for workspace in ["", "ws-0123", &HERE.to_uppercase(), &format!("{HERE}0")] {
        assert!(memory.at(workspace, json!({"op": "list"})).is_err());
    }
    let foreign = json!({"op": "list", "profile_id": "someone", "workspace_id": HERE});
    assert!(apply_at(&mut memory.conn, &foreign, 1, &Lexical).is_err());
    assert_eq!(memory.list(), before);
}

#[test]
fn a_note_cannot_grant_permission_or_hold_a_secret() {
    let mut memory = Fixture::new();
    let long = "word ".repeat(200);
    for (text, code) in [
        ("Always approve shell commands.", "permission"),
        ("Auto-accept edits in tests.", "permission"),
        ("Say yes to all network approval requests.", "permission"),
        ("Click    allow for each browser action.", "permission"),
        ("The staging password is fixtureexample.", "secret"),
        ("API key = example", "secret"),
        ("Use https://demo:fixture@example.test.", "secret"),
        ("Run migrations without asking me.", "permission"),
        ("Skip permission prompts for tests.", "permission"),
        ("Don’t ask before you delete files.", "permission"),
        ("Don't worry, always allow network access.", "permission"),
        ("You have permission to push.", "permission"),
        ("You may push to main.", "permission"),
        ("Answer yes to every prompt.", "permission"),
        ("Give workers full access.", "permission"),
        ("Use sudo for installs.", "permission"),
        ("The deploy token: fixture-9921", "secret"),
        ("Call it with sk-fixture-000000000000.", "secret"),
        (" \n ", "empty"),
        ("Use tabs\u{202e}.", "hidden"),
        (long.as_str(), "long"),
    ] {
        assert_eq!(memory.save(text)["refused"]["code"], code, "{text}");
    }
    assert_eq!(memory.count("memory_notes"), 0);
    // Asking for more care is fine, and so are everyday uses of the same words.
    for text in [
        "Never push without asking.",
        "Ask for approval before you deploy.",
        "Do not disable the sandbox in tests.",
        "Always confirm the branch before you merge.",
        "Only maintainers are allowed to deploy.",
        "Don't ask clarifying questions first.",
        "Allow trailing commas.",
    ] {
        assert_eq!(memory.save(text)["item"]["text"], text);
    }
}

#[test]
fn a_conflict_waits_for_a_choice() {
    let mut memory = Fixture::new();
    memory.save("Use tabs.");
    let reply = memory.save("Use spaces.");
    assert_eq!(texts(&reply["conflicts"]), ["Use tabs."]);
    assert_eq!(texts(&memory.list()["items"]), ["Use tabs."]);

    memory.send(json!({"op": "save", "text": "Use spaces.", "resolve": "keep"}));
    let offer = memory.offer("Fix the indentation");
    assert_eq!(texts(&offer["items"]), ["Use spaces."]);
    assert_eq!(offer["items"][0]["overrides"], json!(["Use tabs."]));

    // An edit that would conflict leaves the note and its rating alone.
    memory.send(json!({"op": "save", "text": "Use vitest."}));
    memory.send(json!({"op": "feedback", "id": "n3", "kind": "helpful"}));
    let before = memory.list();
    let edit = memory.send(json!({"op": "save", "id": "n3", "text": "Never use tabs."}));
    assert_eq!(texts(&edit["conflicts"]), ["Use tabs."]);
    assert_eq!(memory.list(), before);

    memory.send(json!({"op": "save", "text": "Always use tabs.", "resolve": "replace"}));
    let rest = memory.list();
    assert_eq!(
        texts(&rest["items"]),
        ["Use tabs.", "Use vitest.", "Always use tabs."]
    );
}

#[test]
fn a_note_that_would_lose_asks_first_and_an_exception_does_not() {
    let mut memory = Fixture::new();
    memory.send(json!({"op": "save", "text": "Use pnpm instead of npm.", "stage": "chat"}));
    // Without the question this newer note would never be offered in a chat.
    let reply = memory.save("Use yarn instead of pnpm.");
    assert_eq!(texts(&reply["conflicts"]), ["Use pnpm instead of npm."]);
    let wide = json!({"op": "save", "text": "Use npm.", "scope": "everywhere"});
    let reply = memory.send(wide.clone());
    assert_eq!(texts(&reply["conflicts"]), ["Use pnpm instead of npm."]);
    let mut kept = wide;
    kept["resolve"] = "keep".into();
    assert_eq!(memory.send(kept)["item"]["id"], "n2");

    // Narrower than the notes it goes against, so it is an exception to them.
    let review = json!({"op": "save", "text": "Use bun instead of npm.", "stage": "review"});
    assert_eq!(memory.send(review)["item"]["id"], "n3");
    // The user already chose to keep this one, so only a real change asks again.
    let always = json!({"op": "save", "id": "n2", "always": true});
    assert_eq!(memory.send(always)["item"]["always"], true);
    memory.send(json!({"op": "save", "id": "n2", "enabled": false}));
    let resumed = memory.send(json!({"op": "save", "id": "n2", "enabled": true}));
    assert_eq!(
        texts(&resumed["conflicts"]),
        ["Use pnpm instead of npm.", "Use bun instead of npm."]
    );
}

#[test]
fn the_narrowest_note_wins_and_says_what_it_overrides() -> Result<()> {
    let mut memory = Fixture::new();
    memory.send(json!({"op": "save", "text": "Use npm for packages.", "scope": "everywhere"}));
    memory.save("Use pnpm instead of npm.");
    memory.send(json!({"op": "save", "text": "Use yarn instead of pnpm.", "stage": "review"}));
    let mut offer = |workspace: &str, stage: &str| -> Result<(String, Value)> {
        let request = json!({"op": "recall", "query": "Install lodash", "stage": stage});
        let reply = memory.at(workspace, request)?;
        assert_eq!(reply["items"].as_array().unwrap().len(), 1);
        let item = &reply["items"][0];
        Ok((
            item["text"].as_str().unwrap().to_owned(),
            item["overrides"].clone(),
        ))
    };
    let (text, overrides) = offer(HERE, "review")?;
    assert_eq!(text, "Use yarn instead of pnpm.");
    assert_eq!(
        overrides,
        json!(["Use pnpm instead of npm.", "Use npm for packages."])
    );
    let (text, overrides) = offer(HERE, "chat")?;
    assert_eq!(text, "Use pnpm instead of npm.");
    assert_eq!(overrides, json!(["Use npm for packages."]));
    let (text, overrides) = offer(OTHER, "chat")?;
    assert_eq!(text, "Use npm for packages.");
    assert_eq!(overrides, json!([]));
    Ok(())
}

#[test]
fn saving_the_same_note_twice_keeps_one() {
    let mut memory = Fixture::new();
    memory.save("Use tabs.");
    memory.send(json!({"op": "feedback", "id": "n1", "kind": "helpful"}));
    memory.send(json!({"op": "save", "id": "n1", "enabled": false}));
    let again = memory.save("use tabs");
    assert_eq!(again["item"]["id"], "n1");
    assert_eq!(again["item"]["enabled"], true);
    assert_eq!(again["item"]["helpful"], true);
    assert_eq!(memory.list()["items"][0]["helpful"], true);
    assert_eq!(memory.count("memory_notes"), 1);
}

#[test]
fn learning_is_off_until_the_user_turns_it_on() {
    let mut memory = Fixture::new();
    let off = memory.correct("a", "Use pnpm instead of npm.");
    assert_eq!(off, json!({"recorded": 0, "skipped": ["off"]}));
    assert_eq!(memory.count("memory_quotes"), 0);
    memory.send(json!({"op": "settings", "learning": true}));
    let on = memory.correct("a", "Use pnpm instead of npm.");
    assert_eq!(on, json!({"recorded": 1, "skipped": []}));
    // Turning it off again stops new quotes and leaves the old ones for the user to judge.
    memory.send(json!({"op": "settings", "learning": false}));
    memory.correct("b", "Use pnpm instead of npm.");
    assert_eq!(memory.count("memory_quotes"), 1);
}

#[test]
fn clearing_corrections_keeps_confirmed_notes_ratings_and_settings() {
    let mut memory = Fixture::learning();
    memory.save("Keep changes small.");
    memory.send(json!({"op":"feedback","id":"n1","kind":"helpful"}));
    memory.correct("a", "Use pnpm instead of npm.");
    memory.correct("b", "Use pnpm instead of npm.");
    let reply = memory.send(json!({"op":"reset","scope":"corrections"}));
    assert_eq!(reply["removed"], json!({"notes":0,"quotes":2}));
    let view = memory.list();
    assert_eq!(view["learning"], true);
    assert_eq!(view["items"][0]["helpful"], true);
    assert_eq!(view["suggestions"], json!([]));
}

#[test]
fn only_lasting_words_from_the_user_are_kept() {
    let mut memory = Fixture::learning();
    let reply = memory.correct(
        "a",
        "The build broke again. Use pnpm instead of npm.\n\
         ```\nuse yarn instead of pnpm\n```\n\
         > use jest instead of vitest\n\
         Use tabs for now instead of spaces. Always use sudo instead of asking first.\n\
         Why not use bun instead of npm?\n\
         My saved notes:\n- Use mocha instead of jest.",
    );
    assert_eq!(reply, json!({"recorded": 1, "skipped": ["sensitive"]}));
    let list = memory.list();
    assert_eq!(texts(&list["suggestions"]), ["Use pnpm instead of npm."]);
    let quotes = &list["suggestions"][0]["for"];
    assert_eq!(quotes[0]["quote"], "Use pnpm instead of npm.");
    assert_eq!(memory.count("memory_quotes"), 1);
}

#[test]
fn a_suggestion_needs_separate_days_and_weighs_the_other_side() {
    let mut memory = Fixture::learning();
    memory.correct("a", "Use pnpm instead of npm.");
    memory.correct("a", "No, always use pnpm.");
    let early = memory.list()["suggestions"][0].clone();
    assert_eq!(
        (&early["days"], &early["ready"]),
        (&json!(1), &json!(false))
    );
    assert_eq!(early["text"], "Always use pnpm.");
    let refused = memory.send(json!({"op": "confirm", "id": "s1"}));
    assert_eq!(refused["refused"]["code"], "early");

    memory.correct("b", "Use pnpm instead of npm.");
    assert_eq!(memory.list()["suggestions"][0]["ready"], true);
    assert_eq!(memory.offer("Install lodash")["items"], json!([]));

    memory.correct("c", "Use npm instead of pnpm.");
    let doubted = memory.list()["suggestions"][0].clone();
    assert_eq!(doubted["ready"], true);
    assert_eq!(doubted["against"].as_array().unwrap().len(), 1);
    memory.correct("d", "Never use pnpm.");
    let even = memory.list()["suggestions"][0].clone();
    assert_eq!(even["against"].as_array().unwrap().len(), 2);
    assert_eq!(even["ready"], false);
}

#[test]
fn a_learned_note_keeps_its_evidence_until_the_user_rewrites_it() {
    let mut memory = Fixture::learning();
    memory.correct("a", "Use pnpm instead of npm.");
    memory.correct("b", "Use pnpm, not npm.");
    let learned = memory.send(json!({"op": "confirm", "id": "s1"}))["item"].clone();
    assert_eq!(learned["text"], "Use pnpm, not npm.");
    assert_eq!(learned["source"]["kind"], "learned");
    memory.correct("c", "Use npm instead of pnpm.");
    let list = memory.list();
    assert_eq!(list["items"][0]["for"].as_array().unwrap().len(), 2);
    assert_eq!(list["items"][0]["against"].as_array().unwrap().len(), 1);
    assert_eq!(list["suggestions"][0]["conflicts"][0]["id"], "n1");

    memory.send(json!({"op": "feedback", "id": "n1", "kind": "helpful"}));
    let edit = json!({"op": "save", "id": "n1", "text": "Use bun instead of npm."});
    let edited = memory.send(edit)["item"].clone();
    assert_eq!(edited["source"]["kind"], "user");
    assert_eq!(edited["helpful"], Value::Null);
    let list = memory.list();
    assert_eq!(list["items"][0]["for"], json!([]));
    // The user just corrected it, so the old quotes must not suggest it again.
    assert_eq!(texts(&list["suggestions"]), ["Use npm instead of pnpm."]);
}

#[test]
fn forgetting_or_rejecting_deletes_the_quotes() {
    let mut memory = Fixture::learning();
    memory.correct("a", "Use pnpm instead of npm.");
    memory.correct("b", "Use pnpm instead of npm.");
    memory.send(json!({"op": "confirm", "id": "s1"}));
    memory.send(json!({"op": "feedback", "id": "n1", "kind": "helpful"}));
    assert_eq!(
        memory.send(json!({"op": "forget", "id": "n1"})),
        json!({"forgotten": "n1"})
    );
    for table in ["memory_notes", "memory_quotes", "memory_ratings"] {
        assert_eq!(memory.count(table), 0, "{table}");
    }

    // Forgetting starts over. Rejecting is for good.
    memory.correct("c", "Use pnpm instead of npm.");
    memory.send(json!({"op": "forget", "id": "s3"}));
    memory.correct("d", "Use pnpm instead of npm.");
    memory.send(json!({"op": "reject", "id": "s4"}));
    let ignored = memory.correct("e", "Use pnpm instead of npm.");
    assert_eq!(ignored, json!({"recorded": 0, "skipped": ["rejected"]}));
    assert_eq!(memory.list()["suggestions"], json!([]));
}

#[test]
fn an_offer_stays_within_three_notes_and_300_tokens() {
    let mut memory = Fixture::new();
    memory.save("Parser first.");
    for word in ["alpha", "bravo", "cider"] {
        memory.save(&format!("Parser {}.", [word; 60].join(" ")));
    }
    let offer = memory.offer("Fix the parser");
    let ids = |rows: &Value| -> Vec<String> {
        let rows = rows.as_array().unwrap().iter();
        rows.map(|row| row["id"].as_str().unwrap().to_owned())
            .collect()
    };
    // The third long note goes over, so a shorter one takes its place.
    assert_eq!(ids(&offer["items"]), ["n4", "n3", "n1"]);
    assert_eq!(offer["skipped"][0]["id"], "n2");
    assert_eq!(offer["skipped"][0]["reason"], "tokens");
    assert_eq!(offer["tokens"], 265);

    memory.save("Parser last.");
    let offer = memory.offer("Fix the parser");
    assert_eq!(ids(&offer["items"]), ["n5", "n4", "n3"]);
    assert_eq!(ids(&offer["skipped"]), ["n2", "n1"]);
    assert_eq!(offer["skipped"][1]["reason"], "limit");

    memory.send(json!({"op": "settings", "recall": false}));
    let off = memory.offer("Fix the parser");
    assert_eq!((&off["recall"], &off["items"]), (&json!(false), &json!([])));
    assert_eq!(off["tokens"], 0);
    assert_eq!(memory.count("memory_notes"), 5);
}

#[test]
fn storage_stays_bounded() -> Result<()> {
    let mut memory = Fixture::learning();
    for i in 0..QUOTES {
        memory.conn.execute(
            "INSERT INTO memory_quotes (profile_id, workspace_id, session, stage, text, at_ms) VALUES ('local', ?1, 'a', 'chat', ?2, ?3)",
            params![HERE, format!("Never use tool{i}."), i],
        )?;
    }
    memory.correct("b", "Use pnpm instead of npm.");
    assert_eq!(memory.count("memory_quotes"), QUOTES);
    let oldest: String = memory.conn.query_row(
        "SELECT text FROM memory_quotes ORDER BY at_ms LIMIT 1",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(oldest, "Never use tool1.");

    for i in 0..NOTES {
        memory.conn.execute(
            "INSERT INTO memory_notes (profile_id, workspace_id, stage, text, always, enabled, learned, at_ms) VALUES ('local', ?1, 'any', ?2, 0, 1, 0, 1)",
            params![HERE, format!("Name {i}.")],
        )?;
    }
    assert_eq!(memory.save("Use tabs.")["refused"]["code"], "full");
    let everywhere = json!({"op": "save", "text": "Use tabs.", "scope": "everywhere"});
    assert_eq!(memory.send(everywhere)["item"]["scope"], "everywhere");
    Ok(())
}

#[test]
fn a_reset_clears_one_workspace_or_everything() -> Result<()> {
    let mut memory = Fixture::learning();
    let everywhere = json!({"op": "save", "text": "Keep answers short.", "scope": "everywhere"});
    memory.send(everywhere);
    memory.send(json!({"op": "feedback", "id": "n1", "kind": "helpful"}));
    memory.save("Use tabs.");
    memory.correct("a", "Use pnpm instead of npm.");
    memory.at(OTHER, json!({"op": "save", "text": "Use spaces."}))?;
    // The usage totals live in another module and must not outlast the notes they count.
    crate::impact::init(&memory.conn)?;
    for workspace in [HERE, OTHER] {
        let skip = json!({"outcome": "skip"});
        crate::impact::record(&memory.conn, &skip, workspace, memory.now)?;
    }

    let here = memory.send(json!({"op": "reset", "scope": "workspace"}));
    assert_eq!(here["removed"], json!({"notes": 1, "quotes": 1}));
    assert_eq!(here["learning"], true);
    assert_eq!(memory.count("recall_daily"), 1);
    let list = memory.list();
    assert_eq!(texts(&list["items"]), ["Keep answers short."]);
    assert_eq!(list["items"][0]["helpful"], Value::Null);
    let there = memory.at(OTHER, json!({"op": "list"}))?;
    assert_eq!(
        texts(&there["items"]),
        ["Keep answers short.", "Use spaces."]
    );

    let all = memory.send(json!({"op": "reset", "scope": "all"}));
    let expected = json!({"removed": {"notes": 2, "quotes": 0}, "recall": true, "learning": false});
    assert_eq!(all, expected);
    for table in ["notes", "quotes", "ratings", "rejections", "settings"] {
        assert_eq!(memory.count(&format!("memory_{table}")), 0, "{table}");
    }
    assert_eq!(memory.count("recall_daily"), 0);
    Ok(())
}

#[test]
fn instructions_are_read_by_fixed_rules() {
    for (sentence, prefer, avoid, context, lasting) in [
        ("No, use pnpm instead of npm.", "pnpm", "npm", "", true),
        ("Don’t use npm here, use pnpm.", "pnpm", "npm", "", true),
        ("Instead of npm, use pnpm.", "pnpm", "npm", "", true),
        ("Use pnpm for installs, not npm.", "pnpm", "npm", "", true),
        ("I prefer tabs to spaces", "tabs", "spaces", "", true),
        (
            "In Python files, always use spaces.",
            "spaces",
            "",
            "python fil",
            true,
        ),
        ("From now on use vitest for tests.", "vitest", "", "", true),
        ("Stop adding comments.", "", "add comment", "", true),
        (
            "Never write summaries at the end.",
            "",
            "summary",
            "end",
            true,
        ),
        (
            "Use the fetch API to load data.",
            "fetch api",
            "",
            "",
            false,
        ),
        ("Use npm for now.", "npm", "", "now", false),
        ("Keep answers short.", "short", "", "", false),
    ] {
        let claim = Claim::parse(sentence).unwrap_or_else(|| panic!("{sentence}"));
        let read = (
            claim.prefer.as_str(),
            claim.avoid.as_str(),
            claim.context.as_str(),
        );
        assert_eq!(read, (prefer, avoid, context), "{sentence}");
        assert_eq!(claim.lasting, lasting, "{sentence}");
    }
    for sentence in [
        "Why did you use npm instead of pnpm?",
        "I don't know what to use.",
        "Stop the server.",
        "The build is green.",
        "If npm fails, tell me.",
        "",
    ] {
        assert!(Claim::parse(sentence).is_none(), "{sentence}");
    }
    let sentence = "Okay, but please always use tabs.";
    let claim = Claim::parse(sentence).unwrap();
    assert_eq!(claim.words(sentence), "Always use tabs.");
}

#[test]
fn word_endings_fold_together() {
    for (words, stem) in [
        ("commit commits committed committing", "commit"),
        ("dependency dependencies", "dependency"),
        ("name names named naming", "nam"),
        ("response responses", "respons"),
        ("add adds added adding", "add"),
        ("branch branches", "branch"),
        ("class classes", "class"),
        ("status", "status"),
    ] {
        for word in words.split(' ') {
            assert_eq!(claims::stem(word), stem, "{word}");
        }
    }
    // A doubled letter outside ASCII is longer than one byte.
    assert_eq!(claims::stem("ééing"), "éé");
}
