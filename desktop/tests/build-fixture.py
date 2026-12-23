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
parser.add_argument("--visual", action="store_true", help="Save snapshots of the isolated self-test on macOS")
parser.add_argument("--native", action="store_true", help="Build a live macOS test bundle for native.py")
args = parser.parse_args()
if args.native:
    if args.release or sys.platform != "darwin":
        sys.exit("The live test requires a macOS debug build.")
    args.self_test = args.visual = True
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
for folder in ["cli", "assets", "prompts", "defaults"]:
    (work / folder).symlink_to(desktop.parent / folder)
shutil.copytree(desktop / "ui", copy / "ui")
(copy / "node_modules").symlink_to(desktop / "node_modules")
shutil.copytree(desktop / "src-tauri" / "src", src)
for filename in ["Cargo.lock", "Cargo.toml", "build.rs", "tauri.conf.json"]:
    shutil.copy(desktop / "src-tauri" / filename, rust / filename)


def swap(path, before, after, expected=1):
    text = path.read_text()
    if text.count(before) != expected:
        sys.exit(f"Unexpected source in {path.name}. Stopping fixture build.")
    path.write_text(text.replace(before, after))


main = src / "main.rs"
if not args.native:
    clients = work / "clients"
    clients.mkdir()
    for driver in ["codex", "claude", "agy"]:
        shutil.copyfile(desktop.parent / "cli" / "tests" / "fixtures" / "stream-fixture.py", clients / driver)
        (clients / driver).chmod(0o700)
    # The stand-in clients work in no real files, so their reports have none to show.
    shutil.copyfile(desktop / "tests" / "pane.mjs", copy / "ui" / "viewer.js")
    shutil.copyfile(desktop / "tests" / "frame-probe.js", copy / "ui" / "probe.js")
    swap(copy / "ui" / "app.js", "const bridge = window.__TAURI__;",
         'import {probeBridge as bridge} from "./probe.js";')
    # Interactive clients never start. The app and its daemon find only the stand-ins.
    swap(main, "            console::console_open,", "")
    found = ",".join(json.dumps(str(path), ensure_ascii=False)+".into()" for path in [clients, "/usr/bin", "/bin"])
    swap(src / "paths.rs", "    find_in(dirs, &app, &excluded)", "    find_in(vec!["+found+"], &app, &[])")
    swap(main, "fn main() {", (desktop / "tests" / "fixture.rs").read_text()+"\nfn main() {\n    isolate();")
if args.self_test:
    shutil.copyfile(desktop / "tests" / "webview.js", copy / "ui" / "webview.js")
    # An earlier run left its settings in the webview.
    swap(copy / "ui/chat.js", "async function start(){\n", "async function start(){\n  localStorage.clear();\n")
    swap(copy / "ui" / "index.html", "</head>", '<script type="module" src="./webview.js"></script>\n</head>')
    swap(main, "fn main() {", """#[tauri::command]
fn fixture_done(ok: bool, summary: String) {
    println!("WEBVIEW {summary}");
    """ + ("" if args.native else "clean_up();") + """
    std::process::exit(if ok { 0 } else { 1 });
}
fn main() {""")
    swap(main, "            render_failed,", "            fixture_done, render_failed,")
    swap(main, "            let window = app.config()", "            let mut window = app.config()")
    swap(main, "            let view = WebviewWindowBuilder::from_config", """            if std::env::args_os().any(|s| s == "--narrow") {
                window.width = 620.;
                window.height = 540.;
            }
            let view = WebviewWindowBuilder::from_config""")
    # macOS suspends animation frames when the benchmark is behind another window.
    swap(main, "            only.listen(", "            #[cfg(target_os = \"macos\")]\n            view.set_always_on_top(true)?;\n            view.set_focus()?;\n            only.listen(")

if args.visual:
    if not args.self_test or not mac:
        sys.exit("--visual needs --self-test on macOS")
    native = rust / "snapshot.o"
    subprocess.run(["/usr/bin/clang","-fobjc-arc","-fblocks","-c",str(desktop / "tests/snapshot.m"),
                    "-o",str(native)],check=True)
    swap(rust / "build.rs", "fn main() {", """fn main() {
    println!("cargo:rustc-link-arg={}/snapshot.o",env!("CARGO_MANIFEST_DIR"));""")
    swap(main, "fn main() {", (desktop / "tests/snapshot.rs").read_text()+"\nfn main() {")
    swap(main, "fixture_done, render_failed,", "fixture_snapshot, fixture_done, render_failed,")
    swap(copy / "ui/webview.js", "const visual=false;", "const visual=true;")

if args.native:
    swap(main, "fn main() {", (desktop / "tests/native.rs").read_text()+"\nfn main() {\n    guard_native_test();")
    swap(main, "fixture_snapshot, fixture_done,", "native_event, fixture_snapshot, fixture_done,")
    swap(main, "fn fixture_done(ok:", "fn fixture_done(app: tauri::AppHandle, ok:")
    swap(main, "std::process::exit(if ok", "app.exit(if ok")
    swap(main, 'std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../visual")', "fern::state_dir()")
    swap(copy / "ui/webview.js", "try{await suite();}", (desktop / "tests/native.js").read_text()+
         "\ntry{await nativeSuite();}")

name = "Fern Native Test" if args.native else "Fern Chat Benchmark"
identifier = "com.fern-agent.chatbenchmark"
if args.native:
    identifier += ".native"
elif args.self_test:
    identifier += ".selftest"
config = rust / "tauri.conf.json"
data = json.loads(config.read_text())
data["identifier"] = identifier
data["app"]["windows"][0]["title"] = name
if args.self_test:
    data["app"]["windows"][0].update(resizable=False, maximizable=False)
config.write_text(json.dumps(data))
target = Path(os.environ.get("CARGO_TARGET_DIR", desktop / "src-tauri" / "target")).resolve()
profile = "release" if args.release else "debug"
command = ["cargo","build","--locked","--offline","-j2"]
if args.release:
    command.append("--release")
build = {**os.environ,"CARGO_TARGET_DIR":str(target)}
subprocess.run(command,cwd=rust,env=build,check=True)
subprocess.run(command+["--bin","fern"],cwd=desktop.parent,env=build,check=True)
app = work / (name+".app")
bin_dir = app / "Contents" / "MacOS" if mac else work / "bin"
bin_dir.mkdir(parents=True)
binary = bin_dir / "fern-desktop"
shutil.copy2(target / profile / "fern-desktop", binary)
if str(rust if args.native else clients).encode() not in binary.read_bytes():
    sys.exit("Could not verify isolation of the compiled chat fixture.")
engine = bin_dir / "fern"
shutil.copy2(target / profile / "fern", engine)
if not mac:
    print(binary)
    sys.exit(0)
subprocess.run(["codesign","--force","--sign","-","--timestamp=none",str(engine)],check=True)
(app / "Contents" / "Info.plist").write_bytes(plistlib.dumps({
    "CFBundleIdentifier":identifier, "CFBundleName":name, "CFBundlePackageType":"APPL",
    "CFBundleExecutable":"fern-desktop", "CFBundleVersion":"1", "NSHighResolutionCapable":True
}))
subprocess.run(["codesign","--force","--sign","-","--timestamp=none",str(app)],check=True)
print(app)
