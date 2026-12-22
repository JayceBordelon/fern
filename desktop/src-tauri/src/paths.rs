use std::{
    env,
    ffi::OsString,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

pub struct Tools {
    pub codex: Option<PathBuf>,
    pub claude: Option<PathBuf>,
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
        let mut dirs =
            fern::harness::search_dirs(&env::var_os("PATH").unwrap_or_default(), home.as_deref());
        if let Some(home) = home {
            dirs.push(home.join(".cargo/bin"));
        }
        dirs.push("/opt/homebrew/bin".into());
        dirs.push("/usr/local/bin".into());
        Self::find_in(dirs, env::current_exe().ok().as_deref(), &excluded)
    }

    fn find_in(
        dirs: Vec<PathBuf>,
        app: Option<&Path>,
        excluded: &[PathBuf],
    ) -> Result<Self, String> {
        let allowed = |path: &Path| {
            let outside = |p: &Path| !excluded.iter().any(|root| p.starts_with(root));
            path.is_absolute() && outside(path) && path.canonicalize().is_ok_and(|p| outside(&p))
        };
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
            .or_else(|| bins.iter().map(|dir| dir.join("fern")).find(executable))
            .ok_or("Could not find fern. Install the Fern CLI.")?;

        // Only explicit overrides go here. The engine chooses installed clients.
        Ok(Self {
            codex: None,
            claude: None,
            agy: None,
            fern,
            path: env::join_paths(bins).map_err(|err| err.to_string())?,
        })
    }

    pub fn exe(&self, harness: &str) -> Option<&Path> {
        match harness {
            "codex" => self.codex.as_deref(),
            "claude" => self.claude.as_deref(),
            "agy" => self.agy.as_deref(),
            _ => None,
        }
    }

    pub async fn harness(
        &self,
        name: &str,
        model: &str,
        cwd: &Path,
    ) -> Result<fern::harness::DesktopHarness, String> {
        fern::harness::desktop_harness(name, model, self.exe(name), &self.path, cwd)
            .await
            .map_err(|e| e.to_string())
    }
}

// Keep separate executable identities for version selection. Linking the
// fixtures avoids launching a fresh copy under every probe deadline on macOS.
#[cfg(test)]
pub(crate) mod fixtures {
    pub const OLD: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/old-client.sh");
    pub const CURRENT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/stream-fixture.py");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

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
    fn bundled_fern_and_automatic_harnesses_use_separate_paths() {
        fixture("desktop", |home| {
            let app = home.join("app/fern-desktop");
            executable(&app);
            executable(&home.join("app/fern"));
            let system = home.join("system");
            executable(&system.join("fern"));
            let nvm = home.join(".nvm/versions/node/v20.19.3/bin");
            fs::create_dir_all(&nvm).unwrap();
            for name in ["codex", "claude", "agy"] {
                symlink(fixtures::OLD, system.join(name)).unwrap();
                symlink(fixtures::CURRENT, nvm.join(name)).unwrap();
            }
            let tools = Tools::find_in(vec![system, nvm.clone()], Some(&app), &[]).unwrap();
            assert_eq!(tools.fern, home.join("app/fern").canonicalize().unwrap());
            let workspace = home.join("project");
            fs::create_dir(&workspace).unwrap();
            for name in ["codex", "claude", "agy"] {
                assert!(tools.exe(name).is_none());
                let chosen =
                    tauri::async_runtime::block_on(tools.harness(name, "", &workspace)).unwrap();
                assert_eq!(chosen.exe, nvm.join(name));
                assert_eq!(env::split_paths(&chosen.path).next(), Some(nvm.clone()));
            }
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
            let find = || Tools::find_in(vec![bin.clone()], Some(&app), &blocked);
            let tools = find().unwrap();
            assert_eq!(tools.fern, sibling.canonicalize().unwrap());
            assert!(tools.path.is_empty());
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

            let dirs = vec![
                "".into(),
                "rel/bin".into(),
                link,
                blocked.clone(),
                bin.clone(),
                bin.clone(),
                local.clone(),
                cargo.clone(),
            ];
            let excluded = [blocked.canonicalize().unwrap()];
            let tools = Tools::find_in(dirs, None, &excluded).unwrap();
            let client =
                tauri::async_runtime::block_on(tools.harness("codex", "", &blocked)).unwrap();
            assert_eq!(client.exe, local.join("codex"));
            assert_eq!(tools.fern, cargo.join("fern"));
            assert_eq!(
                env::split_paths(&tools.path).collect::<Vec<_>>(),
                [bin, local, cargo]
            );
        });
    }

    #[test]
    fn missing_tools_are_named_and_path_wins_over_system() {
        fixture("path", |home| {
            let system = home.join("system");
            let find = || Tools::find_in(vec![home.to_owned(), system.clone()], None, &[]);
            assert!(find().err().unwrap().contains("fern"));
            executable(&home.join("codex"));
            assert!(find().err().unwrap().contains("fern"));
            executable(&system.join("codex"));
            executable(&system.join("fern"));
            let tools = find().unwrap();
            assert_eq!(env::split_paths(&tools.path).next().as_deref(), Some(home));
            assert_eq!(tools.fern, system.join("fern"));
        });
    }
}
