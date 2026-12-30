//! Check the actual working directory. The daemon and the workspace can
//! live on different volumes, and reserved blocks are unavailable to users.
use crate::tasks::reason;
use anyhow::{Context, Result, ensure};

const GB: u64 = 1_000_000_000;

/// A launch that can go ahead later, and why it has to wait.
#[derive(Debug)]
struct Waits(&'static str, String);

impl std::fmt::Display for Waits {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}

impl std::error::Error for Waits {}

/// The public reason if `error` only means that a launch has to wait.
pub(super) fn waits(error: &anyhow::Error) -> Option<&'static str> {
    error.downcast_ref::<Waits>().map(|waits| waits.0)
}

fn threshold(value: Option<&str>) -> Result<u64> {
    value
        .unwrap_or("5")
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(GB))
        .context(
            "HELDOUT_MIN_FREE_GB or config.json min_free_gb must be a nonnegative whole number of GB.",
        )
}

fn check(free: u64, minimum: u64) -> Result<()> {
    ensure!(
        free >= minimum,
        Waits(
            reason::DISK,
            format!(
                "Cannot start or resume worker. Workspace volume has {:.3} GB free ({free} bytes), below the required {} GB ({minimum} bytes).",
                free as f64 / GB as f64,
                minimum / GB
            )
        )
    );
    Ok(())
}

// Read on each launch so a running Desktop daemon sees local changes.
async fn minimum() -> Result<u64> {
    if let Ok(value) = std::env::var("HELDOUT_MIN_FREE_GB") {
        return threshold(Some(&value));
    }
    let path = crate::config_dir().join("config.json");
    let contents = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return threshold(None),
        Err(e) => return Err(e).context("Cannot read config.json"),
    };
    let config: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(&contents).context("Invalid config.json")?;
    threshold(
        config
            .get("min_free_gb")
            .map(ToString::to_string)
            .as_deref(),
    )
}

pub(super) async fn guard(cwd: &str) -> Result<()> {
    let minimum = minimum()
        .await
        .map_err(|error| Waits(reason::SETTINGS, format!("{error:#}")))?;
    let dir = cwd.to_owned();
    let volume = tokio::task::spawn_blocking(move || rustix::fs::statvfs(dir))
        .await?
        .with_context(|| format!("Cannot use the directory {cwd}."))?;
    check(volume.f_bavail.saturating_mul(volume.f_frsize), minimum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimum_is_inclusive_and_configurable() {
        let minimum = threshold(None).unwrap();
        assert_eq!(minimum, 5 * GB);
        check(minimum, minimum).unwrap();
        check(0, threshold(Some("0")).unwrap()).unwrap();
        let err = check(4 * GB, threshold(Some("7")).unwrap())
            .unwrap_err()
            .to_string();
        assert!(err.contains("4.000 GB free") && err.contains("required 7 GB"));
        assert!(check(minimum - 1, minimum).is_err());
        for bad in ["", "-1", "1.5", "18446744073709551615"] {
            assert!(threshold(Some(bad)).is_err());
        }
    }

    #[tokio::test]
    async fn checks_the_supplied_workspace_even_when_the_daemon_directory_exists() {
        let root = tempfile::tempdir().unwrap();
        assert!(
            guard(root.path().join("missing").to_str().unwrap())
                .await
                .is_err()
        );
    }
}
