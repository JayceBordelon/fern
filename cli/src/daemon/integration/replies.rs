//! Which message a reply belongs to, with real monitors and stub clients that a test drives.
use super::*;
use crate::daemon::relay::Connection;
use tokio::time::sleep;

/// Reads messages one at a time. A "quiet" message gets no result of its own. A "crossing" one is
/// only accepted after the result of what came before it.
pub(super) const CLAUDE: &str = r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
echo '{"type":"system","subtype":"init","session_id":"test-session"}'
while IFS= read -r record; do
  printf '%s\n' "$record" >> "$HELDOUT_AGENT.input"
  task=${record%%"Do your task yourself"*}
  case "$task" in *crossing*) echo '{"type":"result","result":"before"}' ;; esac
  printf '{"isReplay":true,%s\n' "${record#?}"
  case "$task" in *quiet*) continue ;; esac
  echo '{"type":"result","result":"turn"}'
done
"#;

/// Takes one batch and ends its turn when the test says so.
pub(super) const CODEX: &str = r#"#!/bin/sh
case "$1" in
  login) exit 0 ;;
  app-server)
    read -r init
    echo '{"id":1,"result":{}}'
    read -r initialized
    read -r query
    echo '{"id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":20}}}}'
    exit ;;
esac
/bin/cat >> "$HELDOUT_AGENT.input"
echo '{"type":"thread.started","thread_id":"thread"}'
while [ ! -f "$HELDOUT_AGENT.go" ]; do /bin/sleep 0.02; done
/bin/rm "$HELDOUT_AGENT.go"
echo '{"type":"item.completed","item":{"type":"agent_message","text":"turn"}}'
echo '{"type":"turn.completed"}'
"#;

const SONNET: &str = "claude-sonnet-5-5";
const ASTRA: &str = "gpt-6.3-astra";

struct Run {
    app: App,
    _lead: Arc<Connection>,
}

impl Run {
    async fn open() -> Self {
        let store = Store::open("replies.db".as_ref()).await.unwrap();
        let app = Daemon::new(store, HashMap::new(), None);
        app.initialize_workers().await.unwrap();
        let _lead = app
            .connect_lead("r", true, std::process::id() as i32)
            .unwrap();
        Self { app, _lead }
    }

    /// Stops the daemon like a restart does and opens the same ledger again.
    async fn restart(self) -> Self {
        self.app.shutdown_workers().await;
        self.app.store.close().await.unwrap();
        drop(self);
        Self::open().await
    }

    async fn lead(&self, name: &str, args: Value) -> Result<Value> {
        invoke(&self.app, Some("r"), None, name, &args).await
    }

    async fn worker(&self, id: &str, name: &str, args: Value) -> Result<Value> {
        invoke(&self.app, Some("r"), Some(id), name, &args).await
    }

    async fn start(&self, model: &str, prompt: &str) -> String {
        let task = json!({"title":prompt,"prompt":prompt,"kind":"explore","model":model});
        let row = queue_one(&self.app, "r", &task).await.unwrap();
        let id = row["worker"].as_str();
        let id = id.unwrap_or_else(|| panic!("{row}")).to_owned();
        self.until(&id, |w| !w["session"].is_null()).await;
        id
    }

    async fn status(&self, id: &str) -> Value {
        self.lead("worker_status", json!({"worker":id}))
            .await
            .unwrap()
    }

    async fn until(&self, id: &str, ready: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..1000 {
            let status = self.status(id).await;
            if ready(&status) {
                return status;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("{id} never got there: {}", self.status(id).await);
    }

    /// Lets a Codex turn end and waits until its agent is `state`.
    async fn end(&self, id: &str, state: &str) {
        fs::write(format!("{id}.go"), "").unwrap();
        for _ in 0..1000 {
            let workers = self.app.workers.list();
            let worker = workers.iter().find(|w| w["id"] == id).unwrap();
            if worker["pid"].is_null() && worker["status"] == state {
                return;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("{id} is not {state}: {:?}", self.app.workers.list());
    }

    async fn send(&self, id: &str, text: &str) -> Value {
        self.lead("worker_send", json!({"worker":id,"message":text}))
            .await
            .unwrap()
    }

    async fn answer(&self, id: &str, re: i64, text: &str) -> Result<Value> {
        self.lead("worker_send", json!({"worker":id,"message":text,"re":re}))
            .await
    }

    /// Asks as `id` and returns the number of the question.
    async fn ask(&self, id: &str, text: &str) -> i64 {
        self.worker(id, "tell_parent", json!({"kind":"question","text":text}))
            .await
            .unwrap();
        self.asked(text).await
    }

    async fn ask_peer(&self, id: &str, to: &str, text: &str) -> i64 {
        let args = json!({"to":to,"kind":"question","text":text});
        self.worker(id, "tell_worker", args).await.unwrap();
        self.asked(text).await
    }

    async fn asked(&self, text: &str) -> i64 {
        let rows = self.messages().await;
        let row = rows
            .iter()
            .rfind(|m| m["kind"] == "question" && m["text"] == text);
        row.unwrap()["seq"].as_i64().unwrap()
    }

    /// A viewer that has read all there is so far.
    async fn viewer(&self) -> Viewer {
        let last = self.messages().await.last().unwrap()["seq"].clone();
        let mut viewer = Viewer::open(&self.app, Some("r")).await;
        viewer.until(|r| r["msg"]["seq"] == last).await;
        viewer
    }

    async fn messages(&self) -> Vec<Value> {
        let store = &self.app.store;
        let (_, _, last) = store.replay_start(Some("r".into())).await.unwrap();
        let rows = store.replay_page(0, last, Some("r".into())).await.unwrap();
        rows.into_iter().filter(|r| r["from"].is_string()).collect()
    }

    /// The results of `id` once there are `count`.
    async fn done(&self, id: &str, count: usize) -> Vec<Value> {
        for _ in 0..1000 {
            let mut rows = self.messages().await;
            rows.retain(|m| m["from"] == id && m["kind"] == "done");
            if rows.len() >= count {
                return rows;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("no result from {id}: {:?}", self.messages().await);
    }
}

/// The questions a viewer was sent again.
fn changed(rows: &[Value]) -> Vec<&Value> {
    let messages = rows.iter().map(|r| &r["msg"]);
    messages.filter(|m| m["kind"] == "question").collect()
}

fn input(id: &str) -> String {
    fs::read_to_string(format!("{id}.input")).unwrap()
}

/// Waits until the client of `id` has read `text`.
async fn read(id: &str, text: &str) {
    for _ in 0..1000 {
        if input(id).contains(text) {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("{id} never read {text:?}: {}", input(id));
}

isolated_test!(a_note_leaves_a_question_open, async {
    let run = Run::open().await;
    let id = run.start(ASTRA, "task").await;
    let question = run.ask(&id, "Which file?").await;
    run.end(&id, "waiting").await;

    let note = run.send(&id, "By the way.").await;
    assert_eq!(note["delivery"], "resumed");
    assert_eq!(note["open_questions"], json!([question]), "{note}");
    let next = note["next"].as_str().unwrap();
    assert!(next.contains(&format!("re {question}")), "{next}");
    assert_eq!(run.status(&id).await["status"], "working");
    assert_eq!(run.status(&id).await["question"], question);
    run.end(&id, "waiting").await;
    let broadcast = run.send("*", "Everyone.").await;
    assert_eq!(broadcast["workers"][0]["open_questions"], json!([question]));
    run.end(&id, "waiting").await;
    assert_eq!(run.status(&id).await["questions"], json!([question]));
    assert_eq!(
        run.lead("task_list", json!({})).await.unwrap()["tasks"][0]["questions"],
        json!([question])
    );

    let answer = run.answer(&id, question, "main.rs").await.unwrap();
    assert!(answer.get("open_questions").is_none(), "{answer}");
    assert!(run.status(&id).await["question"].is_null());
    run.end(&id, "idle").await;
    let done = run.done(&id, 1).await;
    assert_eq!(
        done[0]["replies_to"],
        json!([note["seq"], broadcast["seq"], answer["seq"]])
    );
    assert_eq!(
        done[0]["task"], "t1",
        "the first result belongs to the prompt"
    );
    let text = input(&id);
    assert!(text.contains(&format!(
        "[note #{} from the Orchestrator]\nBy the way.",
        note["seq"]
    )));
    assert!(text.contains(&format!(
        "[answer #{} from the Orchestrator] In reply to #{question}.\nmain.rs",
        answer["seq"]
    )));
});

isolated_test!(two_questions_close_one_at_a_time_in_any_order, async {
    let run = Run::open().await;
    let id = run.start(ASTRA, "task").await;
    let first = run.ask(&id, "Which file?").await;
    let second = run.ask(&id, "Which test?").await;
    let status = run.status(&id).await;
    assert_eq!(status["question"], first);
    assert_eq!(status["questions"], json!([first, second]));
    run.end(&id, "waiting").await;
    run.answer(&id, second, "all").await.unwrap();
    assert_eq!(run.status(&id).await["questions"], json!([first]));
    run.end(&id, "waiting").await;
    run.answer(&id, first, "main.rs").await.unwrap();
    run.end(&id, "idle").await;
    assert_eq!(run.done(&id, 1).await.len(), 1);
});

isolated_test!(a_question_takes_one_answer, async {
    let run = Run::open().await;
    let id = run.start(SONNET, "quiet task").await;
    let question = run.ask(&id, "Which file?").await;
    let answer = |worker: &str, re: i64| {
        let args = json!({"worker":worker,"message":"quiet answer","re":re});
        run.lead("worker_send", args)
    };
    for (worker, re, why) in [
        ("*", question, "one worker"),
        (&id, question + 1, "from this worker in this run"),
        ("w2", question, "from this worker in this run"),
    ] {
        let refused = answer(worker, re).await.unwrap_err();
        assert!(refused.to_string().contains(why), "{refused}");
    }
    let (sent, refused) = match tokio::join!(answer(&id, question), answer(&id, question)) {
        (Ok(sent), Err(e)) | (Err(e), Ok(sent)) => (sent, e),
        both => panic!("{both:?}"),
    };
    let expected = format!(
        "Question #{question} was already answered by the Orchestrator in #{}",
        sent["seq"]
    );
    assert!(refused.to_string().contains(&expected), "{refused}");
});

isolated_test!(an_escalated_question_is_still_one_question, async {
    let run = Run::open().await;
    let asker = run.start(ASTRA, "task").await;
    let peer = run.start(SONNET, "quiet task").await;
    let asked = run.ask_peer(&asker, &peer, "quiet question").await;
    run.end(&asker, "waiting").await;
    run.app
        .escalate_questions(now_ms() + 121_000)
        .await
        .unwrap();
    let rows = run.messages().await;
    let copy = rows.iter().find(|m| m["escalated_from"] == asked).unwrap();
    let copy = copy["seq"].as_i64().unwrap();

    let note = run.send(&asker, "Hold on.").await;
    assert_eq!(note["open_questions"], json!([copy]));
    run.end(&asker, "waiting").await;
    let answer = run.answer(&asker, copy, "main.rs").await.unwrap();
    // The asker only knows its question by the first number.
    read(&asker, &format!("In reply to #{asked}.\nmain.rs")).await;
    let late = json!({"to":asker,"kind":"answer","re":asked,"text":"lib.rs"});
    let refused = run.worker(&peer, "tell_worker", late).await.unwrap_err();
    let expected = format!("already answered by the Orchestrator in #{}", answer["seq"]);
    assert!(refused.to_string().contains(&expected), "{refused}");
    run.end(&asker, "idle").await;
});

isolated_test!(one_claude_result_answers_every_message_it_read, async {
    let run = Run::open().await;
    let id = run.start(SONNET, "quiet task").await;
    let one = run.send(&id, "quiet one").await;
    let two = run.send(&id, "two").await;
    let done = run.done(&id, 1).await;
    assert_eq!(done[0]["replies_to"], json!([one["seq"], two["seq"]]));
    assert_eq!(done[0]["task"], "t1");
    assert_eq!(run.status(&id).await["replies_to"], done[0]["replies_to"]);

    let again = run.send(&id, "again").await;
    let done = run.done(&id, 2).await;
    assert_eq!(done[1]["replies_to"], json!([again["seq"]]));
    assert!(done[1].get("task").is_none());
    let text = input(&id);
    assert!(text.contains(&format!(
        "[note #{} from the Orchestrator]\\nquiet one",
        one["seq"]
    )));
});

isolated_test!(a_message_after_the_result_belongs_to_the_next_one, async {
    let run = Run::open().await;
    let id = run.start(SONNET, "quiet task").await;
    let read = run.send(&id, "quiet one").await;
    let late = run.send(&id, "crossing").await;
    let done = run.done(&id, 1).await;
    assert_eq!(done[0]["replies_to"], json!([late["seq"]]));
    let rows = run.messages().await;
    let before = rows.iter().find(|m| m["text"] == "before").unwrap();
    assert_eq!(before["kind"], "note");
    assert_eq!(before["replies_to"], json!([read["seq"]]));
    assert_eq!(before["task"], "t1");
    assert!(done[0].get("task").is_none());
});

isolated_test!(every_agent_answers_a_broadcast_for_itself, async {
    let run = Run::open().await;
    let claude = run.start(SONNET, "quiet task").await;
    let codex = run.start(ASTRA, "task").await;
    let sent = run.send("*", "all").await;
    fs::write(format!("{codex}.go"), "").unwrap();
    run.until(&codex, |w| w["delivered_seq"] == sent["seq"])
        .await;
    run.end(&codex, "idle").await;
    for id in [&claude, &codex] {
        assert_eq!(run.done(id, 1).await[0]["replies_to"], json!([sent["seq"]]));
    }
});

isolated_test!(an_undelivered_message_is_never_named, async {
    let run = Run::open().await;
    let id = run.start(ASTRA, "task").await;
    let lost = run.send(&id, "lost").await;
    run.lead("worker_stop", json!({"worker":id})).await.unwrap();
    let done = run.done(&id, 1).await;
    assert_eq!(done[0]["replies_to"], json!([]));
    assert!(
        done[0]["text"]
            .as_str()
            .unwrap()
            .contains(&format!("#{}", lost["seq"]))
    );
});

isolated_test!(the_end_of_the_asker_closes_its_questions, async {
    let run = Run::open().await;
    let peer = run.start(SONNET, "quiet peer").await;
    for how in ["task_done", "stop", "stop while waiting"] {
        let id = run.start(ASTRA, how).await;
        let asked = run.ask(&id, how).await;
        let other = run.ask_peer(&id, &peer, &format!("quiet {how}")).await;
        match how {
            "task_done" => {
                let args = json!({"agent":id,"seq":asked});
                run.lead("refer_to_user", args).await.unwrap();
                let mut viewer = run.viewer().await;
                // The second call has nothing left to close.
                for _ in 0..2 {
                    let args = json!({"summary":"finished"});
                    run.worker(&id, "task_done", args).await.unwrap();
                }
                assert!(run.status(&id).await["question"].is_null());
                run.end(&id, "idle").await;
                let rows = viewer.until(|r| r["msg"]["kind"] == "done").await;
                let closed: Vec<_> = changed(&rows)
                    .iter()
                    .map(|m| (m["seq"].clone(), m["closed"] == true, m.get("referred")))
                    .collect();
                assert_eq!(
                    closed,
                    [(json!(asked), true, None), (json!(other), true, None)]
                );
            }
            "stop" => {
                run.lead("worker_stop", json!({"worker":id})).await.unwrap();
            }
            _ => {
                run.end(&id, "waiting").await;
                run.lead("worker_stop", json!({"worker":id})).await.unwrap();
            }
        }
        assert_eq!(run.done(&id, 1).await.len(), 1, "{how}");
        let refused = run.answer(&id, asked, "late").await.unwrap_err();
        assert!(refused.to_string().contains("closed"), "{how}: {refused}");
        let late = json!({"to":id,"kind":"answer","re":other,"text":"late"});
        let refused = run.worker(&peer, "tell_worker", late).await.unwrap_err();
        assert!(refused.to_string().contains("closed"), "{how}: {refused}");
    }
    let due = run.app.store.due_questions(now_ms() + 121_000).await;
    assert!(due.unwrap().is_empty(), "a closed question never escalates");
});

isolated_test!(quiet_mail_waits_with_a_waiting_agent, async {
    let run = Run::open().await;
    let id = run.start(ASTRA, "task").await;
    let question = run.ask(&id, "Which file?").await;
    run.end(&id, "waiting").await;
    let args = json!({"worker":id,"message":"later","wake":false});
    let held = run.lead("worker_send", args).await.unwrap();
    assert_eq!(
        (&held["delivery"], &held["status"]),
        (&json!("queued"), &json!("waiting"))
    );
    let args = json!({"worker":id,"message":"x","wake":false,"re":question});
    assert!(run.lead("worker_send", args).await.is_err());
    let status = run.status(&id).await;
    assert_eq!(status["status"], "waiting");
    assert_eq!(status["question"], question);
    assert_eq!(status["pending"], json!([held["seq"]]));
    let answer = run.answer(&id, question, "main.rs").await.unwrap();
    run.end(&id, "idle").await;
    let done = run.done(&id, 1).await;
    assert_eq!(done[0]["replies_to"], json!([held["seq"], answer["seq"]]));
});

isolated_test!(stopping_a_waiting_agent_returns_its_quiet_mail, async {
    let run = Run::open().await;
    let id = run.start(ASTRA, "task").await;
    run.ask(&id, "Which file?").await;
    run.end(&id, "waiting").await;
    let args = json!({"worker":id,"message":"never read","wake":false});
    run.lead("worker_send", args).await.unwrap();
    run.lead("worker_stop", json!({"worker":id})).await.unwrap();
    let done = run.done(&id, 1).await;
    assert!(done[0]["text"].as_str().unwrap().contains("never read"));
    assert_eq!(done[0]["replies_to"], json!([]));
});

isolated_test!(
    a_restart_returns_what_an_agent_never_read_and_answers_the_rest,
    async {
        let run = Run::open().await;
        let quiet = |id: &str| json!({"worker":id,"message":"quiet mail","wake":false});

        // It works, with one message read and one still in its inbox.
        let working = run.start(ASTRA, "working").await;
        run.send(&working, "read").await;
        fs::write(format!("{working}.go"), "").unwrap();
        let read = run.until(&working, |w| !w["delivered_seq"].is_null()).await;
        run.send(&working, "never read").await;

        // Its answer came while its turn was still running.
        let answered = run.start(ASTRA, "answered").await;
        let question = run.ask(&answered, "Which file?").await;
        run.answer(&answered, question, "main.rs").await.unwrap();

        // It waits for an answer, without a process.
        let asking = run.start(ASTRA, "asking").await;
        run.ask(&asking, "Which test?").await;
        run.end(&asking, "waiting").await;
        run.lead("worker_send", quiet(&asking)).await.unwrap();

        // It had finished except for the end of its turn.
        let reported = run.start(ASTRA, "reported").await;
        let summary = json!({"summary":"All tests pass."});
        run.worker(&reported, "task_done", summary).await.unwrap();

        // It waits for its child, and the child works.
        let parent = run.start(ASTRA, "parent").await;
        let child =
            json!({"tasks":[{"title":"c","prompt":"child","kind":"explore","model":ASTRA}]});
        run.worker(&parent, "task_queue", child).await.unwrap();
        run.until("w6", |w| !w["session"].is_null()).await;
        run.end(&parent, "waiting").await;
        run.lead("worker_send", quiet(&parent)).await.unwrap();

        let run = run.restart().await.restart().await;
        let number = regex::Regex::new(r"#\d+").unwrap();
        let read = json!([read["delivered_seq"]]);
        for (id, to, answers, returned) in [
            (
                &working,
                "lead",
                &read,
                "[note #N from the Orchestrator]\nnever read",
            ),
            (
                &answered,
                "lead",
                &json!([]),
                "[answer #N from the Orchestrator]",
            ),
            (
                &asking,
                "lead",
                &json!([]),
                "[note #N from the Orchestrator]\nquiet mail",
            ),
            (&reported, "lead", &json!([]), ""),
            (
                &parent,
                "lead",
                &json!([]),
                "[note #N from the Orchestrator]\nquiet mail",
            ),
            (&"w6".to_owned(), parent.as_str(), &json!([]), ""),
        ] {
            let done = run.done(id, 1).await;
            assert_eq!(done.len(), 1, "{done:?}");
            let done = &done[0];
            assert_eq!(
                (&done["to"], &done["status"]),
                (&json!(to), &json!("stopped"))
            );
            assert_eq!(&done["replies_to"], answers, "{done}");
            let text = number
                .replace_all(done["text"].as_str().unwrap(), "#N")
                .into_owned();
            assert!(text.starts_with("Interrupted by a restart."), "{text}");
            match returned {
                "" => assert!(!text.contains("Undelivered"), "{text}"),
                part => assert!(text.contains(&format!("Undelivered {part}")), "{text}"),
            }
            assert_eq!(text.contains("All tests pass."), id == &reported, "{text}");
            let status = run.status(id).await;
            assert_eq!(
                (&status["status"], &status["pid"]),
                (&json!("idle"), &Value::Null)
            );
            assert_eq!(status["questions"], json!([]), "{status}");
            assert_eq!(status["unanswered"], json!([]), "{status}");
        }
        let list = run.lead("task_list", json!({})).await.unwrap();
        assert_eq!(list["tasks"].as_array().unwrap().len(), 6);
    }
);

isolated_test!(a_turn_that_only_asked_is_not_the_result, async {
    let run = Run::open().await;
    let codex = run.start(ASTRA, "task").await;
    let claude = run.start(SONNET, "quiet task").await;
    for id in [&codex, &claude] {
        let question = run.ask(id, &format!("{id} asks")).await;
        // Codex reads it in its next turn. Claude ends its turn just before it reads it.
        let answer = run.answer(id, question, "crossing").await.unwrap();
        if *id == codex {
            fs::write(format!("{id}.go"), "").unwrap();
            run.until(id, |w| w["delivered_seq"] == answer["seq"]).await;
            run.end(id, "idle").await;
        }
        let done = run.done(id, 1).await;
        assert_eq!(done[0]["replies_to"], json!([answer["seq"]]), "{id}");
        assert!(done[0]["task"].is_string(), "{id}");
        let rows = run.messages().await;
        let asked = rows
            .iter()
            .find(|m| m["from"] == *id && m["kind"] == "note");
        assert!(asked.unwrap().get("replies_to").is_none(), "{id}");
    }
});

isolated_test!(
    a_turn_that_asked_is_no_result_when_a_note_comes_first,
    async {
        let run = Run::open().await;
        let id = run.start(ASTRA, "task").await;
        let question = run.ask(&id, "Which file?").await;
        let note = run.send(&id, "By the way.").await;
        fs::write(format!("{id}.go"), "").unwrap();
        run.until(&id, |w| w["delivered_seq"] == note["seq"]).await;
        let rows = run.messages().await;
        let asked = rows.iter().find(|m| m["text"] == "turn").unwrap();
        assert!(asked.get("task").is_none(), "{asked}");
        run.end(&id, "waiting").await;
        let answer = run.answer(&id, question, "main.rs").await.unwrap();
        run.end(&id, "idle").await;
        let done = run.done(&id, 1).await;
        assert_eq!(done[0]["replies_to"], json!([note["seq"], answer["seq"]]));
        assert_eq!(done[0]["task"], "t1");
    }
);

isolated_test!(viewers_see_a_question_stay_open_through_a_note, async {
    let run = Run::open().await;
    let id = run.start(ASTRA, "task").await;
    let first = run.ask(&id, "Which file?").await;
    let second = run.ask(&id, "Which test?").await;
    for seq in [first, second] {
        let args = json!({"agent":id,"seq":seq});
        run.lead("refer_to_user", args).await.unwrap();
    }
    run.end(&id, "waiting").await;
    run.send(&id, "By the way.").await;
    run.end(&id, "waiting").await;
    let rows = run.messages().await;
    let referred = rows.iter().filter(|m| m["referred"] == true).count();
    assert_eq!(referred, 2, "a note answers nothing");
    // The new turn dropped the earlier state, so a viewer that connects now needs this one.
    let mut viewer = Viewer::open(&run.app, Some("r")).await;
    let rows = viewer.until(|r| r.get("worker_state").is_some()).await;
    let state = &rows.last().unwrap()["worker_state"];
    assert_eq!(state["state"], "waiting");
    assert_eq!(
        state["reason"],
        format!("Waiting for answers to #{first}, #{second}")
    );
});

isolated_test!(
    viewers_see_a_rejected_answer_and_its_question_again,
    async {
        let run = Run::open().await;
        let peer = run.start(SONNET, "quiet peer").await;
        let ledger = rusqlite::Connection::open("replies.db").unwrap();
        for case in ["plain", "referred", "escalated"] {
            let id = run.start(ASTRA, case).await;
            let text = format!("quiet {case}");
            let mut questions = Vec::new();
            if case == "escalated" {
                questions.push(run.ask_peer(&id, &peer, &text).await);
                let later = now_ms() + 121_000;
                run.app.escalate_questions(later).await.unwrap();
                let rows = run.messages().await;
                questions.push(rows.last().unwrap()["seq"].as_i64().unwrap());
            } else {
                questions.push(run.ask(&id, &text).await);
            }
            let number = *questions.last().unwrap();
            if case != "plain" {
                let args = json!({"agent":id,"seq":number});
                run.lead("refer_to_user", args).await.unwrap();
            } else {
                questions.clear();
            }
            run.end(&id, "waiting").await;
            let mut viewer = run.viewer().await;
            // The answer is stored, and then its agent cannot start.
            let refuse =
                "CREATE TRIGGER refuse BEFORE INSERT ON events WHEN new.kind = 'agent_start'
            BEGIN SELECT RAISE(ABORT, 'refused'); END";
            ledger.execute_batch(refuse).unwrap();
            run.answer(&id, number, "lost").await.unwrap_err();
            ledger.execute_batch("DROP TRIGGER refuse").unwrap();
            let last = questions.last().copied();
            let rows = viewer
                .until(|r| match last {
                    Some(seq) => r["msg"]["seq"] == seq && r["msg"]["referred"] == true,
                    None => r["msg"]["rejected"].is_array(),
                })
                .await;
            let rows: Vec<_> = rows.iter().filter(|r| r["msg"].is_object()).collect();
            // The answer clears the question. Taking it back restores both, the answer first.
            let (sent, corrected) = rows.split_at(1 + questions.len());
            let answer = &sent[0]["msg"];
            assert!(answer.get("rejected").is_none(), "{answer}");
            assert!(sent[1..].iter().all(|r| r["msg"].get("referred").is_none()));
            assert_eq!(corrected[0]["msg"]["seq"], answer["seq"], "{case}");
            assert_eq!(corrected[0]["msg"]["rejected"], json!([id]), "{case}");
            let again: Vec<_> = corrected[1..].iter().map(|r| &r["msg"]["seq"]).collect();
            assert_eq!(json!(again), json!(questions), "{case}");
            // A viewer that connects later reads the same rows.
            let stored = run.messages().await;
            for row in corrected {
                assert_eq!(row.as_object().unwrap().len(), 1, "{row}");
                assert!(stored.contains(&row["msg"]), "{case}: {row}");
            }
            assert_eq!(
                run.status(&id).await["questions"].as_array().unwrap().len(),
                1
            );
            run.answer(&id, number, "main.rs").await.unwrap();
            run.end(&id, "idle").await;
        }
    }
);

/// Refuses to store what `from` says in messages of `kind`, whatever the reason would be.
fn refuse(kind: &str, from: &str) -> rusqlite::Connection {
    let ledger = rusqlite::Connection::open("replies.db").unwrap();
    let trigger = format!(
        "CREATE TRIGGER refuse BEFORE INSERT ON events WHEN new.kind = '{kind}'
         AND json_extract(new.message,'$.from') = '{from}' BEGIN SELECT RAISE(ABORT, 'refused'); END"
    );
    ledger.execute_batch(&trigger).unwrap();
    ledger
}

isolated_test!(a_turn_that_could_not_be_stored_is_in_the_result, async {
    let run = Run::open().await;
    for (model, said) in [(SONNET, "before"), (ASTRA, "turn")] {
        let id = run.start(model, "quiet task").await;
        let ledger = refuse("note", &id);
        // The first turn ends with this one unread, so it is a note and not the result.
        run.send(&id, "crossing").await;
        fs::write(format!("{id}.go"), "").unwrap();
        let done = run.done(&id, 1).await.remove(0);
        ledger.execute_batch("DROP TRIGGER refuse").unwrap();
        let text = done["text"].as_str().unwrap();
        assert!(text.contains(said), "{model}: {text}");
        assert!(done["task"].is_string(), "{model}: {done}");
    }
});

isolated_test!(a_childs_note_leaves_the_links_to_its_result, async {
    let run = Run::open().await;
    for (n, model) in [ASTRA, SONNET].into_iter().enumerate() {
        let parent = run.start(SONNET, "quiet parent").await;
        let task = json!({"title":"c","prompt":"quiet child","kind":"explore","model":model});
        let queued = run.worker(&parent, "task_queue", json!({"tasks":[task]}));
        queued.await.unwrap();
        let child = format!("w{}", n * 2 + 2);
        run.until(&child, |w| !w["session"].is_null()).await;
        let sent = run.send(&child, "crossing").await;
        if model == ASTRA {
            fs::write(format!("{child}.go"), "").unwrap();
            run.until(&child, |w| w["delivered_seq"] == sent["seq"])
                .await;
            fs::write(format!("{child}.go"), "").unwrap();
        }
        let done = run.done(&child, 1).await.remove(0);
        assert_eq!(done["to"], parent);
        assert_eq!(done["task"], format!("t{}", n * 2 + 2));
        assert_eq!(done["replies_to"], json!([sent["seq"]]), "{model}");
        let rows = run.messages().await;
        let note = rows
            .iter()
            .find(|m| m["from"] == child && m["kind"] == "note")
            .unwrap();
        assert!(note.get("task").is_none() && note.get("replies_to").is_none());
    }
});

isolated_test!(
    the_orchestrator_hears_a_child_whose_parent_has_ended,
    async {
        let run = Run::open().await;
        let family = async |run: &Run, child: &str| {
            let parent = run.start(SONNET, "quiet parent").await;
            let task = json!({"title":"c","prompt":"child","kind":"explore","model":ASTRA});
            let queued = run.worker(&parent, "task_queue", json!({"tasks":[task]}));
            queued.await.unwrap();
            run.until(child, |w| !w["session"].is_null()).await;
            parent
        };
        let parent = family(&run, "w2").await;
        run.send(&parent, "go on").await;
        fs::write("w2.go", "").unwrap();
        run.done(&parent, 1).await;
        let sent = run.send("w2", "Which branch?").await;
        fs::write("w2.go", "").unwrap();
        let done = run.done("w2", 2).await;
        assert_eq!(done[0]["to"], json!(parent));
        assert_eq!(done[1]["to"], "lead", "{done:?}");
        assert_eq!(done[1]["replies_to"], json!([sent["seq"]]));

        // A restart ends the parent as well, and the child never read its message.
        family(&run, "w4").await;
        run.send("w4", "Which file?").await;
        let run = run.restart().await;
        let done = run.done("w4", 1).await.remove(0);
        assert_eq!(done["to"], "lead", "{done}");
        assert!(
            done["text"].as_str().unwrap().contains("Which file?"),
            "{done}"
        );
    }
);

isolated_test!(
    an_agent_that_waits_for_children_still_answers_a_message,
    async {
        let run = Run::open().await;
        let parent = run.start(SONNET, "quiet parent").await;
        let task = json!({"title":"c","prompt":"child","kind":"explore","model":ASTRA});
        let queued = run.worker(&parent, "task_queue", json!({"tasks":[task]}));
        queued.await.unwrap();
        let sent = run.send(&parent, "Which branch?").await;
        run.until(&parent, |w| w["status"] == "waiting").await;
        let rows = run.messages().await;
        let note = rows.iter().find(|m| m["from"] == parent).expect("no reply");
        assert_eq!(
            (&note["kind"], &note["text"]),
            (&json!("note"), &json!("turn"))
        );
        assert_eq!(note["replies_to"], json!([sent["seq"]]));
        assert!(note.get("task").is_none(), "the task goes on");
        fs::write("w2.go", "").unwrap();
        let done = run.done(&parent, 1).await.remove(0);
        assert_eq!(
            (&done["task"], &done["replies_to"]),
            (&json!("t1"), &json!([]))
        );
    }
);

isolated_test!(what_an_agent_read_is_saved_when_it_is_cut_off, async {
    // Every process names a session of its own, so its receipt waits for the changes lock.
    let codex = fs::read_to_string("codex").unwrap();
    fs::write("codex", codex.replace("\"thread\"}'", "\"'$$'\"}'")).unwrap();
    for how in ["stop", "restart"] {
        let mut run = Run::open().await;
        let id = run.start(ASTRA, how).await;
        run.end(&id, "idle").await;
        let args = json!({"worker":id,"message":format!("read before the {how}")});
        let sent = run.app.send_worker("r", &args).await.unwrap();
        // Before the client that this started has said anything.
        let guard = run.app.workers.changes.lock().await;
        run.until(&id, |w| w["delivered_seq"] == sent["seq"]).await;
        // Its monitor gives up on the receipt and ends the client before the lock is free.
        let client = pid(&run.app, &id).unwrap();
        if how == "stop" {
            run.app.workers.cancel_test("r", &id);
            reaped(client).await;
            drop(guard);
        } else {
            run.app.stop.cancel();
            reaped(client).await;
            drop(guard);
            run = run.restart().await;
        }
        let done = run.done(&id, 2).await.remove(1);
        assert_eq!(done["replies_to"], json!([sent["seq"]]), "{how}");
        let read = input(&id).matches("read before the").count();
        assert_eq!(read, 1, "{how}: the same message twice");
        run.app.shutdown_workers().await;
        run.app.store.close().await.unwrap();
    }
});

/// Lets the stub report a retry on its error output before it answers, then runs `last`.
fn reconnects(last: &str) {
    let go = "/bin/rm \"$HELDOUT_AGENT.go\"\n";
    assert!(CODEX.contains(go));
    let codex = CODEX.replace(go, &format!("{go}echo Reconnecting... >&2\n"));
    fs::write("codex", format!("{codex}{last}\n")).unwrap();
}

isolated_test!(
    an_answer_counts_although_its_error_output_waited_for_heldout,
    async {
        reconnects("");
        let run = Run::open().await;
        run.start(ASTRA, "work").await;
        let other = rusqlite::Connection::open("replies.db").unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        // Another agent's message holds the log until the ledger is free.
        let app = run.app.clone();
        let note = tokio::spawn(async move {
            let args = json!({"kind":"note","text":"busy"});
            invoke(&app, Some("r"), Some("w1"), "tell_parent", &args).await
        });
        while run.app.log.try_lock().is_ok() {
            sleep(Duration::from_millis(10)).await;
        }
        let client = pid(&run.app, "w1").unwrap();
        fs::write("w1.go", "").unwrap();
        reaped(client).await;
        // Longer than Heldout waits for the output of a client that has ended.
        for _ in 0..45 {
            tick().await;
        }
        other.execute_batch("ROLLBACK").unwrap();
        note.await.unwrap().unwrap();
        let task = loop {
            let mut tasks = run.app.store.tasks(Some("r".into())).await.unwrap();
            if tasks[0].state.as_str() != "in_progress" {
                break tasks.remove(0);
            }
            sleep(Duration::from_millis(10)).await;
        };
        let ended = (task.state.as_str(), task.result.as_deref());
        assert_eq!(ended, ("done", Some("turn")));
    }
);

isolated_test!(
    agents_can_be_read_and_stopped_while_nothing_can_be_saved,
    async {
        let run = Run::open().await;
        for (id, prompt) in [
            ("w1", "one"),
            ("w2", "two"),
            ("w3", "three"),
            ("w4", "four"),
        ] {
            assert_eq!(run.start(ASTRA, prompt).await, id);
        }
        let asked = run.ask("w3", "Which one?").await;
        run.send("w4", "also this").await;
        run.app.store.refuse_at_once().await;
        let other = rusqlite::Connection::open("replies.db").unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let client = pid(&run.app, "w2").unwrap();
        run.end("w1", "idle").await;
        run.end("w3", "waiting").await;
        run.end("w4", "waiting").await;

        let lead = async |name: &str, args: Value| {
            let answer = tokio::time::timeout(Duration::from_secs(5), run.lead(name, args));
            answer.await.expect("an answer while nothing can be saved")
        };
        let tasks = lead("task_list", json!({})).await.unwrap();
        assert_eq!(tasks["tasks"][0]["state"], "in_progress", "{tasks}");
        // Nothing starts again before the ledger knows how the turn ended.
        let error = lead("worker_send", json!({"worker":"w1","message":"go on"})).await;
        let error = error.unwrap_err().to_string();
        assert!(error.contains("could not be saved yet"), "{error}");
        let stopped = lead("worker_stop", json!({"worker":"w2"})).await.unwrap();
        let note = stopped["note"].as_str().unwrap();
        assert!(note.contains("database cannot be written"), "{note}");
        reaped(client).await;
        assert_eq!(run.status("w2").await["status"], "stopped");
        // This one has no client, so there is nothing to stop but what is saved.
        let error = lead("worker_stop", json!({"worker":"w3"})).await;
        let error = error.unwrap_err().to_string();
        assert!(error.contains("locked"), "{error}");

        other.execute_batch("ROLLBACK").unwrap();
        let ends = [("w1", "idle", "turn"), ("w2", "stopped", "")];
        for (id, status, text) in ends {
            let done = run.done(id, 1).await.remove(0);
            assert_eq!((&done["status"], reply_in(&done)), (&json!(status), text));
        }
        super::queue::soon("the next turn of w4", || pid(&run.app, "w4").is_some()).await;
        run.end("w4", "idle").await;
        let read = fs::read_to_string("w4.input").unwrap();
        assert!(read.contains("also this"), "{read}");
        // Each end is saved on its own. Until that of w3 is, the daemon asks to write again.
        while let Err(error) = run.answer("w3", asked, "This one").await {
            let error = error.to_string();
            assert!(error.contains("could not be saved yet"), "{error}");
            sleep(Duration::from_millis(10)).await;
        }
        run.end("w3", "idle").await;
        for id in ["w1", "w2", "w3", "w4"] {
            assert_eq!(run.done(id, 1).await.len(), 1, "{id}");
        }
    }
);

isolated_test!(a_silent_agent_is_reported_once_per_silence, async {
    let wait = "do /bin/sleep 0.02; done";
    let says = r#"do
  if [ -f say ]; then
    /bin/rm say
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"still here"}}'
  fi
  /bin/sleep 0.02
done"#;
    assert!(CODEX.contains(wait));
    fs::write("codex", CODEX.replace(wait, says)).unwrap();
    let run = Run::open().await;
    run.start(ASTRA, "work").await;
    let reports = async || {
        let rows = run.messages().await;
        let about = |m: &&Value| m["text"].as_str().unwrap().contains("w1 has shown nothing");
        rows.iter().filter(about).count()
    };
    let reported = async |count: usize| {
        for _ in 0..500 {
            if reports().await == count {
                return;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("{} reports instead of {count}", reports().await);
    };
    // One command can take ten minutes, and that is no reason to worry.
    super::queue::pass(14 * 60).await;
    tick().await;
    assert_eq!(reports().await, 0);
    super::queue::pass(61).await;
    reported(1).await;
    super::queue::pass(3600).await;
    tick().await;
    assert_eq!(reports().await, 1);
    // It goes on, and then falls silent again.
    fs::write("say", "").unwrap();
    run.until("w1", |w| w["reply"] == "still here").await;
    super::queue::pass(15 * 60 + 1).await;
    reported(2).await;
    assert_eq!(run.status("w1").await["status"], "working");
    run.end("w1", "idle").await;
    assert_eq!(reports().await, 2);
});

isolated_test!(
    a_detached_process_holds_an_ended_agent_for_two_seconds,
    async {
        // The process has a group of its own and keeps both pipes. Parent and child both set the group,
        // so it is set before the client ends.
        reconnects(
            r#"/usr/bin/perl -e 'my $new = fork // die; setpgrp $new, $new; exec "/bin/sleep", "8" if !$new'"#,
        );
        let run = Run::open().await;
        run.start(ASTRA, "work").await;
        let client = pid(&run.app, "w1").unwrap();
        fs::write("w1.go", "").unwrap();
        reaped(client).await;
        let mut tenths = 0;
        while pid(&run.app, "w1").is_some() {
            tick().await;
            tenths += 1;
        }
        assert!((19..=22).contains(&tenths), "{tenths}");
        run.end("w1", "failed").await;
        let error = run.status("w1").await["error"].to_string();
        assert!(error.contains("output pipes remained open"), "{error}");
    }
);
