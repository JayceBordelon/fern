use regex::Regex;
use serde_json::Value;
use std::{fs, path::Path, process::Command};

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
}

#[test]
fn desktop_metadata_matches_the_bundled_engine() {
    let desktop = root().join("desktop/src-tauri");
    let manifest = fs::read_to_string(desktop.join("Cargo.toml")).unwrap();
    let package: toml::Value = toml::from_str(&manifest).unwrap();
    let config: Value =
        serde_json::from_slice(&fs::read(desktop.join("tauri.conf.json")).unwrap()).unwrap();
    let version = env!("CARGO_PKG_VERSION");
    assert_eq!(package["package"]["version"].as_str(), Some(version));
    assert_eq!(config["version"], version);
}

#[test]
fn sign_in_pages_point_to_the_app_and_stay_self_contained() {
    let page = |name: &str| fs::read_to_string(root().join("cli/assets").join(name)).unwrap();
    let (done, error) = (page("signed-in.html"), page("error.html"));
    let privacy = "https://heldout.app/privacy";
    assert_eq!(done.matches(privacy).count(), 1);
    // The content security policy allows no files, images, fonts or scripts, so nothing may load.
    let outside =
        Regex::new(r"https?://|<link|<img|<script|<form|src=|url\(|@import|@font-face").unwrap();
    // People sign in from the app, so the pages never send them to a terminal.
    let terminal = Regex::new(r"(?i)heldout (?:login|logout)|terminal|command line").unwrap();
    for (name, html) in [("signed-in", &done), ("error", &error)] {
        assert!(
            !outside.is_match(&html.replace(privacy, "")),
            "{name} loads something"
        );
        assert!(!terminal.is_match(html), "{name} mentions a terminal");
    }
    assert!(error.contains("Go back to Heldout and try again."));
    // The words stay few.
    let words = |html: &str, from: &str| {
        let start = html.find(from).unwrap();
        let end = html[start..]
            .find("</section>")
            .map_or(html.len(), |n| start + n);
        let text = Regex::new(r"<[^>]*>")
            .unwrap()
            .replace_all(&html[start..end], " ");
        text.split_whitespace().count()
    };
    assert!(words(&done, "<section") <= 15);
    assert!(words(&error, "<section") <= 15);
    // Both pages carry the same colors, those of the app, and its logo.
    let tokens = |html: &str| {
        let start = html.find("/* tokens:").unwrap();
        html[start..html.find("/* end tokens */").unwrap()].to_owned()
    };
    assert_eq!(tokens(&done), tokens(&error));
    let read = |path: &str| fs::read_to_string(root().join(path)).unwrap();
    let theme = read("desktop/app/src/tokens.css");
    for line in tokens(&done).lines().filter(|line| line.contains("  --")) {
        assert!(theme.contains(line), "{line}");
    }
    let logo = read("brand/square/name-on-dark.svg");
    let logo = &logo[logo.find("<path").unwrap()..logo.find("</svg>").unwrap()];
    assert!(done.contains(logo) && error.contains(logo));
}

#[test]
fn source_and_release_are_self_contained() {
    let root = root();
    assert!(
        fs::read_to_string(root.join("CHANGELOG.md"))
            .unwrap()
            .contains(&format!("## [{}]", env!("CARGO_PKG_VERSION")))
    );
    for page in [
        "site/index.html",
        "site/404.html",
        "cli/assets/signed-in.html",
        "cli/assets/error.html",
    ] {
        let html = fs::read_to_string(root.join(page)).unwrap();
        assert!(
            html.contains("<title>") && html.contains("</html>"),
            "{page}"
        );
    }
    // A source archive has no index to scan.
    if !root.join(".git").exists() {
        return;
    }
    let listing = Command::new("git")
        .current_dir(root)
        .args(["ls-files", "-z"])
        .output()
        .unwrap();
    assert!(listing.status.success());
    let owner = ["Jayce", "Bordelon"];
    let id = ["8986", "7744"].join("");
    let banned = Regex::new(r"/(?:Users|home)/[a-z]|[A-Z]:\\Users\\|@users\.noreply").unwrap();
    for file in std::str::from_utf8(&listing.stdout)
        .unwrap()
        .split_terminator('\0')
    {
        let path = root.join(file);
        if !path.is_file() {
            continue;
        }
        if file.starts_with("cli/") || file.starts_with("scripts/") {
            assert!(
                !matches!(
                    path.extension().and_then(|s| s.to_str()),
                    Some("ts" | "tsx" | "js" | "mjs" | "cjs")
                ),
                "{file}"
            );
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        assert!(
            !banned.is_match(&text)
                && !text.contains(&id)
                && !text.contains(&owner.concat().to_lowercase()),
            "{file}"
        );
        assert!(
            ["LICENSE", "docs/privacy.md"].contains(&file) || !text.contains(&owner.join(" ")),
            "{file}"
        );
    }
}

#[test]
fn guide_models_are_available_and_not_injected_into_the_prompt() {
    let catalog: Value = serde_json::from_str(include_str!("../models.json")).unwrap();
    let guide: Value =
        serde_json::from_str(include_str!("../../prompts/routing-guide.json")).unwrap();
    let prompt = include_str!("../../prompts/driver.txt");
    assert!(prompt.contains("Read routing_guide before you first queue"));
    let picks = guide["rows"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|r| ["first", "alternative", "everyday"].map(|key| r[key].as_str().unwrap()));
    for pick in picks.chain(
        guide["otherUses"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str),
    ) {
        assert!(
            catalog["routes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == pick && r["available"] != false),
            "{pick}"
        );
        assert!(!prompt.contains(pick));
    }
}

#[test]
fn daemon_only_binds_ipv4_loopback() {
    let source = include_str!("../src/daemon.rs");
    let production = source
        .split("pub async fn run()")
        .nth(1)
        .unwrap()
        .split("async fn serve(")
        .next()
        .unwrap();
    assert_eq!(production.matches("TcpListener::bind(").count(), 2);
    for port in ["crate::ports().logs", "crate::ports().http"] {
        assert!(production.contains(&format!("TcpListener::bind((\"127.0.0.1\", {port}))")));
    }
}
