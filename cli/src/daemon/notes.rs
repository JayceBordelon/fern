//! The notes that every model shares, for the clients of a run. Agents can search them. Only the
//! Orchestrator saves one, so a page that an agent reads cannot write into them.
use super::*;
use crate::memory;
use anyhow::bail;

const SCOPES: [(&str, &str); 2] = [("project", "workspace"), ("everywhere", "everywhere")];

/// A note as a model reads it.
fn row(item: &Value) -> Value {
    let source = &item["source"];
    let author = source["author"].as_str().unwrap_or("the user");
    let scope = SCOPES.iter().find(|(_, scope)| item["scope"] == *scope);
    json!({"id":item["id"],"text":item["text"],"scope":scope.map(|(name, _)| name),"author":author})
}

fn quoted(item: &Value) -> String {
    format!("“{}”", item["text"].as_str().unwrap_or_default())
}

impl Daemon {
    pub(crate) async fn note_call(&self, run: &str, name: &str, args: &Value) -> Result<Value> {
        let text = |key: &str| {
            let text = args[key].as_str().filter(|text| !text.trim().is_empty());
            text.with_context(|| format!("Supply {key} as text."))
        };
        match name {
            "note_search" => {
                signals::only(args, &["query"])?;
                let request = json!({"op":"search","query":text("query")?,"stage":"chat"});
                let found = self.notes(run, request).await?;
                ensure!(found["recall"] == true, "The user turned notes off.");
                let rows = found["items"].as_array().into_iter().flatten();
                Ok(json!({"notes":rows.map(row).collect::<Vec<_>>()}))
            }
            "note_save" => {
                signals::only(args, &["text", "scope"])?;
                let scope = args["scope"].as_str().unwrap_or("project");
                let scope = SCOPES.iter().find(|(name, _)| *name == scope);
                let (_, scope) = scope.context("scope is project or everywhere.")?;
                let request = json!({"op":"add","text":text("text")?,"scope":scope,
                    "author":self.author(run)});
                let reply = self.notes(run, request).await?;
                if let Some(rivals) = reply["conflicts"].as_array() {
                    let rivals: Vec<_> = rivals.iter().map(quoted).collect();
                    let rivals = match rivals.is_empty() {
                        true => String::new(),
                        false => format!(": {}", rivals.join(", ")),
                    };
                    bail!(
                        "Nothing was saved, because it goes against a note that is there{rivals}. Tell the user, who can change it in Personalization."
                    );
                }
                if reply["known"] == true {
                    let item = reply.get("item").map(row);
                    return Ok(json!({"already_there":item.unwrap_or(true.into())}));
                }
                let note = row(&reply["item"]);
                let line = format!(
                    "The Orchestrator saved a note: {}. Edit, pause or delete it in Settings, Personalization.",
                    quoted(&note)
                );
                Ok(self.tell_user(run, json!({"saved":note}), line).await)
            }
            "note_delete" => {
                signals::only(args, &["id"])?;
                let request = json!({"op":"remove","id":text("id")?});
                let note = row(&self.notes(run, request).await?["item"]);
                let line = format!("The Orchestrator deleted its note {}.", quoted(&note));
                Ok(self
                    .tell_user(run, json!({"deleted":note["id"]}), line)
                    .await)
            }
            _ => bail!("Unknown tool {name}."),
        }
    }

    /// The user learns of every change: in the chat of the app, or from the model in a terminal.
    async fn tell_user(&self, run: &str, mut reply: Value, line: String) -> Value {
        if !self.session.note(run, line).await {
            reply["next"] = "Tell the user in one line what you did with this note.".into();
        }
        reply
    }

    /// Notes that count in every message, for an Orchestrator in a terminal, whose messages Heldout never sees.
    pub(super) async fn standing_notes(&self, run: &str) -> String {
        let request = json!({"op":"open","query":"","stage":"chat"});
        let found = self.notes(run, request).await.unwrap_or_default();
        given(&found["items"], "")
            .map(|(text, _)| format!("\n\n{text}"))
            .unwrap_or_default()
    }

    /// Asks for the notes of the project where a run started.
    pub(crate) async fn notes(&self, run: &str, mut request: Value) -> Result<Value> {
        let trees = self.worktrees(run);
        let folder = trees["lead"]["path"]
            .as_str()
            .context("Heldout does not know the project of this run.")?;
        request["workspace_id"] = crate::local::workspace_id(folder.as_ref())?.into();
        request["folder"] = folder.into();
        request["profile_id"] = "local".into();
        let reply = self.store.memory(request).await?;
        if let Some(reason) = reply["refused"]["message"].as_str() {
            bail!("{reason}");
        }
        Ok(reply)
    }

    /// The client and model that lead a run.
    fn author(&self, run: &str) -> String {
        let (client, model) = self.session.leader(run).unwrap_or_else(|| {
            let runs = self.live.lock().unwrap();
            let row = runs.iter().find(|row| row["run_id"] == run);
            let field = |key: &str| row.and_then(|row| row[key].as_str()).unwrap_or_default();
            (field("harness").to_owned(), field("model").to_owned())
        });
        let name = [crate::commands::driver_name(&client), model];
        let name: Vec<_> = name.into_iter().filter(|part| !part.is_empty()).collect();
        match name.is_empty() {
            true => "Orchestrator".into(),
            false => name.join(", "),
        }
    }
}

/// Notes for the Orchestrator, without those that the message has already, and the texts of them.
pub(crate) fn given(items: &Value, message: &str) -> Option<(String, Vec<String>)> {
    let items = items.as_array().into_iter().flatten();
    let items = items.filter(|item| {
        let text = item["text"].as_str();
        text.is_some_and(|text| !message.contains(text))
    });
    let (mut lines, mut texts) = (Vec::new(), Vec::new());
    for item in items {
        let author = item["source"]["author"].as_str();
        lines.push(memory::line(item["text"].as_str()?, author));
        texts.push(quoted(item));
    }
    if lines.is_empty() {
        return None;
    }
    Some((memory::block(&lines.join("\n")), texts))
}
