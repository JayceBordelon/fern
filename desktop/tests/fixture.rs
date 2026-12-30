// Only the offline test bundle contains this. Every launch gets its own Heldout folder, ports and
// home, so its daemon finds only the stand-in clients and no other session.
const HOME: &str = "HELDOUT_WEBVIEW_TEST";

fn isolate() {
    use std::{env, fs, net::TcpListener, os::unix::process::CommandExt, process::Command};
    if env::var_os(HOME).is_some() {
        return;
    }
    // The path of a socket has to stay short.
    let home = std::path::PathBuf::from(format!("/tmp/heldout-webview-{}", std::process::id()));
    fs::create_dir(&home).unwrap();
    let home = home.canonicalize().unwrap();
    let site = home.join("site");
    fs::create_dir(home.join("other")).unwrap();
    fs::create_dir(&site).unwrap();
    // Asked about once a day, so it never reaches the network.
    let session = r#"{"email":"test@example.org","refresh_token":"r","checked_ms":4102444800000}"#;
    fs::write(home.join("session.json"), session).unwrap();
    fs::write(site.join("greeting.txt"), "Hello\n").unwrap();
    let git = ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false"];
    for args in [&["init", "-q"][..], &["add", "."], &["commit", "-qm", "First"]] {
        let git = Command::new("git").args(git).args(args).current_dir(&site).status();
        assert!(git.unwrap().success());
    }
    let free = [(); 2].map(|()| TcpListener::bind("127.0.0.1:0").unwrap());
    let [http, otlp] = free.map(|port| port.local_addr().unwrap().port().to_string());
    let mut command = Command::new(env::current_exe().unwrap());
    for (name, _) in env::vars_os() {
        let text = name.to_string_lossy();
        if ["HELDOUT_", "OTEL_", "GIT_", "CLAUDE", "NVM_"].iter().any(|own| text.starts_with(own)) {
            command.env_remove(name);
        }
    }
    let error = command
        .args(env::args_os().skip(1))
        .arg("--workspace")
        .arg(site)
        .env(HOME, &home)
        .env("HOME", &home)
        .env("HELDOUT_HOME", &home)
        .env("HELDOUT_WORKSPACE", home.join("workspace"))
        .env("HELDOUT_HTTP_PORT", http)
        .env("HELDOUT_OTLP_PORT", otlp)
        .exec();
    panic!("{error}");
}

fn clean_up() {
    let heldout = std::env::current_exe().unwrap().with_file_name("heldout");
    let _ = std::process::Command::new(heldout).args(["daemon", "stop"]).status();
    let _ = std::fs::remove_dir_all(std::env::var_os(HOME).unwrap());
}

/// Ends the daemon under the page. The app starts it again, unlike after `heldout daemon stop`.
#[tauri::command(async)]
fn fixture_end_daemon() -> bool {
    let engine = std::env::current_exe().unwrap().with_file_name("heldout");
    let own = format!("{} daemon", engine.display());
    let list = std::process::Command::new("ps").args(["-ww", "-axo", "pid=,args="]).output().unwrap().stdout;
    let list = String::from_utf8(list).unwrap();
    let Some(row) = list.lines().find(|row| row.ends_with(&own)) else { return false };
    let pid = row.split_whitespace().next().unwrap();
    std::process::Command::new("kill").arg(pid).status().unwrap().success()
}
