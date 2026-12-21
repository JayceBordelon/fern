//! Check the actual working directory. The daemon and the workspace can
//! live on different volumes, and reserved blocks are unavailable to users.
use anyhow::{Context, Result, ensure};

const GB: u64 = 1_000_000_000;

fn threshold(value: Option<&str>) -> Result<u64> {
    value
        .unwrap_or("5")
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(GB))
        .context("FERN_MIN_FREE_GB must be a nonnegative whole number of GB.")
}

fn check(free: u64, minimum: u64) -> Result<()> {
    ensure!(
        free >= minimum,
        "Cannot start worker. Workspace volume has {:.3} GB free ({free} bytes), below the required {} GB ({minimum} bytes).",
        free as f64 / GB as f64,
        minimum / GB
    );
    Ok(())
}

pub(super) async fn guard(cwd: &str) -> Result<()> {
    let minimum = threshold(std::env::var("FERN_MIN_FREE_GB").ok().as_deref())?;
    let cwd = cwd.to_owned();
    let volume = tokio::task::spawn_blocking(move || rustix::fs::statvfs(cwd))
        .await?
        .context("Cannot check free space on the workspace volume.")?;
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
