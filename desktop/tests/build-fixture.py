#!/usr/bin/env python3
"""Build an isolated macOS or Linux chat benchmark with offline providers by default."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--self-test", action="store_true", help="Run the webview checks at launch and exit")
parser.add_argument("--release", action="store_true")
args = parser.parse_args()
desktop = Path(__file__).resolve().parents[1]
mac = sys.platform == "darwin"
if not mac and not sys.platform.startswith("linux"):
    sys.exit("The desktop fixture requires macOS or Linux.")
dist = desktop / "dist"
dist.mkdir(exist_ok=True)
work = Path(tempfile.mkdtemp(dir=dist, prefix=".chat-test-"))
copy = work / "desktop"
rust = copy / "src-tauri"
src = rust / "src"
for folder in ["brand", "cli", "prompts", "defaults"]:
    (work / folder).symlink_to(desktop.parent / folder)
page = copy / "app" / "dist"
subprocess.run(["npm","run","build"],cwd=desktop / "app",stdout=sys.stderr,check=True)
shutil.copytree(desktop / "app" / "dist", page)
shutil.copytree(desktop / "src-tauri" / "src", src)
for filename in ["Cargo.lock", "Cargo.toml", "build.rs", "tauri.conf.json"]:
    shutil.copy(desktop / "src-tauri" / filename, rust / filename)


def swap(path, before, after, expected=1):
    text = path.read_text()
    if text.count(before) != expected:
        sys.exit(f"Unexpected source in {path.name}. Stopping fixture build.")
    path.write_text(text.replace(before, after))


main = src / "main.rs"
clients = work / "clients"
clients.mkdir()
for driver in ["codex", "claude", "agy"]:
    shutil.copyfile(desktop.parent / "cli" / "tests" / "fixtures" / "stream-fixture.py", clients / driver)
    (clients / driver).chmod(0o700)
# The app and its daemon find only the stand-ins.
found = ",".join(json.dumps(str(path), ensure_ascii=False)+".into()" for path in [clients, "/usr/bin", "/bin"])
swap(src / "paths.rs", "    find_in(dirs, &app, &excluded)", "    find_in(vec!["+found+"], &app, &[])")
# Nothing may open the real Zed or file manager. This one fails without a folder.
zed = clients / "zed"
zed.write_text('#!/bin/sh\ntest -d "$1"\n')
zed.chmod(0o700)
stand_in = json.dumps(str(zed), ensure_ascii=False)
swap(src / "code" / "zed.rs", "        let mac = cfg!(target_os = \"macos\");", "        let mac = false;")
swap(src / "code" / "zed.rs", "        let zed = zed(mac, &places);\n        let manager = OPENER.into();",
     f"        let _ = (zed(mac, &places), OPENER);\n        let (zed, manager) = (Some({stand_in}.into()), {stand_in}.into());")
swap(main, "fn main() {", (desktop / "tests" / "fixture.rs").read_text()+"\nfn main() {\n    isolate();")
if args.self_test:
    # The checks come first, because they clear what an earlier run left in the webview.
    shutil.copyfile(desktop / "tests" / "page.js", page / "page.js")
    swap(page / "index.html", '<script type="module"',
         '<script type="module" src="./page.js"></script>\n<script type="module"')
    swap(main, "fn main() {", """#[tauri::command]
fn fixture_done(ok: bool, summary: String) {
    println!("WEBVIEW {summary}");
    clean_up();
    std::process::exit(if ok { 0 } else { 1 });
}
fn main() {""")
    swap(main, "            render_failed,", "            fixture_end_daemon, fixture_done, render_failed,")
    swap(main, "    app.run(|_app, _event| {", """    app.run(|_app, _event| {
        if matches!(_event, tauri::RunEvent::Exit) {
            clean_up();
            println!("WEBVIEW closed before its checks ended");
            std::process::exit(1);
        }""")
    swap(main, "            let window = app.config()", "            let mut window = app.config()")
    swap(main, "            let view = WebviewWindowBuilder::from_config", """            if std::env::args_os().any(|s| s == "--narrow") {
                window.width = 620.;
                window.height = 540.;
            }
            let view = WebviewWindowBuilder::from_config""")
    if mac:
        # Nobody has to see this window. It stays beside the screen, takes no focus and has no icon in
        # the Dock. WebKit draws it as if it were in front, even while the screen is locked.
        swap(main, "            let view = WebviewWindowBuilder::from_config", """            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            (window.x, window.y, window.visible) = (Some(-20000.), Some(0.), false);
            let view = WebviewWindowBuilder::from_config""")
        swap(main, "            only.listen(", """            view.with_webview(|view| unsafe {
                use objc2::{msg_send, runtime::AnyObject};
                let page = &*view.inner().cast::<AnyObject>();
                let _: () = msg_send![page, _setWindowOcclusionDetectionEnabled: false];
                let window = &*view.ns_window().cast::<AnyObject>();
                let _: () = msg_send![window, orderBack: std::ptr::null::<AnyObject>()];
            })?;
            only.listen(""")
        # A second launch would take the focus.
        swap(main, "                let _ = view.set_focus();\n", "")
    else:
        swap(main, "            only.listen(", "            view.set_focus()?;\n            only.listen(")

name = "Heldout Chat Benchmark"
identifier = "app.heldout.chatbenchmark"
if args.self_test:
    identifier += ".selftest"
config = rust / "tauri.conf.json"
data = json.loads(config.read_text())
data["identifier"] = identifier
data["app"]["windows"][0]["title"] = name
if args.self_test:
    # WebKit would stop the timers of a page that nobody sees.
    data["app"]["windows"][0].update(resizable=False, maximizable=False, backgroundThrottling="disabled")
config.write_text(json.dumps(data))
target = Path(os.environ.get("CARGO_TARGET_DIR", desktop / "src-tauri" / "target")).resolve()
profile = "release" if args.release else "debug"
command = ["cargo","build","--locked","--offline","-j2"]
if args.release:
    command.append("--release")
build = {**os.environ,"CARGO_TARGET_DIR":str(target)}
subprocess.run(command,cwd=rust,env=build,check=True)
subprocess.run(command+["--bin","heldout"],cwd=desktop.parent,env=build,check=True)
app = work / (name+".app")
bin_dir = app / "Contents" / "MacOS" if mac else work / "bin"
bin_dir.mkdir(parents=True)
binary = bin_dir / "heldout-desktop"
shutil.copy2(target / profile / "heldout-desktop", binary)
if str(clients).encode() not in binary.read_bytes():
    sys.exit("Could not verify isolation of the compiled chat fixture.")
engine = bin_dir / "heldout"
shutil.copy2(target / profile / "heldout", engine)
if not mac:
    print(binary)
    sys.exit(0)
subprocess.run(["codesign","--force","--sign","-","--timestamp=none",str(engine)],check=True)
(app / "Contents" / "Info.plist").write_bytes(plistlib.dumps({
    "CFBundleIdentifier":identifier, "CFBundleName":name, "CFBundlePackageType":"APPL",
    "CFBundleExecutable":"heldout-desktop", "CFBundleVersion":"1", "NSHighResolutionCapable":True
}))
subprocess.run(["codesign","--force","--sign","-","--timestamp=none",str(app)],check=True)
print(app)
