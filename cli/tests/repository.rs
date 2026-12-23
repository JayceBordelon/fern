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
    let (consent, error) = (page("consent.html"), page("error.html"));
    assert_eq!(consent.matches("FERN_CALLBACK_STATE").count(), 1);
    assert_eq!(consent.matches("FERN_SHARE_CHECKED").count(), 1);
    assert!(!error.contains("FERN_CALLBACK_STATE") && !error.contains("FERN_SHARE_CHECKED"));
    assert!(consent.contains("/auth/consent"));
    // Sharing starts off: only the daemon adds `checked`, for a choice saved on this machine.
    assert!(
        !Regex::new(r"<input[^>]*\bchecked")
            .unwrap()
            .is_match(&consent)
    );
    // The content security policy allows no files, images or fonts, so nothing may load.
    let outside = Regex::new(r"https?://|<link|<img|src=|url\(|@import|@font-face").unwrap();
    // People sign in from the app, so the pages never send them to a terminal.
    let terminal = Regex::new(r"(?i)fern (?:login|logout)|terminal|command line").unwrap();
    for (name, html) in [("consent", &consent), ("error", &error)] {
        assert!(!outside.is_match(html), "{name} loads something");
        assert!(!terminal.is_match(html), "{name} mentions a terminal");
        assert!(
            html.contains("Settings") && html.contains("Advanced"),
            "{name}"
        );
    }
    // Every kind of data that is sent stays visible in the rows, with its size and keep time.
    for fact in [
        "Self-improving mode",
        "Fern learns from failures and skips models that failed at similar tasks.",
        "Leave it off if you just want the Orchestrator.",
        "Task and prompt",
        "Error and recent steps",
        "Model and settings",
        "Repo link and commits, or up to 64 KB of output and changes",
        "Saved in your account only, for 180 days",
    ] {
        assert!(consent.contains(fact), "{fact}");
    }
    // The words stay few: about 65 on the consent step and about 15 on the others.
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
    assert!(words(&consent, "<section id=\"step-consent\"") <= 67);
    assert!(words(&consent, "<section id=\"step-done\"") <= 15);
    assert!(words(&consent, "<section id=\"step-error\"") <= 15);
    assert!(words(&error, "<section") <= 15);
    // Both pages carry one palette block and one light theme rule.
    let tokens = |html: &str| {
        let start = html.find("/* tokens:").unwrap();
        html[start..html.find("/* end tokens */").unwrap()].to_owned()
    };
    assert_eq!(tokens(&consent), tokens(&error));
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
        "cli/assets/consent.html",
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
        if !path.is_file() || file.starts_with("assets/png/") {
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
            file == "LICENSE" || !text.contains(&owner.join(" ")),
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
    assert!(prompt.contains("Optionally consult routing_guide"));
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
