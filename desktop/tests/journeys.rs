// What the self test needs outside the page: a closed window, a second launch, the exported file,
// the size of the terminal and a daemon that ends.
const STAGE: &str = "FERN_WEBVIEW_STAGE";
static REOPEN: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// What the page had found when its window closed.
#[tauri::command]
fn fixture_stage() -> Option<String> {
    std::env::var(STAGE).ok()
}

/// Closes the window, as a user does. The app ends with it and starts again.
#[tauri::command]
fn fixture_reopen(window: WebviewWindow, results: String) {
    *REOPEN.lock().unwrap() = Some(results);
    window.close().unwrap();
}

fn reopen() {
    use std::os::unix::process::CommandExt;
    if let Some(results) = REOPEN.lock().unwrap().take() {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        let error = command.args(std::env::args_os().skip(1)).env(STAGE, results).exec();
        panic!("{error}");
    }
}

/// Starts the app a second time, from another folder. That process ends at once.
#[tauri::command(async)]
fn fixture_launch(folder: String) -> bool {
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command.arg("--workspace").arg(fern::state_dir().join(folder));
    command.status().unwrap().success()
}

#[tauri::command]
fn fixture_exported() -> String {
    std::fs::read_to_string(fern::state_dir().join("export.jsonl")).unwrap()
}

/// The rows and columns that `fern pref` sees in its terminal.
#[tauri::command(async)]
fn fixture_terminal() -> Option<String> {
    let run = |command: &mut std::process::Command| String::from_utf8(command.output().unwrap().stdout).unwrap();
    let engine = std::env::current_exe().unwrap().with_file_name("fern");
    let own = format!("{} pref", engine.display());
    let list = run(std::process::Command::new("ps").args(["-ww", "-axo", "tty=,args="]));
    let tty = list.lines().find(|row| row.ends_with(&own))?.split_whitespace().next()?;
    let tty = std::fs::File::open(std::path::Path::new("/dev").join(tty)).ok()?;
    Some(run(std::process::Command::new("stty").arg("size").stdin(tty)).trim().to_owned())
}

/// Ends the daemon under the page. The app starts it again, unlike after `fern daemon stop`.
#[tauri::command(async)]
fn fixture_end_daemon() -> bool {
    let engine = std::env::current_exe().unwrap().with_file_name("fern");
    let own = format!("{} daemon", engine.display());
    let list = std::process::Command::new("ps").args(["-ww", "-axo", "pid=,args="]).output().unwrap().stdout;
    let list = String::from_utf8(list).unwrap();
    let Some(row) = list.lines().find(|row| row.ends_with(&own)) else { return false };
    let pid = row.split_whitespace().next().unwrap();
    std::process::Command::new("kill").arg(pid).status().unwrap().success()
}
