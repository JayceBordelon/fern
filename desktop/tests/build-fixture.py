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
home = work / "home"
home.mkdir()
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


if not args.native:
    for driver in ["codex", "claude", "agy"]:
        shutil.copyfile(desktop / "tests" / "stream-fixture.py", work / driver)
        (work / driver).chmod(0o700)
    # The offline bridge cannot read worktrees or load files.
    shutil.copyfile(desktop / "tests" / "pane.mjs", copy / "ui" / "viewer.js")
    shutil.copyfile(desktop / "tests" / "frame-probe.js", copy / "ui" / "probe.js")
    swap(copy / "ui" / "app.js", "const bridge = window.__TAURI__;",
         'import {probeBridge as bridge} from "./probe.js";')
    # Disable native client launches. Route each chat protocol to a private stand-in.
    swap(src / "main.rs", "            console::console_open,", "")
    # Stand-ins must never talk to the installed daemon or inspect configured MCP servers.
    swap(src / "history.rs", "const FIXTURE: bool = false;", "const FIXTURE: bool = true;")
    swap(src / "live.rs", "    fern::daemon_url()\n}", '    "http://127.0.0.1:1"\n}')
    quote = lambda path: json.dumps(str(path), ensure_ascii=False)
    swap(src / "diagnostics.rs", "fern::state_dir()", f"std::path::PathBuf::from({quote(home)})", expected=2)
    swap(src / "chat.rs", '"workspace":workspace', '"workspace":'+quote(home))
    fields = ",".join(f"{name}: Some({quote(work/name)}.into())" for name in ["codex","claude","agy"])
    swap(src / "chat.rs", "    wait_for_service(&tools, emit).await?;", "    let tools=Tools{"+fields+",..tools};")
if args.self_test:
    shutil.copyfile(desktop / "tests" / "webview.js", copy / "ui" / "webview.js")
    swap(copy / "ui/chat.js", "  const info=await invoke(\"chat_info\");",
         "  localStorage.removeItem(routeKey);\n  const info=await invoke(\"chat_info\");")
    swap(copy / "ui" / "index.html", "</head>", '<script type="module" src="./webview.js"></script>\n</head>')
    swap(src / "main.rs", "fn main() {", """#[tauri::command]
fn fixture_done(ok: bool, summary: String) {
    println!("WEBVIEW {summary}");
    std::process::exit(if ok { 0 } else { 1 });
}
fn main() {""")
    swap(src / "main.rs", "            render_failed,", "            fixture_done, render_failed,")
    swap(src / "main.rs", "            let window = app.config()", "            let mut window = app.config()")
    swap(src / "main.rs", "            let _view = WebviewWindowBuilder::from_config", """            if std::env::args_os().any(|s| s == "--narrow") {
                window.width = 620.;
                window.height = 540.;
            }
            let _view = WebviewWindowBuilder::from_config""")
    # macOS suspends animation frames when the benchmark is behind another window.
    swap(src / "main.rs", "            Ok(())", "            #[cfg(target_os = \"macos\")]\n            _view.set_always_on_top(true)?;\n            _view.set_focus()?;\n            Ok(())")

if args.visual:
    if not args.self_test or not mac:
        sys.exit("--visual needs --self-test on macOS")
    native = rust / "snapshot.o"
    subprocess.run(["/usr/bin/clang","-fobjc-arc","-fblocks","-c",str(desktop / "tests/snapshot.m"),
                    "-o",str(native)],check=True)
    swap(rust / "build.rs", "fn main() {", """fn main() {
    println!("cargo:rustc-link-arg={}/snapshot.o",env!("CARGO_MANIFEST_DIR"));""")
    swap(src / "main.rs", "fn main() {", (desktop / "tests/snapshot.rs").read_text()+"\nfn main() {")
    swap(src / "main.rs", "fixture_done, render_failed,", "fixture_snapshot, fixture_done, render_failed,")
    swap(copy / "ui/webview.js", "const visual=false;", "const visual=true;")

if args.native:
    main = src / "main.rs"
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
subprocess.run(command,cwd=rust,
               env={**os.environ,"CARGO_TARGET_DIR":str(target)},check=True)
app = work / (name+".app")
bin_dir = app / "Contents" / "MacOS" if mac else work / "bin"
bin_dir.mkdir(parents=True)
binary = bin_dir / "fern-desktop"
shutil.copy2(target / profile / "fern-desktop", binary)
if str(rust if args.native else work / "codex").encode() not in binary.read_bytes():
    sys.exit("Could not verify isolation of the compiled chat fixture.")
if not mac:
    shutil.copy2(work / "codex", bin_dir / "fern")
    print(binary)
    sys.exit(0)
stub = bin_dir / "fern"
if args.native:
    subprocess.run(command+["--bin","fern"],cwd=desktop.parent,
                   env={**os.environ,"CARGO_TARGET_DIR":str(target)},check=True)
    shutil.copy2(target / profile / "fern", stub)
else:
    # The fixture needs an executable sibling for discovery. Never copy a live CLI.
    subprocess.run(["/usr/bin/clang","-x","c","-","-o",str(stub)],
                   input=b"int main(void) { return 1; }",check=True)
subprocess.run(["codesign","--force","--sign","-","--timestamp=none",str(stub)],check=True)
(app / "Contents" / "Info.plist").write_bytes(plistlib.dumps({
    "CFBundleIdentifier":identifier, "CFBundleName":name, "CFBundlePackageType":"APPL",
    "CFBundleExecutable":"fern-desktop", "CFBundleVersion":"1", "NSHighResolutionCapable":True
}))
subprocess.run(["codesign","--force","--sign","-","--timestamp=none",str(app)],check=True)
print(app)
