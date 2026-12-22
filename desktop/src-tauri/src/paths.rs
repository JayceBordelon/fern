use std::{
    env,
    ffi::{OsStr, OsString},
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

pub struct Tools {
    pub codex: Option<PathBuf>,
    pub claude: Vec<PathBuf>,
    pub agy: Option<PathBuf>,
    pub fern: PathBuf,
    pub path: OsString,
}

impl Tools {
    pub fn find() -> Result<Self, String> {
        let home = env::home_dir().filter(|dir| dir.is_absolute());
        let mut excluded = vec![
            env::temp_dir(),
            "/tmp".into(),
            "/var/tmp".into(),
            "/dev/shm".into(),
        ];
        // The CLI starts us in the chat workspace. Desktop launchers may use / or home.
        if let Ok(cwd) = env::current_dir()
            && cwd.parent().is_some()
            && Some(&cwd) != home.as_ref()
        {
            excluded.push(cwd);
        }
        // macOS aliases /tmp to /private/tmp.
        let aliases: Vec<_> = excluded
            .iter()
            .filter_map(|dir| dir.canonicalize().ok())
            .collect();
        excluded.extend(aliases);
        Self::find_in(
            &env::var_os("PATH").unwrap_or_default(),
            home.as_deref(),
            env::current_exe().ok().as_deref(),
            &["/opt/homebrew/bin".into(), "/usr/local/bin".into()],
            &excluded,
        )
    }

    fn find_in(
        path: &OsStr,
        home: Option<&Path>,
        app: Option<&Path>,
        system: &[PathBuf],
        excluded: &[PathBuf],
    ) -> Result<Self, String> {
        let allowed = |path: &Path| {
            let outside = |p: &Path| !excluded.iter().any(|root| p.starts_with(root));
            path.is_absolute() && outside(path) && path.canonicalize().is_ok_and(|p| outside(&p))
        };
        let mut dirs: Vec<_> = env::split_paths(path).collect();
        if let Some(home) = home {
            dirs.extend([home.join(".local/bin"), home.join(".cargo/bin")]);
        }
        dirs.extend_from_slice(system);
        if let Some(root) = home
            .map(|h| h.join(".nvm/versions/node"))
            .filter(|p| allowed(p))
        {
            dirs.extend(node_bins(&root));
        }
        let mut bins = Vec::new();
        for dir in dirs {
            if !bins.contains(&dir) && allowed(&dir) && dir.is_dir() {
                bins.push(dir);
            }
        }

        let executable = |p: &PathBuf| {
            allowed(p)
                && p.metadata()
                    .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        };
        let lookup = |name: &str| bins.iter().map(|dir| dir.join(name)).find(executable);
        let codex = lookup("codex");
        let claude = bins
            .iter()
            .map(|dir| dir.join("claude"))
            .filter(executable)
            .collect();
        let agy = lookup("agy");
        // Trust only the actual bundle's regular sibling, even if the launcher
        // started in a parent of the installation. Never add this dir to PATH.
        let fern = app
            .filter(|p| p.is_absolute())
            .and_then(|p| p.canonicalize().ok())
            .map(|p| p.with_file_name("fern"))
            .filter(|p| {
                p.symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            })
            .or_else(|| lookup("fern"))
            .ok_or("Could not find fern. Install the Fern CLI.")?;

        // Keep the npm link's bin directory first so /usr/bin/env finds its matching node.
        if let Some(exe) = &codex {
            bins.sort_by_key(|dir| Some(dir.as_path()) != exe.parent());
        }
        let path = env::join_paths(bins).map_err(|err| err.to_string())?;
        Ok(Self {
            codex,
            claude,
            agy,
            fern,
            path,
        })
    }
    // Only probe when Claude is requested. PATH decides ties between identical versions.
    pub async fn newest_claude(&self) -> Result<Claude, String> {
        use futures_util::future::join_all;
        if self.claude.is_empty() {
            return Err("Install Claude Code to use this harness.".into());
        }
        let mut best: Option<Claude> = None;
        for batch in self.claude.chunks(4) {
            let probes = batch.iter().map(|exe| Claude::probe(exe, &self.path));
            for candidate in join_all(probes).await.into_iter().flatten() {
                if best.as_ref().is_none_or(|b| candidate.version > b.version) {
                    best = Some(candidate);
                }
            }
        }
        best.ok_or_else(|| {
            "Could not check the Claude Code version. Check your installation.".into()
        })
    }
}

pub struct Claude {
    pub exe: PathBuf,
    pub path: OsString,
    version: [u64; 3],
}

impl Claude {
    async fn probe(exe: &Path, path: &OsStr) -> Option<Self> {
        use std::{process::Stdio, time::Duration};
        use tokio::{process::Command, time::timeout};
        let bin = exe.parent()?;
        let path = env::join_paths(
            std::iter::once(bin.to_owned()).chain(env::split_paths(path).filter(|p| p != bin)),
        )
        .ok()?;
        let mut cmd = Command::new(exe);
        fern::harness::clean_env(&mut cmd);
        cmd.arg("--version")
            .env("PATH", &path)
            .current_dir(bin)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let output = timeout(Duration::from_secs(5), cmd.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let number = std::str::from_utf8(&output.stdout)
            .ok()?
            .split_whitespace()
            .next()?;
        let version = number
            .split('.')
            .map(str::parse)
            .collect::<Result<Vec<u64>, _>>()
            .ok()?
            .try_into()
            .ok()?;
        Some(Self {
            exe: exe.to_owned(),
            path,
            version,
        })
    }

    pub fn check(&self, model: &str) -> Result<(), String> {
        if matches!(model, "claude-opus-5-6" | "claude-sonnet-5-6") && self.version < [2, 1, 354] {
            let [major, minor, patch] = self.version;
            return Err(format!(
                "Claude 5.6 needs Claude Code 2.1.354 or newer. Found {major}.{minor}.{patch}. Update Claude Code or choose another model."
            ));
        }
        Ok(())
    }
}

fn node_bins(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut versions: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            let mut parts = name.strip_prefix('v').unwrap_or(name).split('.');
            let mut version = [0_u64; 3];
            for part in &mut version {
                let digits = parts.next()?;
                if digits.starts_with('+') || (digits.len() > 1 && digits.starts_with('0')) {
                    return None;
                }
                *part = digits.parse().ok()?;
            }
            parts
                .next()
                .is_none()
                .then(|| (version, entry.path().join("bin")))
        })
        .collect();
    versions.sort_unstable_by(|a, b| b.cmp(a));
    versions.into_iter().map(|(_, bin)| bin).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn fixture(name: &str, test: impl FnOnce(&Path)) {
        let root = env::temp_dir().join(format!("fern-paths-{}-{name}", std::process::id()));
        fs::create_dir(&root).unwrap();
        test(&root);
        fs::remove_dir_all(root).unwrap();
    }

    fn executable(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn newest_claude_wins_over_path_and_older_versions_explain_the_limit() {
        fixture("claude", |home| {
            let system = home.join("system");
            executable(&system.join("fern"));
            let nvm = home.join(".nvm/versions/node/v20.19.3/bin");
            let install = |bin: &Path, version: &str| {
                let exe = bin.join("claude");
                executable(&exe);
                fs::write(exe, format!("#!/bin/sh\n[ \"$1\" = --version ] || exit 1\necho '{version} (Claude Code)'\n")).unwrap();
            };
            let choose = || {
                let tools = Tools::find_in(system.as_os_str(), Some(home), None, &[], &[]).unwrap();
                tauri::async_runtime::block_on(tools.newest_claude()).unwrap()
            };
            install(&system, "2.1.353");
            let old = choose();
            for id in ["claude-opus-5-6", "claude-sonnet-5-6"] {
                let reason = old.check(id).unwrap_err();
                assert!(reason.contains("2.1.354") && reason.contains("2.1.353"));
            }
            old.check("claude-opus-5-5").unwrap();
            install(&nvm, "2.1.354");
            let newest = choose();
            assert_eq!(newest.exe, nvm.join("claude"));
            assert_eq!(env::split_paths(&newest.path).next(), Some(nvm.clone()));
            newest.check("claude-opus-5-6").unwrap();
            install(&system, "2.1.1000");
            assert_eq!(choose().exe, system.join("claude"));
            install(&system, "unreadable");
            assert_eq!(choose().exe, nvm.join("claude"));
        });
    }

    #[test]
    fn desktop_prefers_sibling_fern_and_newest_node_with_codex() {
        fixture("desktop", |home| {
            let app = home.join("app/fern-desktop");
            executable(&app);
            executable(&home.join("app/fern"));
            let system = home.join("system");
            executable(&system.join("fern"));
            executable(&system.join("node"));
            let versions = home.join(".nvm/versions/node");
            for version in ["v9.9.9", "v22.9.0", "v22.10.2", "v99.bad"] {
                executable(&versions.join(version).join("bin/codex"));
            }
            let bin = versions.join("v22.10.10/bin");
            executable(&bin.join("node"));
            executable(&home.join("codex.js"));
            symlink(home.join("codex.js"), bin.join("codex")).unwrap();
            executable(&versions.join("v23.0.0/bin/node"));

            let tools =
                Tools::find_in(system.as_os_str(), Some(home), Some(&app), &[], &[]).unwrap();
            assert_eq!(tools.fern, home.join("app/fern").canonicalize().unwrap());
            assert_eq!(tools.codex.unwrap(), bin.join("codex"));
            assert_eq!(env::split_paths(&tools.path).next(), Some(bin));
        });
    }

    #[test]
    fn packaged_cli_is_distinct_from_workspace_path_entries() {
        fixture("packaged", |root| {
            let bin = root.join("build/bin");
            let app = bin.join("fern-desktop");
            let sibling = bin.join("fern");
            executable(&app);
            executable(&sibling);
            executable(&bin.join("codex"));
            let blocked = [root.canonicalize().unwrap()];
            let find = || Tools::find_in(bin.as_os_str(), None, Some(&app), &[], &blocked);
            let tools = find().unwrap();
            assert_eq!(tools.fern, sibling.canonicalize().unwrap());
            assert!(tools.codex.is_none());
            fs::remove_file(&sibling).unwrap();
            symlink(bin.join("codex"), &sibling).unwrap();
            assert!(find().is_err());
        });
    }

    #[test]
    fn skips_unsafe_entries_and_non_executables() {
        fixture("filter", |home| {
            let blocked = home.join("workspace");
            executable(&blocked.join("codex"));
            let link = home.join("alias");
            symlink(&blocked, &link).unwrap();
            let bin = home.join("bin");
            fs::create_dir_all(bin.join("fern")).unwrap();
            symlink(blocked.join("codex"), bin.join("codex")).unwrap();
            let local = home.join(".local/bin");
            executable(&local.join("codex"));
            fs::write(local.join("fern"), b"").unwrap();
            let cargo = home.join(".cargo/bin");
            executable(&cargo.join("fern"));

            let relative = Path::new("rel/bin");
            let path =
                env::join_paths([Path::new(""), relative, &link, &blocked, &bin, &bin]).unwrap();
            let excluded = [blocked.canonicalize().unwrap()];
            let tools = Tools::find_in(&path, Some(home), None, &[], &excluded).unwrap();
            assert_eq!(tools.codex.unwrap(), local.join("codex"));
            assert_eq!(tools.fern, cargo.join("fern"));
            assert_eq!(
                env::split_paths(&tools.path).collect::<Vec<_>>(),
                [local, bin, cargo]
            );
        });
    }

    #[test]
    fn missing_tools_are_named_and_path_wins_over_system() {
        fixture("path", |home| {
            let system = home.join("system");
            let dirs = [system.clone()];
            let find = || Tools::find_in(home.as_os_str(), None, None, &dirs, &[]);
            assert!(find().err().unwrap().contains("fern"));
            executable(&home.join("codex"));
            assert!(find().err().unwrap().contains("fern"));
            executable(&system.join("codex"));
            executable(&system.join("fern"));
            let tools = find().unwrap();
            assert_eq!(tools.codex.unwrap(), home.join("codex"));
            assert_eq!(tools.fern, system.join("fern"));
        });
    }
}
