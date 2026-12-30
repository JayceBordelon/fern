//! Opens the folder of a chat or an agent in Zed, and a file at its line. Without Zed, the file manager
//! shows them.
use super::{Code, git::repository};
use crate::{
    chat::{Chat, reference::OPENER},
    paths,
};
use rustix::fs::{Access, access};
use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
};
use tauri::State;
use tokio::{fs::canonicalize, process::Command};

const MISSING: &str = "This file is gone or outside this project.";
const CLI: &str = "Contents/MacOS/cli";
type Result<T> = std::result::Result<T, String>;

/// What can open something on this computer.
struct Desk {
    mac: bool,
    /// The app on a Mac, and its command elsewhere.
    zed: Option<PathBuf>,
    manager: PathBuf,
    /// Zed starts language servers with it, and an app has a poorer one than a terminal.
    path: OsString,
}

/// What to open, with every link in its path resolved.
#[derive(Debug, PartialEq)]
struct Target {
    /// Zed has one window for each.
    folder: PathBuf,
    file: Option<PathBuf>,
}

fn zed(mac: bool, places: &[PathBuf]) -> Option<PathBuf> {
    let runs = |file: &Path| file.is_file() && access(file, Access::EXEC_OK).is_ok();
    if mac {
        let mut apps = places.iter().map(|place| place.join("Zed.app"));
        return apps.find(|app| runs(&app.join(CLI)));
    }
    let find = |name: &str, places: &mut dyn Iterator<Item = &PathBuf>| {
        places.map(|place| place.join(name)).find(|file| runs(file))
    };
    // The event daemon of ZFS is called zed too.
    let mut users = places.iter().filter(|place| !place.ends_with("sbin"));
    find("zeditor", &mut places.iter()).or_else(|| find("zed", &mut users))
}

impl Desk {
    fn find() -> Self {
        let mac = cfg!(target_os = "macos");
        let path = paths::find().map(|tools| tools.path).unwrap_or_default();
        let places: Vec<_> = if mac {
            let home = env::home_dir().map(|home| home.join("Applications"));
            [Some("/Applications".into()), home]
                .into_iter()
                .flatten()
                .collect()
        } else {
            env::split_paths(&path).collect()
        };
        let zed = zed(mac, &places);
        let manager = OPENER.into();
        Self {
            mac,
            zed,
            manager,
            path,
        }
    }

    /// The program to start and its arguments. Quietly, nothing takes the place of Zed.
    fn call(
        &self,
        Target { folder, file }: &Target,
        line: Option<u32>,
        quiet: bool,
    ) -> Option<(PathBuf, Vec<OsString>)> {
        let shown = file.as_ref().unwrap_or(folder);
        // Zed would add a folder inside of the project as another project.
        let zed = self.zed.as_ref();
        let Some(zed) = zed.filter(|_| file.as_ref().is_none_or(|file| file.is_file())) else {
            let args = match shown.parent() {
                _ if quiet => return None,
                _ if self.mac => vec!["-R".into(), shown.into()],
                Some(around) if !shown.is_dir() => vec![around.into()],
                _ => vec![shown.into()],
            };
            return Some((self.manager.clone(), args));
        };
        let Some(file) = file else {
            if !self.mac {
                return Some((zed.clone(), vec![folder.into()]));
            }
            // The command of Zed always takes the focus.
            let mut args: Vec<OsString> = vec!["-a".into(), zed.into(), folder.into()];
            if quiet {
                args.insert(0, "-g".into());
            }
            return Some((self.manager.clone(), args));
        };
        let mut place = file.clone().into_os_string();
        if let Some(line) = line {
            place.push(format!(":{line}"));
        }
        let program = if self.mac { zed.join(CLI) } else { zed.clone() };
        Some((program, vec![folder.into(), place]))
    }

    async fn open(&self, target: &Target, line: Option<u32>, quiet: bool) -> Result<()> {
        let Some((program, args)) = self.call(target, line, quiet) else {
            return Ok(());
        };
        let mut command = Command::new(program);
        command.args(args).stdin(Stdio::null());
        command.stdout(Stdio::null()).stderr(Stdio::null());
        if !self.path.is_empty() {
            command.env("PATH", &self.path);
        }
        match command.status().await {
            Ok(status) if status.success() => Ok(()),
            _ if self.zed.is_some() => Err("Could not open Zed.".into()),
            _ => Err("Could not open the file manager.".into()),
        }
    }
}

/// A path starts in the folder of its author. It can also lead into the folder of another agent of the
/// run, or to a file elsewhere in the repository.
async fn resolve(
    chat: &Chat,
    code: &Code,
    run: &str,
    author: &str,
    path: Option<&str>,
) -> Result<Target> {
    let mut folders = Vec::new();
    if let Some(folder) = chat.workspace(run).await? {
        folders.push(("lead".to_owned(), folder));
    }
    match code.places(run).await {
        Ok(places) => {
            let agents = places.as_object().into_iter().flatten();
            let agents = agents.filter(|(id, _)| *id != "lead");
            folders.extend(
                agents.filter_map(|(id, place)| Some((id.clone(), place["path"].as_str()?.into()))),
            );
        }
        Err(reason) if author != "lead" => return Err(reason.into()),
        Err(_) => {}
    }
    let own = folders.iter().find(|(id, _)| id == author);
    let (_, own) = own.ok_or(if author == "lead" {
        "This chat has no folder yet."
    } else {
        "This agent has no folder of its own."
    })?;
    let own = canonicalize(own).await.map_err(|_| {
        if author == "lead" {
            "The folder of this chat is gone."
        } else {
            "The folder of this agent is gone."
        }
    })?;
    let Some(path) = path else {
        let (folder, file) = (own, None);
        return Ok(Target { folder, file });
    };
    let file = canonicalize(own.join(path)).await.map_err(|_| MISSING)?;
    if !file.is_file() && !file.is_dir() {
        return Err(MISSING.into());
    }
    let around = folders
        .iter()
        .filter_map(|(_, dir)| dir.canonicalize().ok());
    let around = around.filter(|dir| file.starts_with(dir));
    let folder = match around.max_by_key(|dir| dir.components().count()) {
        Some(folder) => folder,
        None => {
            let root = repository(&own).await;
            root.filter(|root| file.starts_with(root)).ok_or(MISSING)?;
            own
        }
    };
    let file = (file != folder).then_some(file);
    Ok(Target { folder, file })
}

/// What the button in the window promises.
#[tauri::command]
pub async fn has_zed() -> bool {
    Desk::find().zed.is_some()
}

/// `quiet` leaves the focus to Heldout and does nothing without Zed.
#[tauri::command]
pub async fn open_in_zed(
    chat: State<'_, Chat>,
    code: State<'_, Code>,
    run: String,
    author: Option<String>,
    path: Option<String>,
    line: Option<u32>,
    quiet: bool,
) -> Result<()> {
    let author = author.as_deref().unwrap_or("lead");
    let target = resolve(&chat, &code, &run, author, path.as_deref()).await?;
    Desk::find().open(&target, line, quiet).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::{CLOSED, Shown};
    use serde_json::{Value, json};
    use std::{
        fs,
        io::{Read, Write},
        os::unix::{
            fs::{PermissionsExt, symlink},
            net::UnixListener,
        },
    };

    /// Says about every run that its checkouts are these.
    fn daemon(home: &Path, places: Value) {
        let socket = home.join("ipc/desktop.sock");
        fs::create_dir(home.join("ipc")).unwrap();
        fs::set_permissions(home.join("ipc"), fs::Permissions::from_mode(0o700)).unwrap();
        let listener = UnixListener::bind(&socket).unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        // SAFETY: cargo nextest gives each test a process of its own, and nothing else runs yet.
        unsafe { env::set_var("HELDOUT_HOME", home) };
        let reply = json!({"ok":true,"data":places}).to_string();
        std::thread::spawn(move || {
            for mut io in listener.incoming().flatten() {
                let mut size = [0; 4];
                io.read_exact(&mut size).unwrap();
                let mut request = vec![0; u32::from_be_bytes(size) as usize];
                io.read_exact(&mut request).unwrap();
                io.write_all(&(reply.len() as u32).to_be_bytes()).unwrap();
                io.write_all(reply.as_bytes()).unwrap();
            }
        });
    }

    async fn window(run: &str, workspace: Option<&Path>) -> (Chat, Code) {
        let (chat, code) = (Chat::default(), Code::default());
        let frame = json!({"type":"session","run":run,"workspace":workspace});
        *chat.shown.lock().await = Shown::of(&frame);
        code.show(run).await;
        (chat, code)
    }

    fn write(file: PathBuf) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "text").unwrap();
    }

    fn executable(file: &Path, text: &str) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn a_path_leads_to_the_folder_and_the_file_of_the_right_run_and_author() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().canonicalize().unwrap();
        let (web, w1, w2) = (dir.join("shop/web"), dir.join("runs/w1"), dir.join("w2"));
        for file in ["-n", "a b.rs", "src/a.rs", "../top.rs", "report #1.md"] {
            write(web.join(file));
        }
        for file in [w1.join("src/a.rs"), w1.join("-n"), dir.join("secret")] {
            write(file);
        }
        symlink(dir.join("secret"), web.join("escape")).unwrap();
        symlink(web.join("src/a.rs"), web.join("link")).unwrap();
        let git = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.join("shop"))
            .status();
        assert!(git.unwrap().success());
        daemon(
            &dir,
            json!({"lead":{"path":web},"w1":{"path":w1},"w2":{"path":w2}}),
        );

        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let (chat, code) = window("r", Some(&web)).await;
            let find = async |author: &str, path| resolve(&chat, &code, "r", author, path).await;
            for (author, folder) in [("lead", &web), ("w1", &w1)] {
                let (folder, file) = (folder.clone(), None);
                assert_eq!(find(author, None).await, Ok(Target { folder, file }));
            }
            let absolute = |file: PathBuf| file.to_str().unwrap().to_owned();
            let [other, own] = [&w1, &web].map(|folder| absolute(folder.join("-n")));
            for (author, path, folder, file) in [
                ("lead", "src/a.rs", &web, web.join("src/a.rs")),
                ("w1", "src/a.rs", &w1, w1.join("src/a.rs")),
                ("lead", "link", &web, web.join("src/a.rs")),
                ("lead", "-n", &web, web.join("-n")),
                ("w1", "-n", &w1, w1.join("-n")),
                ("lead", "a b.rs", &web, web.join("a b.rs")),
                ("lead", "report #1.md", &web, web.join("report #1.md")),
                ("lead", "src", &web, web.join("src")),
                ("lead", "../top.rs", &web, dir.join("shop/top.rs")),
                ("lead", &other, &w1, w1.join("-n")),
                ("lead", &own, &web, web.join("-n")),
            ] {
                let (folder, file) = (folder.clone(), Some(file));
                let found = find(author, Some(path)).await;
                assert_eq!(found, Ok(Target { folder, file }), "{author} {path}");
            }
            let whole = find("lead", Some(".")).await.unwrap();
            assert_eq!((whole.folder, whole.file), (web.clone(), None));

            let secret = absolute(dir.join("secret"));
            for path in ["gone.rs", "escape", "../../secret", &secret, "a\0b"] {
                let found = find("lead", Some(path)).await;
                assert_eq!(found, Err(MISSING.into()), "{path}");
            }
            for (author, reason) in [
                ("w2", "The folder of this agent is gone."),
                ("w9", "This agent has no folder of its own."),
            ] {
                assert_eq!(find(author, None).await, Err(reason.into()));
            }
            let other = resolve(&chat, &code, "other", "w1", None).await;
            assert_eq!(other, Err(CLOSED.into()));
            let (chat, code) = window("r", None).await;
            let none = resolve(&chat, &code, "r", "lead", None).await;
            assert_eq!(none, Err("This chat has no folder yet.".into()));
            let (chat, code) = window("r", Some(&dir.join("gone"))).await;
            let gone = resolve(&chat, &code, "r", "lead", None).await;
            assert_eq!(gone, Err("The folder of this chat is gone.".into()));
        });
    }

    #[test]
    fn zed_gets_one_argument_for_each_path_and_the_file_manager_opens_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().canonicalize().unwrap();
        for file in ["-n", "a b.command", "src/a.rs"] {
            write(dir.join(file));
        }
        let folder = dir.to_str().unwrap();
        let [dash, space, src] =
            ["-n", "a b.command", "src"].map(|name| format!("{folder}/{name}"));
        let line = format!("{space}:7");
        let call = |mac, zed: Option<&str>, name: Option<&str>, line, quiet| {
            let desk = Desk {
                mac,
                zed: zed.map(Into::into),
                manager: "open".into(),
                path: OsString::new(),
            };
            let target = Target {
                folder: dir.clone(),
                file: name.map(|name| dir.join(name)),
            };
            desk.call(&target, line, quiet).map(|(program, args)| {
                let args = args.into_iter().map(|arg| arg.into_string().unwrap());
                let program = program.into_os_string().into_string().unwrap();
                [vec![program], args.collect()].concat()
            })
        };
        let (app, cli) = ("/A/Zed.app", "/A/Zed.app/Contents/MacOS/cli");
        for (mac, zed, name, at, expected) in [
            (true, Some(app), None, None, vec!["open", "-a", app, folder]),
            (true, Some(app), Some("-n"), None, vec![cli, folder, &dash]),
            (
                true,
                Some(app),
                Some("a b.command"),
                Some(7),
                vec![cli, folder, &line],
            ),
            (true, Some(app), Some("src"), None, vec!["open", "-R", &src]),
            (true, None, None, None, vec!["open", "-R", folder]),
            (
                true,
                None,
                Some("a b.command"),
                Some(7),
                vec!["open", "-R", &space],
            ),
            (false, Some("zed"), None, None, vec!["zed", folder]),
            (
                false,
                Some("zed"),
                Some("a b.command"),
                Some(7),
                vec!["zed", folder, &line],
            ),
            (false, Some("zed"), Some("src"), None, vec!["open", &src]),
            (false, None, None, None, vec!["open", folder]),
            (false, None, Some("-n"), Some(7), vec!["open", folder]),
        ] {
            let found = call(mac, zed, name, at, false).unwrap();
            assert_eq!(found, expected, "{mac} {name:?}");
        }
        let quiet = call(true, Some(app), None, None, true).unwrap();
        assert_eq!(quiet, ["open", "-g", "-a", app, folder]);
        assert_eq!(
            call(false, Some("zed"), None, None, true).unwrap(),
            ["zed", folder]
        );
        assert_eq!(call(true, None, None, None, true), None);
        assert_eq!(call(false, None, None, None, true), None);
    }

    #[test]
    fn zed_is_found_where_each_system_keeps_it() {
        let dir = tempfile::tempdir().unwrap();
        let [first, second, sbin] = ["first", "second", "sbin"].map(|name| dir.path().join(name));
        let places = [sbin.clone(), first.clone(), second.clone()];
        write(first.join("Zed.app").join(CLI));
        write(first.join("zed"));
        executable(&sbin.join("zed"), "");
        assert_eq!((zed(true, &places), zed(false, &places)), (None, None));
        executable(&second.join("Zed.app").join(CLI), "");
        executable(&second.join("zed"), "");
        assert_eq!(zed(true, &places), Some(second.join("Zed.app")));
        assert_eq!(zed(false, &places), Some(second.join("zed")));
        executable(&second.join("zeditor"), "");
        assert_eq!(zed(false, &places), Some(second.join("zeditor")));
    }

    #[tokio::test]
    async fn a_stand_in_for_zed_gets_the_line_and_a_failure_is_said() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap().join("a project");
        write(folder.join("-n"));
        let (zed, said) = (dir.path().join("zed"), dir.path().join("said"));
        let script = |end: &str| {
            let text = "#!/bin/sh\nprintf '%s\\n' \"$PATH\" \"$@\" > \"$(dirname \"$0\")/said\"\n";
            executable(&zed, &format!("{text}{end}\n"));
        };
        let mut desk = Desk {
            mac: false,
            zed: Some(zed.clone()),
            manager: dir.path().join("none"),
            path: "/usr/bin:/bin".into(),
        };
        let target = Target {
            file: Some(folder.join("-n")),
            folder,
        };
        script("");
        assert_eq!(desk.open(&target, Some(3), false).await, Ok(()));
        let folder = target.folder.display();
        assert_eq!(
            fs::read_to_string(&said).unwrap(),
            format!("/usr/bin:/bin\n{folder}\n{folder}/-n:3\n")
        );
        script("exit 1");
        let failed = desk.open(&target, None, false).await;
        assert_eq!(failed, Err("Could not open Zed.".into()));
        desk.zed = None;
        let failed = desk.open(&target, None, false).await;
        assert_eq!(failed, Err("Could not open the file manager.".into()));
        assert_eq!(desk.open(&target, None, true).await, Ok(()));
    }
}
