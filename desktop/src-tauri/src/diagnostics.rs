//! Local desktop failure counts. Only fixed reason codes may cross this boundary.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::Path,
};
use tokio::task::spawn_blocking;

const JOURNAL: &str = "desktop-failures.json";
const LIMIT: usize = 100;
const MAX_BYTES: usize = 32 * 1024;
const STAGES: &[&str] = &[
    "setup",
    "launch",
    "stream",
    "turn",
    "approval",
    "interrupt",
    "render",
    "transport",
    "console",
];
// Even a lowercase word can be a prompt or an identifier. Check both input and disk.
const CODES: &[&str] = &[
    "channel_closed",
    "connection_closed",
    "harness_unavailable",
    "interrupt_failed",
    "invalid_response",
    "invalid_workspace_or_tools",
    "launch_failed",
    "markdown_fallback",
    "missing_dependency",
    "nonzero_exit",
    "provider_error",
    "start_rejected",
    "timeout",
    "unexpected_eof",
    "unsupported_prompt",
];

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Failure {
    at: i64,
    harness: String,
    stage: String,
    code: String,
    count: u32,
}

fn valid(harness: &str, stage: &str, code: &str) -> bool {
    matches!(harness, "codex" | "claude" | "agy" | "heldout")
        && STAGES.contains(&stage)
        && CODES.contains(&code)
}

/// Best effort. Register new fixed reason codes in CODES before using them here.
pub async fn record(harness: &str, stage: &str, code: &str) {
    if !valid(harness, stage, code) {
        return;
    }
    let failure = Failure {
        at: heldout::now_ms(),
        harness: harness.into(),
        stage: stage.into(),
        code: code.into(),
        count: 1,
    };
    let _ = spawn_blocking(move || save(&heldout::state_dir(), failure)).await;
}

pub async fn recent() -> Value {
    spawn_blocking(|| json!(load(&heldout::state_dir()).unwrap_or_default()))
        .await
        .unwrap_or_else(|_| json!([]))
}

fn load(dir: &Path) -> io::Result<Vec<Failure>> {
    let file = match File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join(JOURNAL))
    {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        result => result?,
    };
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BYTES {
        return Ok(Vec::new());
    }
    // Discard corrupt rows, but propagate I/O errors so a failed read cannot erase history.
    let rows: Vec<Value> = serde_json::from_slice(&bytes).unwrap_or_default();
    let mut rows: Vec<_> = rows
        .into_iter()
        .filter(Value::is_object)
        .filter_map(|row| serde_json::from_value::<Failure>(row).ok())
        .filter(|f| f.at > 0 && f.count > 0 && valid(&f.harness, &f.stage, &f.code))
        .collect();
    rows.sort_by_key(|f| Reverse(f.at));
    rows.truncate(LIMIT);
    Ok(rows)
}

fn save(dir: &Path, mut failure: Failure) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    // The journal inode changes on rename. Keep the lock stable across desktop instances.
    let lock = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("desktop-failures.lock"))?;
    lock.lock()?;
    let mut rows = load(dir)?;
    rows.retain(|f| {
        if f.harness == failure.harness && f.stage == failure.stage && f.code == failure.code {
            failure.at = failure.at.max(f.at);
            failure.count = failure.count.saturating_add(f.count);
            return false;
        }
        true
    });
    let index = rows.partition_point(|f| f.at > failure.at);
    rows.insert(index, failure);
    rows.truncate(LIMIT);

    let temp = dir.join("desktop-failures.tmp");
    // Only the lock holder can leave or clean up an interrupted write.
    let _ = fs::remove_file(&temp);
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    let result = (|| {
        file.write_all(&serde_json::to_vec(&rows)?)?;
        file.sync_all()?;
        fs::rename(&temp, dir.join(JOURNAL))?;
        File::open(dir)?.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fixture(test: impl FnOnce(&Path)) {
        let dir =
            std::env::temp_dir().join(format!("heldout-diagnostics-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        test(&dir);
        fs::remove_dir_all(dir).unwrap();
    }

    fn failure(at: i64, code: &str) -> Failure {
        Failure {
            at,
            harness: "codex".into(),
            stage: "stream".into(),
            code: code.into(),
            count: 1,
        }
    }

    #[test]
    fn accepts_only_known_labels_and_bounded_codes() {
        for code in CODES {
            assert!(code.len() <= 48);
            assert!(
                code.split('_')
                    .all(|word| !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase()))
            );
        }
        assert!(valid("heldout", "console", "nonzero_exit"));
        assert!(valid("agy", "approval", "unsupported_prompt"));
        assert!(valid("claude", "launch", "timeout"));
        assert!(!valid("other", "launch", "timeout"));
        assert!(!valid("codex", "other", "timeout"));
        assert!(!valid("codex", "stream", "private_label"));
    }

    #[test]
    fn concurrent_updates_survive_reopening_and_replace_atomically() {
        fixture(|dir| {
            assert!(load(dir).unwrap().is_empty());
            save(dir, failure(1, "unexpected_eof")).unwrap();
            let original = File::open(dir.join(JOURNAL)).unwrap();
            save(dir, failure(2, "timeout")).unwrap();
            std::thread::scope(|scope| {
                for at in 3..=10 {
                    scope.spawn(move || save(dir, failure(at, "unexpected_eof")).unwrap());
                }
            });
            let first: Value = serde_json::from_reader(original).unwrap();
            assert_eq!(first, json!([failure(1, "unexpected_eof")]));
            assert_eq!(
                json!(load(dir).unwrap()),
                json!([
                    {"at":10,"harness":"codex","stage":"stream","code":"unexpected_eof","count":9},
                    failure(2, "timeout")
                ])
            );
            for entry in fs::read_dir(dir).unwrap() {
                assert_eq!(
                    entry.unwrap().metadata().unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        });
    }

    #[test]
    fn rejects_corrupt_or_private_fields_and_recovers_on_write() {
        fixture(|dir| {
            let path = dir.join(JOURNAL);
            let mut extra = json!(failure(1, "timeout"));
            extra["prompt"] = json!("private");
            let rows = json!([
                extra,
                failure(2, "private_label"),
                null,
                failure(3, "invalid_response")
            ]);
            fs::write(&path, rows.to_string()).unwrap();
            assert_eq!(
                json!(load(dir).unwrap()),
                json!([failure(3, "invalid_response")])
            );
            fs::write(&path, b"[{").unwrap();
            assert!(load(dir).unwrap().is_empty());
            let mut oversized = serde_json::to_vec(&[failure(3, "timeout")]).unwrap();
            oversized.resize(MAX_BYTES + 1, b' ');
            fs::write(&path, oversized).unwrap();
            save(dir, failure(4, "timeout")).unwrap();
            fs::create_dir(dir.join("desktop-failures.tmp")).unwrap();
            assert!(save(dir, failure(5, "unexpected_eof")).is_err());
            assert_eq!(json!(load(dir).unwrap()), json!([failure(4, "timeout")]));
        });
    }

    #[test]
    fn retains_the_newest_groups() {
        fixture(|dir| {
            let rows: Vec<_> = (0..LIMIT)
                .map(|i| {
                    let mut row = failure(i as i64 + 1, CODES[i % CODES.len()]);
                    row.stage = STAGES[i / CODES.len()].into();
                    row
                })
                .collect();
            fs::write(dir.join(JOURNAL), serde_json::to_vec(&rows).unwrap()).unwrap();
            let mut next = failure(200, "timeout");
            next.harness = "agy".into();
            save(dir, next).unwrap();
            let rows = load(dir).unwrap();
            assert_eq!(rows.len(), LIMIT);
            assert_eq!(rows[0].at, 200);
            assert_eq!(rows.last().unwrap().at, 2);
        });
    }
}
