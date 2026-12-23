//! Only registered checkouts reach Git. The webview supplies a run, an author
//! and a changed path, never a working directory or a revision.
mod git;
mod preview;
#[cfg(test)]
mod tests;
pub mod viewer;

use futures_util::{StreamExt, stream};
use git::Checkout;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::State;
use tokio::{
    sync::{Mutex, OnceCell},
    time::timeout,
};

type Result<T> = std::result::Result<T, &'static str>;
type Tree = Result<Arc<Checkout>>;
const MAX_FILES: usize = 4000;
const TIMEOUT: &str = "Git took too long.";
const CLOSED: &str = "This run is no longer open.";

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Diff,
    File,
    Base,
}

struct Start {
    run: String,
    path: PathBuf,
    tree: OnceCell<Arc<Checkout>>,
}

impl Start {
    // Concurrent refreshes share the first successful snapshot. A timeout leaves it empty.
    async fn snapshot(&self) -> Tree {
        self.tree
            .get_or_try_init(|| async {
                timeout(Duration::from_secs(2), Checkout::start(&self.path))
                    .await
                    .unwrap_or(Err(TIMEOUT))
                    .map(Arc::new)
            })
            .await
            .cloned()
    }
}

#[derive(Clone, Default)]
pub struct Code {
    leads: Arc<Mutex<VecDeque<Arc<Start>>>>,
}

impl Code {
    // A new prompt or a resumed chat must never advance the starting point.
    pub async fn start(&self, run: &str, path: &Path) {
        let mut leads = self.leads.lock().await;
        let start = if let Some(i) = leads
            .iter()
            .position(|entry| entry.run == run && entry.path == path)
        {
            leads.remove(i).unwrap()
        } else {
            Arc::new(Start {
                run: run.into(),
                path: path.into(),
                tree: OnceCell::new(),
            })
        };
        leads.push_front(start.clone());
        leads.truncate(32);
        drop(leads);
        let _ = start.snapshot().await;
    }

    async fn trees(&self, run: &str, author: Option<&str>) -> Result<BTreeMap<String, Tree>> {
        let lead = self
            .leads
            .lock()
            .await
            .front()
            .filter(|entry| entry.run == run)
            .cloned();
        if lead.is_none()
            && crate::live::attachment(std::env::args_os(), None).as_deref() != Some(run)
        {
            return Err(CLOSED);
        }
        let mut trees = BTreeMap::new();
        if let Some(start) = lead
            && author.is_none_or(|id| id == "lead")
        {
            trees.insert("lead".into(), start.snapshot().await);
            if author.is_some() {
                return Ok(trees);
            }
        }
        let reply = registered(run).await?;
        for (id, value) in reply.as_object().ok_or(CLOSED)? {
            if trees.contains_key(id) || author.is_some_and(|wanted| id != wanted) {
                continue;
            }
            let path = value["path"].as_str().ok_or(CLOSED)?;
            let base = value["base"].as_str().unwrap_or_default();
            trees.insert(id.clone(), Checkout::new(path.into(), base).map(Arc::new));
        }
        Ok(trees)
    }
}

async fn registered(run: &str) -> Result<Value> {
    fern::local::request("worktrees", json!({"run":run}))
        .await
        .map_err(|_| "Cannot reach Fern.")
}

async fn list((author, tree): (String, Tree)) -> (String, Result<git::Changes>) {
    let changes = match tree {
        Ok(tree) => tree.changes(".").await,
        Err(reason) => Err(reason),
    };
    (author, changes)
}

fn group((author, changes): (String, Result<git::Changes>), left: &mut usize) -> Value {
    match changes {
        Ok(changes) => {
            let shown = changes.files.len().min(*left);
            *left -= shown;
            let more = changes.more + changes.files.len() - shown;
            let files: BTreeMap<_, _> = changes.files.into_iter().take(shown).collect();
            let mut row = json!({"author":author,"files":files});
            if more > 0 {
                row["notice"] = format!("and {more} more").into();
            }
            row
        }
        Err(reason) => json!({"author":author,"notice":reason}),
    }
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
