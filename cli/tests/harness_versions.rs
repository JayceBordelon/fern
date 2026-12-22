//! Exercise the public launch paths in a process that can only see our
//! fixtures. Run the cold executable probes outside the worker soak test.
use fern::harness;
use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

fn stub(dir: &Path, name: &str, version: &str) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let exe = dir.join(name);
    fs::write(
        &exe,
        format!("#!/bin/sh\n[ \"$1\" = --version ] || exit 1\necho '{version}'\n"),
    )
    .unwrap();
    fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    exe
}

async fn worker(name: &str, model: &str) -> anyhow::Result<PathBuf> {
    let prepared = harness::worker(name, "r", "w1", model, "low", "task", None, true).await?;
    Ok(prepared.cmd.as_std().get_program().into())
}

#[tokio::test]
async fn newest_harness_and_model_minimum() {
    if env::var_os("FERN_VERSION_FIXTURE").is_none() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let path = env::join_paths(["a", "b", "c"].map(|d| root.join(d))).unwrap();
        let status = Command::new(env::current_exe().unwrap())
            .env_clear()
            .env("PATH", path)
            .env("HOME", root)
            .env("FERN_HOME", root)
            .env("TMPDIR", root)
            .env("FERN_VERSION_FIXTURE", root)
            .current_dir(root)
            .arg("--exact")
            .arg("newest_harness_and_model_minimum")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let root = PathBuf::from(env::var_os("FERN_VERSION_FIXTURE").unwrap());
    assert_eq!(Some(root.as_os_str()), env::var_os("HOME").as_deref());
    assert_eq!(Some(root.as_os_str()), env::var_os("FERN_HOME").as_deref());
    assert_eq!(env::current_dir().unwrap(), root.canonicalize().unwrap());
    for (name, model) in [("codex", "gpt-6-luna"), ("agy", "gemini-4-hydrogen")] {
        let first = stub(&root.join("a"), name, "codex-cli 0.9.81");
        let latest = stub(&root.join("b"), name, "codex-cli 0.10.1");
        stub(&root.join("c"), name, "0.10.1");
        assert_eq!(worker(name, model).await.unwrap(), latest);
        stub(&root.join("a"), name, "1.0.0");
        assert_eq!(worker(name, model).await.unwrap(), first);
    }
    let old = stub(&root.join("a"), "claude", "2.1.353 (Claude Code)");
    for model in ["claude-opus-5-6", "claude-sonnet-5-6"] {
        let err = worker("claude", model).await.unwrap_err().to_string();
        assert!(
            err.contains(model) && err.contains("2.1.354 or later") && err.contains("2.1.353"),
            "{err}"
        );
    }
    assert_eq!(worker("claude", "claude-opus-5-5").await.unwrap(), old);
    let latest = stub(
        &root.join(".nvm/versions/node/v20/bin"),
        "claude",
        "2.1.354 (Claude Code)",
    );
    let model = "claude-opus-5-6";
    assert_eq!(worker("claude", model).await.unwrap(), latest);
    let driver = harness::driver("claude", "r", "new", model, &[], false)
        .await
        .unwrap();
    assert_eq!(driver.cmd.as_std().get_program(), latest);
    let desktop = harness::desktop_stream(harness::StreamTurn {
        exe: &old,
        fern: &root.join("fern"),
        cwd: &root,
        harness: "claude",
        run: "r",
        model,
        effort: "medium",
        resume: None,
        orchestrate: false,
    })
    .unwrap();
    assert_eq!(desktop.cmd.as_std().get_program(), latest);
    fs::remove_file(latest).unwrap();
    stub(&root.join("a"), "claude", "unknown");
    assert!(
        worker("claude", model)
            .await
            .unwrap_err()
            .to_string()
            .contains("unknown version")
    );
}
