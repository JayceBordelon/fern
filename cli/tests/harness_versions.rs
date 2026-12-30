//! Exercise the public launch paths in a process that can only see our
//! fixtures. Run the cold executable probes outside the worker soak test.
use heldout::harness;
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

async fn desktop(root: &Path, model: &str, exe: Option<&Path>) -> anyhow::Result<PathBuf> {
    let dirs = harness::search_dirs(&env::var_os("PATH").unwrap(), Some(root));
    let path = env::join_paths(dirs)?;
    let prepared = harness::desktop_stream(harness::StreamTurn {
        exe,
        path: &path,
        heldout: &root.join("heldout"),
        cwd: root,
        harness: "claude",
        run: "r",
        model,
        effort: "medium",
        resume: None,
        orchestrate: false,
    })
    .await?;
    let cmd = prepared.cmd.as_std();
    let selected = PathBuf::from(cmd.get_program());
    let path = cmd
        .get_envs()
        .find(|(key, _)| *key == "PATH")
        .unwrap()
        .1
        .unwrap();
    assert_eq!(env::split_paths(path).next().as_deref(), selected.parent());
    Ok(selected)
}

#[tokio::test]
async fn newest_harness_and_model_minimum() {
    if env::var_os("HELDOUT_VERSION_FIXTURE").is_none() {
        let dir = tempfile::tempdir().unwrap();
        // Exercise the same path alias as /var and /private/var on macOS.
        let home = dir.path().join("actual");
        fs::create_dir(&home).unwrap();
        let root = dir.path().join("alias");
        std::os::unix::fs::symlink(home, &root).unwrap();
        let path = env::join_paths(["a", "b", "c"].map(|d| root.join(d))).unwrap();
        let status = Command::new(env::current_exe().unwrap())
            .env_clear()
            .env("PATH", path)
            .env("HOME", &root)
            .env("HELDOUT_HOME", &root)
            .env("TMPDIR", &root)
            .env("HELDOUT_VERSION_FIXTURE", &root)
            .current_dir(&root)
            .arg("--exact")
            .arg("newest_harness_and_model_minimum")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let root = PathBuf::from(env::var_os("HELDOUT_VERSION_FIXTURE").unwrap());
    assert_eq!(Some(root.as_os_str()), env::var_os("HOME").as_deref());
    assert_eq!(
        Some(root.as_os_str()),
        env::var_os("HELDOUT_HOME").as_deref()
    );
    assert_eq!(env::current_dir().unwrap(), root.canonicalize().unwrap());
    for (name, model) in [("codex", "gpt-6-luna"), ("agy", "gemini-4-hydrogen")] {
        let first = stub(&root.join("a"), name, "codex-cli 0.9.81");
        let latest = stub(&root.join("b"), name, "codex-cli 0.10.1");
        stub(&root.join("c"), name, "0.10.1");
        assert_eq!(worker(name, model).await.unwrap(), latest);
        let path = env::var_os("PATH").unwrap();
        for (exe, expected) in [(Some(first.as_path()), &first), (None, &latest)] {
            let chosen = harness::desktop_harness(name, model, exe, &path, &root)
                .await
                .unwrap();
            assert_eq!(&chosen.exe, expected);
        }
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
    // A graphical launch can discover an npm executable without its Node on PATH.
    std::os::unix::fs::symlink("/bin/sh", latest.with_file_name("node")).unwrap();
    fs::write(
        &latest,
        "#!/usr/bin/env node\necho '2.1.354 (Claude Code)'\n",
    )
    .unwrap();
    let model = "claude-opus-5-6";
    assert_eq!(worker("claude", model).await.unwrap(), latest);
    let driver = harness::driver("claude", "r", "new", model, &[], false)
        .await
        .unwrap();
    let worker_cmd = harness::worker("claude", "r", "w1", model, "low", "task", None, true)
        .await
        .unwrap();
    for mut cmd in [driver.cmd, worker_cmd.cmd] {
        assert_eq!(cmd.as_std().get_program(), latest);
        let output = cmd.output().await.unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(output.stdout, b"2.1.354 (Claude Code)\n");
    }
    assert_eq!(desktop(&root, model, None).await.unwrap(), latest);
    assert_eq!(
        desktop(&root, "claude-opus-5-5", Some(&old)).await.unwrap(),
        old
    );
    for id in [model, "claude-sonnet-5-6"] {
        let err = desktop(&root, id, Some(&old))
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("needs Claude Code 2.1.354 or later") && err.contains("2.1.353"),
            "{err}"
        );
    }
    let custom = stub(&root, "my client", "2.1.355");
    stub(&root.join("b"), "claude", "2.1.999");
    assert_eq!(desktop(&root, model, Some(&custom)).await.unwrap(), custom);
    fs::remove_file(&custom).unwrap();
    assert!(desktop(&root, model, Some(&custom)).await.is_err());
    fs::remove_file(root.join("b/claude")).unwrap();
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
