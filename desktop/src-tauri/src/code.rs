//! Only registered checkouts reach Git. The webview supplies a run, an author
//! and a changed path, never a working directory or a revision.
use crate::chat::CLOSED;
mod git;
mod preview;
#[cfg(test)]
mod tests;
pub mod viewer;

use futures_util::{StreamExt, TryStreamExt, stream};
use git::Checkout;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::State;
use tokio::{sync::Mutex, time::timeout};

type Result<T> = std::result::Result<T, &'static str>;
const MAX_FILES: usize = 4000;
const TIMEOUT: &str = "Git took too long.";

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Diff,
    File,
    Base,
}

#[derive(Clone, Default)]
pub struct Code {
    /// The run of the session in the window. The daemon knows its checkouts.
    session: Arc<Mutex<Option<String>>>,
}

impl Code {
    pub async fn show(&self, run: &str) {
        *self.session.lock().await = Some(run.into());
    }

    /// What the daemon says about the checkouts of a run.
    async fn places(&self, run: &str) -> Result<Value> {
        if self.session.lock().await.as_deref() != Some(run) {
            return Err(CLOSED);
        }
        registered(run).await
    }

    async fn tree(&self, run: &str, author: &str) -> Result<Checkout> {
        let places = self.places(run).await?;
        Checkout::open(author, places.get(author).ok_or(CLOSED)?).await
    }
}

async fn registered(run: &str) -> Result<Value> {
    heldout::local::request("worktrees", json!({"run":run}))
        .await
        .map_err(|_| "Cannot reach Heldout.")
}

/// What one author changed, if it can be told, and the folder that names the project.
struct Listed {
    author: String,
    project: PathBuf,
    removed: bool,
    changes: Result<git::Changes>,
}

async fn list(author: &str, place: &Value) -> Result<Listed> {
    let tree = Checkout::open(author, place).await?;
    Ok(Listed {
        author: author.into(),
        removed: tree.removed(),
        changes: tree.changes(".").await,
        project: tree.project,
    })
}

/// The authors who have something to show, with those of one project in a row.
fn projects(mut listed: Vec<Listed>) -> Vec<Value> {
    listed.retain(|author| !matches!(&author.changes, Ok(changes) if changes.files.is_empty()));
    let mut folders: Vec<PathBuf> = Vec::new();
    for Listed { project, .. } in &listed {
        if !folders.contains(project) {
            folders.push(project.clone());
        }
    }
    // The sort is stable, so the authors keep their order.
    listed.sort_by_key(|author| folders.iter().position(|folder| *folder == author.project));
    let mut left = MAX_FILES;
    let rows = listed.into_iter().map(|author| {
        let name = label(&author.project, &folders);
        group(author, &name, &mut left)
    });
    rows.collect()
}

/// The name of a folder, with as much of its path as tells it from the others.
fn label(folder: &Path, all: &[PathBuf]) -> String {
    let parts: Vec<_> = folder.components().collect();
    let ends = (1..=parts.len()).map(|n| parts[parts.len() - n..].iter().collect::<PathBuf>());
    let mut alone = ends.filter(|end| {
        !all.iter()
            .any(|other| other != folder && other.ends_with(end))
    });
    let name = alone.next().unwrap_or_else(|| folder.into());
    name.display().to_string()
}

fn group(listed: Listed, project: &str, left: &mut usize) -> Value {
    let mut row = json!({"project":project,"author":listed.author,"removed":listed.removed});
    match listed.changes {
        Ok(changes) => {
            let shown = changes.files.len().min(*left);
            *left -= shown;
            let more = changes.more + changes.files.len() - shown;
            let files: BTreeMap<_, _> = changes.files.into_iter().take(shown).collect();
            row["files"] = json!(files);
            if more > 0 {
                row["notice"] = format!("and {more} more").into();
            }
        }
        Err(reason) => row["notice"] = reason.into(),
    }
    row
}

#[tauri::command]
pub async fn code_files(
    code: State<'_, Code>,
    run: String,
    author: Option<String>,
) -> Result<Vec<Value>> {
    timeout(Duration::from_secs(6), async {
        let places = code.places(&run).await?;
        let wanted = places.as_object().ok_or(CLOSED)?.iter();
        let wanted = wanted.filter(|(id, _)| author.as_ref().is_none_or(|author| author == *id));
        let lists: Vec<_> = wanted.map(|(id, place)| list(id, place)).collect();
        let listed = stream::iter(lists).buffered(4).try_collect().await?;
        Ok(projects(listed))
    })
    .await
    .map_err(|_| TIMEOUT)?
}

#[tauri::command]
pub async fn code_preview(
    code: State<'_, Code>,
    run: String,
    author: String,
    path: String,
    side: Side,
) -> Result<String> {
    timeout(Duration::from_secs(4), async {
        let tree = code.tree(&run, &author).await?;
        let path = tree.name(&path, false).ok_or(git::INVALID)?;
        tree.preview(&path, side).await
    })
    .await
    .map_err(|_| TIMEOUT)?
}
