//! Bound project copies before writing. Keep the baseline outside the worker's files.
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const MAX_ENTRIES: usize = 10_000;
pub(super) const MAX_BYTES: u64 = 100 * 1024 * 1024;

fn generated(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|s| s.to_str()),
        Some(
            ".heldout"
                | "target"
                | "node_modules"
                | "vendor"
                | ".venv"
                | "venv"
                | "__pycache__"
                | "dist"
                | "build"
                | ".build"
                | ".next"
                | ".turbo"
                | ".cache"
                | "coverage"
                | ".gradle"
        )
    )
}

// Only the source walk skips generated files. Everything added to a copy counts at prune.
fn entries(root: &Path, runs: Option<&Path>) -> Result<Option<Vec<PathBuf>>> {
    let mut dirs = vec![root.to_owned()];
    let mut paths = Vec::new();
    let mut bytes = 0;
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if let Some(runs) = runs
                && (path == runs
                    || matches!(entry.file_name().to_str(), Some(".claude.json" | ".git"))
                    || (kind.is_dir() && generated(&path))
                    || !(kind.is_dir() || kind.is_file()))
            {
                continue;
            }
            if kind.is_dir() {
                dirs.push(path.clone());
            } else {
                ensure!(kind.is_file(), "new link or special file");
                bytes += entry.metadata()?.len();
            }
            if bytes > MAX_BYTES || paths.len() == MAX_ENTRIES {
                return Ok(None);
            }
            paths.push(path.strip_prefix(root)?.to_owned());
        }
    }
    paths.sort_unstable();
    Ok(Some(paths))
}

pub(super) fn open_file(path: &Path) -> Result<fs::File> {
    let file = fs::File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    ensure!(file.metadata()?.is_file(), "Project file changed type.");
    Ok(file)
}

// Timestamps alone can miss a same-size edit on a filesystem with a coarse clock.
fn fingerprint(root: &Path, paths: &[PathBuf]) -> Result<[u8; 32]> {
    let mut hash = Sha256::new();
    let dir = root.symlink_metadata()?;
    hash.update(dir.ino().to_le_bytes());
    hash.update(dir.mtime().to_le_bytes());
    hash.update(dir.mtime_nsec().to_le_bytes());
    let mut remaining = MAX_BYTES;
    for path in paths {
        let full = root.join(path);
        let meta = full.symlink_metadata()?;
        hash.update(path.as_os_str().as_encoded_bytes());
        hash.update([0]);
        hash.update(meta.ino().to_le_bytes());
        hash.update(meta.len().to_le_bytes());
        hash.update(meta.ctime().to_le_bytes());
        hash.update(meta.ctime_nsec().to_le_bytes());
        hash.update(meta.mtime().to_le_bytes());
        hash.update(meta.mtime_nsec().to_le_bytes());
        if meta.is_file() {
            ensure!(meta.len() <= remaining, "Project grew during comparison.");
            let file = open_file(&full)?;
            let bytes = io::copy(&mut file.take(meta.len() + 1), &mut hash)?;
            ensure!(bytes == meta.len(), "Project changed during comparison.");
            remaining -= bytes;
        }
    }
    Ok(hash.finalize().into())
}

pub(super) struct Project {
    staging: tempfile::TempDir,
    stamp: [u8; 32],
}

pub(super) fn project(source: &Path, dest: &Path) -> Result<Option<Project>> {
    let run = dest.parent().unwrap();
    let Some(paths) = entries(source, run.parent())? else {
        return Ok(None);
    };
    let staging = tempfile::tempdir_in(run)?;
    let mut remaining = MAX_BYTES;
    for relative in &paths {
        let from = source.join(relative);
        let to = staging.path().join(relative);
        if from.symlink_metadata()?.is_dir() {
            fs::create_dir(to)?;
            continue;
        }
        let file = open_file(&from)?;
        let permissions = file.metadata()?.permissions();
        let mut out = fs::File::create_new(to)?;
        let copied = io::copy(&mut file.take(remaining + 1), &mut out)?;
        if copied > remaining {
            return Ok(None);
        }
        remaining -= copied;
        out.set_permissions(permissions)?;
    }
    let stamp = fingerprint(staging.path(), &paths)?;
    Ok(Some(Project { staging, stamp }))
}

impl Project {
    pub(super) fn install(&self, dest: &Path) -> Result<()> {
        let baseline = dest.with_extension("copy");
        let mut file = fs::File::create_new(&baseline)?;
        if let Err(error) = file
            .write_all(&self.stamp)
            .and_then(|_| fs::rename(self.staging.path(), dest))
        {
            fs::remove_file(baseline)?;
            return Err(error.into());
        }
        Ok(())
    }
}

pub(super) fn remove_unchanged(path: &Path) -> Result<()> {
    let baseline = path.with_extension("copy");
    let meta = baseline
        .symlink_metadata()
        .context("missing copy baseline")?;
    ensure!(meta.is_file() && meta.len() == 32, "invalid copy baseline");
    let paths = entries(path, None)?.context("copy exceeds original limits")?;
    ensure!(
        fs::read(&baseline)? == fingerprint(path, &paths)?,
        "changed copy"
    );
    let garbage = super::garbage(path);
    fs::rename(path, &garbage)?;
    fs::remove_file(baseline)?;
    Ok(fs::remove_dir_all(garbage)?)
}
