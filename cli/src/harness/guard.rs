//! Puts refusals in the place of `pkill` and `killall` in the shells of an agent. A login shell
//! rebuilds PATH, so zsh and bash read a file that puts the guard first once their own files are done.
//! Claude Code sets PATH once more before each command and has a file of its own for what follows.
use super::*;
use std::ffi::OsString;

const REFUSE: &str = include_str!("../../assets/guard/refuse.sh");
const ZSH: &str = include_str!("../../assets/guard/zsh");
const BASH: &str = include_str!("../../assets/guard/bash");
const CLAUDE: &str = include_str!("../../assets/guard/claude");
const FILES: &[(&str, &str)] = &[
    ("bin/pkill", REFUSE),
    ("bin/killall", REFUSE),
    (".zshenv", ZSH),
    (".zprofile", ZSH),
    (".zshrc", ZSH),
    (".zlogin", ZSH),
    ("bash", BASH),
    ("claude", CLAUDE),
];
/// What names a startup file, where the user's own value waits for ours, and ours in the guard.
const STARTUP: [(&str, &str, &str); 3] = [
    ("ZDOTDIR", "HELDOUT_ZDOTDIR", ""),
    ("BASH_ENV", "HELDOUT_BASH_ENV", "bash"),
    ("CLAUDE_ENV_FILE", "HELDOUT_CLAUDE_ENV_FILE", "claude"),
];

/// Writes what is missing or from another version. A rename keeps it whole for running agents.
fn install(dir: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(dir.join("bin"))?;
    for (name, text) in FILES {
        let path = dir.join(name);
        if is_executable(&path) && fs::read(&path).is_ok_and(|old| old == text.as_bytes()) {
            continue;
        }
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(text.as_bytes())?;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))?;
        file.persist(path)?;
    }
    Ok(())
}

/// Guards one client and what it starts. The files of the user's shell still run. `shared` is a
/// folder that the client's own sandbox can read, if that leaves out Heldout's.
pub(super) fn apply(command: &mut Command, shared: Option<&Path>) -> Result<()> {
    let dir = shared
        .map_or_else(crate::state_dir, Path::to_owned)
        .join("guard");
    install(&dir).context("heldout: could not write the guard against pattern kills")?;
    for (name, kept, file) in STARTUP {
        // Under another agent the variable already names a guard.
        let own = env::var_os(kept).or_else(|| env::var_os(name));
        let ours = if file.is_empty() {
            dir.clone()
        } else {
            dir.join(file)
        };
        command.env(kept, own.unwrap_or_default()).env(name, ours);
    }
    Ok(())
}

/// Undoes the guard in this process, for a daemon that an agent's shell started.
///
/// # Safety
/// No other thread may run.
pub(crate) unsafe fn leave() -> Result<()> {
    let (Some(dir), Some(_)) = (env::var_os("ZDOTDIR"), env::var_os("HELDOUT_ZDOTDIR")) else {
        return Ok(());
    };
    let bin = Path::new(&dir).join("bin");
    let path = env::var_os("PATH").unwrap_or_default();
    let path = env::join_paths(env::split_paths(&path).filter(|p| *p != bin))?;
    let set = |name: &str, value: OsString| unsafe {
        match value.is_empty() {
            true => env::remove_var(name),
            false => env::set_var(name, value),
        }
    };
    set("PATH", path);
    for (name, kept, _) in STARTUP {
        if let Some(own) = env::var_os(kept) {
            set(name, own);
            set(kept, OsString::new());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command as Shell, Output};

    /// Calls a program only if it is ours or the stand-in, so no failure here can reach the real one.
    const CALL: &str = r#"for name in pkill killall; do
    found=$(/usr/bin/which "$name")
    case $found in
        "$ZDOTDIR"/bin/*|"$STANDIN"/*) "$name" -f heldout-no-such-program; echo "$name $?" ;;
        *) echo "$name would be $found" ;;
    esac
done
echo "profile $PROFILE""#;

    /// A home whose profiles put the stand-ins and the system's programs first on PATH.
    fn home() -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("bin");
        fs::create_dir(&bin).unwrap();
        for name in ["pkill", "killall"] {
            let file = bin.join(name);
            fs::write(&file, "#!/bin/sh\necho \"$0\" >> \"$STANDIN/called\"\n").unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        for name in [".zshenv", ".zprofile", ".zlogin", ".bash_profile"] {
            let text = format!("export PATH=$STANDIN:/usr/bin:$PATH PROFILE=$PROFILE{name}\n");
            fs::write(home.path().join(name), text).unwrap();
        }
        home
    }

    /// The command Heldout starts an agent with. The client is beside the stand-ins, so they come
    /// before the system's programs on PATH.
    fn agent(harness: &str, home: &Path) -> Prepared {
        let exe = home.join("bin").join(harness);
        worker_at(&exe, harness, "r1", "w1", "m", "low", "task", None, true).unwrap()
    }

    fn run(shell: &[&str], script: &str, agent: Option<&Prepared>, home: &Path) -> Output {
        let standin = home.join("bin");
        let mut command = Shell::new(shell[0]);
        command.args(&shell[1..]).arg(script).env_clear();
        let path = env::join_paths([&standin, Path::new("/usr/bin"), Path::new("/bin")]).unwrap();
        command.env("PATH", path).env("ZDOTDIR", home);
        for (name, value) in agent.iter().flat_map(|agent| agent.cmd.as_std().get_envs()) {
            if let Some(value) = value {
                command.env(name, value);
            }
        }
        command.env("HOME", home).env("HELDOUT_ZDOTDIR", "");
        command.env("STANDIN", standin).stdin(Stdio::null());
        command.output().unwrap()
    }

    fn shells() -> Vec<[&'static str; 2]> {
        let all = [
            ["/bin/zsh", "-c"],
            ["/bin/zsh", "-lc"],
            ["/bin/bash", "-c"],
            ["/bin/bash", "-lc"],
        ];
        let there = |[shell, _]: &[&str; 2]| Path::new(shell).exists();
        all.into_iter().filter(there).collect()
    }

    #[test]
    fn a_shell_of_an_agent_refuses_pkill_and_killall_whatever_the_profile_does_to_path() {
        let home = home();
        let called = home.path().join("bin/called");
        for harness in ["claude", "codex", "agy"] {
            let agent = agent(harness, home.path());
            for shell in shells() {
                let nested = format!("{} {} '{CALL}'", shell[0], shell[1]);
                let script = format!("/bin/sh -c '{CALL}'");
                // Claude Code sets the PATH it saved, then runs its file, then the command.
                let saved = "export PATH=$STANDIN:/usr/bin:/bin";
                let claude = format!("{saved}; . \"$CLAUDE_ENV_FILE\"; {CALL}");
                for script in [CALL, &nested, &script, &claude] {
                    let out = run(&shell, script, Some(&agent), home.path());
                    let case = format!("{harness} {shell:?}: {out:?}");
                    let printed = String::from_utf8_lossy(&out.stdout);
                    assert!(printed.starts_with("pkill 126\nkillall 126\n"), "{case}");
                    let told = String::from_utf8_lossy(&out.stderr);
                    for name in ["pkill", "killall"] {
                        assert!(
                            told.contains(&format!("heldout: {name} did not run")),
                            "{case}"
                        );
                    }
                    assert!(told.contains("Save the PID") && told.contains("kill with that PID"));
                    // The user's own files still ran.
                    let profile = match shell {
                        ["/bin/zsh", "-lc"] => ".zshenv.zprofile.zlogin",
                        ["/bin/zsh", _] => ".zshenv",
                        ["/bin/bash", "-lc"] => ".bash_profile",
                        _ => "",
                    };
                    assert!(printed.contains(&format!("profile {profile}")), "{case}");
                    assert!(!called.exists(), "{case}");
                }
            }
        }
        // Without the guard the same script does reach the stand-in.
        let out = run(&["/bin/sh", "-c"], CALL, None, home.path());
        assert!(out.stdout.starts_with(b"pkill 0\nkillall 0\n"), "{out:?}");
        assert_eq!(fs::read_to_string(called).unwrap().lines().count(), 2);
    }

    #[test]
    fn a_shell_of_an_agent_still_ends_what_it_started_by_pid() {
        let home = home();
        let agent = agent("claude", home.path());
        for shell in shells() {
            let script = "/bin/sleep 20 & kill $!; wait $!; echo $?";
            let out = run(&shell, script, Some(&agent), home.path());
            // 128 and SIGTERM.
            assert_eq!(out.stdout, b"143\n", "{shell:?}: {out:?}");
        }
    }

    #[test]
    fn a_daemon_that_an_agent_started_gets_the_users_own_shell_back() {
        assert!(
            env::var("NEXTEST_EXECUTION_MODE").is_ok_and(|mode| mode == "process-per-test"),
            "Run cargo nextest. This test changes its environment."
        );
        let ours = STARTUP.map(|(name, kept, _)| [name, kept]);
        let names = [&["PATH"], ours.as_flattened()].concat();
        // SAFETY: nothing else reads the environment while this test runs in its own process.
        let set = |name: &str, value: Option<&OsStr>| unsafe {
            match value {
                Some(value) => env::set_var(name, value),
                None => env::remove_var(name),
            }
        };
        for own in [None, Some(OsStr::new("/of/the/user"))] {
            let path = Some(OsStr::new("/bin:/usr/bin"));
            let before = [path, own, None, own, None, own, None];
            names
                .iter()
                .zip(before)
                .for_each(|(name, value)| set(name, value));
            let mut command = Command::new("client");
            apply(&mut command, None).unwrap();
            for (name, value) in command.as_std().get_envs() {
                set(name.to_str().unwrap(), value);
            }
            // What the file of the shell does.
            let guard = PathBuf::from(env::var_os("ZDOTDIR").unwrap());
            let path = [guard.join("bin"), "/bin".into(), "/usr/bin".into()];
            set("PATH", Some(&env::join_paths(path).unwrap()));
            // An agent of an agent keeps what is the user's.
            apply(&mut command, None).unwrap();
            let kept = command
                .as_std()
                .get_envs()
                .find(|(name, _)| *name == "HELDOUT_ZDOTDIR");
            assert_eq!(kept.unwrap().1, Some(own.unwrap_or_default()));
            unsafe { leave().unwrap() };
            for (name, value) in names.iter().zip(before) {
                assert_eq!(env::var_os(name).as_deref(), value, "{name}");
            }
        }
    }
}
