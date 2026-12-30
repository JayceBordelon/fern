//! Only registered checkouts reach Git. The webview supplies a run, an author
//! and a changed path, never a working directory or a revision.
use crate::chat::CLOSED;
mod git;
mod preview;
#[cfg(test)]
mod tests;
pub mod viewer;

use futures_util::{StreamExt, stream};
use git::Checkout;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tauri::State;
use tokio::{sync::Mutex, time::timeout};

type Result<T> = std::result::Result<T, &'static str>;
type Tree = Result<Arc<Checkout>>;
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

    async fn trees(&self, run: &str, author: Option<&str>) -> Result<BTreeMap<String, Tree>> {
        if self.session.lock().await.as_deref() != Some(run) {
            return Err(CLOSED);
        }
        let mut trees = BTreeMap::new();
        let reply = registered(run).await?;
        for (id, value) in reply.as_object().ok_or(CLOSED)? {
            if author.is_some_and(|wanted| id != wanted) {
                continue;
            }
            trees.insert(id.clone(), Checkout::new(value).map(Arc::new));
        }
        Ok(trees)
    }
}

async fn registered(run: &str) -> Result<Value> {
    heldout::local::request("worktrees", json!({"run":run}))
        .await
        .map_err(|_| "Cannot reach Heldout.")
}

/// An author, whether their worktree is gone, and what they changed.
type Listed = (String, bool, Result<git::Changes>);

async fn list((author, tree): (String, Tree)) -> Listed {
    match tree {
        Ok(tree) => (author, tree.removed(), tree.changes(".").await),
        Err(reason) => (author, false, Err(reason)),
    }
}

fn group((author, removed, changes): Listed, left: &mut usize) -> Value {
    let mut row = json!({"author":author,"removed":removed});
    match changes {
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
        let trees = code.trees(&run, author.as_deref()).await?;
        let mut groups = stream::iter(trees.into_iter().map(list).collect::<Vec<_>>()).buffered(4);
        let mut result = Vec::new();
        let mut left = MAX_FILES;
        while let Some(entry) = groups.next().await {
            result.push(group(entry, &mut left));
        }
        Ok(result)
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
        let tree = code
            .trees(&run, Some(&author))
            .await?
            .remove(&author)
            .ok_or(CLOSED)??;
        tree.preview(&path, side).await
    })
    .await
    .map_err(|_| TIMEOUT)?
}
