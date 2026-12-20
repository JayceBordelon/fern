use std::{env, fs, process::Command};
fn main() {
    for path in [
        "../package.json",
        "../cli/draw",
        "../cli/pages.ts",
        "../cli/mcp.ts",
        "../cli/fern.ts",
        "../cli/status.ts",
        "../cli/workers.ts",
        "../cli/orchestrator.ts",
        "../cli/account.ts",
        "../cli/callback.ts",
        "../cli/models.json",
        "../cli/launch.ts",
        "../cli/router.ts",
        "../cli/failures.ts",
        "assets.ts",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    let pkg: serde_json::Value =
        serde_json::from_slice(&fs::read("../package.json").unwrap()).unwrap();
    println!(
        "cargo:rustc-env=FERN_VERSION={}",
        pkg["version"].as_str().unwrap()
    );
    let pinned = "../.tools/bun/bin/bun";
    let bun = if std::path::Path::new(pinned).is_file() {
        pinned
    } else {
        "bun"
    };
    let status = Command::new(bun)
        .arg("assets.ts")
        .arg(env::var_os("OUT_DIR").unwrap())
        .status()
        .expect("Run scripts/setup to prepare the asset compiler");
    assert!(status.success(), "Could not build Fern's assets");
}
