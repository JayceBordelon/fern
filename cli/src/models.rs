//! Compare the official harness pages with Fern's routes and known model ids.
use anyhow::{Context, Result, ensure};
use futures_util::future::join_all;
use html5gum::{DefaultEmitter, Token, Tokenizer};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, Write},
    sync::LazyLock,
    time::Duration,
};
use tokio::time::{Instant, timeout_at};

const CATALOG_JSON: &str = include_str!("../models.json");
const TIMEOUT: Duration = Duration::from_secs(6);
pub const USAGE: &str = "Usage: fern models check

List new model ids and their harness pages. Stay silent when the catalog covers them all.
If a page cannot be read, print partial results and exit with an error.";

// Match whole tokens, including the optional host. Gemini names can omit the version.
static MODEL_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x) ^ (?:agy:)? (?:
            claude-(?:[a-z]+-)?[0-9]+(?:[.-][0-9]+)*(?:-[a-z]+(?:-[0-9]+)?)?
            | gpt-[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9]+)*
            | gemini-(?:[0-9]+(?:\.[0-9]+)?-)?[a-z]+(?:-[a-z0-9]+)*
        ) $",
    )
    .unwrap()
});

pub async fn check() -> Result<()> {
    fern::router::check_catalog()?;
    let catalog: Value = serde_json::from_str(CATALOG_JSON).context("cli/models.json")?;
    check_sources(&catalog, TIMEOUT, io::stdout(), io::stderr()).await
}

async fn check_sources(
    catalog: &Value,
    timeout: Duration,
    mut out: impl Write,
    mut errors: impl Write,
) -> Result<()> {
    let urls = harness_urls(catalog)?;
    let client = reqwest::Client::builder().build()?;
    let deadline = Instant::now() + timeout;
    // Start every request together, then report results in catalog order.
    let requests = urls.iter().map(|url| async {
        timeout_at(deadline, fetch(&client, url))
            .await
            .context("timed out")?
    });
    let mut pages = Vec::new();
    for (url, result) in urls.iter().zip(join_all(requests).await) {
        match result {
            Ok(ids) => pages.push((url.clone(), ids)),
            Err(err) => writeln!(errors, "  could not read {url}: {err:#}")?,
        }
    }
    let total = urls.len();
    let failed = total - pages.len();
    write!(out, "{}", render(&missing(catalog, &pages)))?;
    ensure!(
        failed == 0,
        "{failed} of {total} harness sources could not be read."
    );
    Ok(())
}

fn harness_urls(catalog: &Value) -> Result<Vec<String>> {
    catalog["sources"]["harnesses"]
        .as_array()
        .filter(|urls| !urls.is_empty())
        .context("cli/models.json needs at least one URL in sources.harnesses")?
        .iter()
        .map(|url| {
            url.as_str()
                .map(str::to_owned)
                .context("sources.harnesses holds a value that is not a URL")
        })
        .collect()
}

async fn fetch(client: &reqwest::Client, url: &str) -> Result<HashSet<String>> {
    let response = client.get(url).send().await?;
    let status = response.status();
    ensure!(
        status.is_success() && status != reqwest::StatusCode::NO_CONTENT,
        "HTTP {status}"
    );
    let ids = model_ids(url, &response.text().await?);
    ensure!(!ids.is_empty(), "no model ids in the page text");
    Ok(ids)
}

fn hides_text(tag: &html5gum::StartTag<()>) -> bool {
    match tag.name.as_slice() {
        b"head" | b"script" | b"style" | b"noscript" | b"template" | b"title" | b"svg" => true,
        // A hidden void element has no closing tag and cannot hide subsequent text.
        b"area" | b"base" | b"br" | b"col" | b"embed" | b"hr" | b"img" | b"input" | b"link"
        | b"meta" | b"source" | b"track" | b"wbr" => false,
        _ => tag.attributes.contains_key(b"hidden".as_slice()),
    }
}

fn visible_text(html: &str) -> String {
    let mut emitter = DefaultEmitter::default();
    emitter.naively_switch_states(true);
    let mut hidden = Vec::new();
    let mut text = String::new();
    for token in Tokenizer::new_with_emitter(html, emitter).flatten() {
        match token {
            Token::StartTag(tag)
                if !tag.self_closing && (hidden.last() == Some(&tag.name) || hides_text(&tag)) =>
            {
                hidden.push(tag.name)
            }
            Token::EndTag(tag) if hidden.last() == Some(&tag.name) => {
                hidden.pop();
            }
            Token::String(s) if hidden.is_empty() => text.push_str(&String::from_utf8_lossy(&s)),
            // Syntax highlighting can split a single id across spans.
            Token::StartTag(tag) if tag.name != b"span" => text.push(' '),
            Token::EndTag(tag) if tag.name != b"span" => text.push(' '),
            _ => {}
        }
    }
    text
}

fn model_ids(url: &str, html: &str) -> HashSet<String> {
    // Antigravity's CLI table spells hosted ids as claude-opus-5-5-<level>.
    let hosted = url.starts_with("https://antigravity.google/");
    let text = if hosted {
        visible_text(&html.replace("-<level>", ""))
    } else {
        visible_text(html)
    };
    let mut ids = HashSet::new();
    for word in
        text.split(|c: char| !c.is_alphanumeric() && !matches!(c, '.' | '-' | '_' | '/' | ':'))
    {
        let id = word.trim_end_matches(['.', ':']);
        // Antigravity also accepts the effort as a suffix on the model id.
        let id = match id.rsplit_once('-') {
            Some((model, "low" | "medium" | "high" | "xhigh" | "max"))
                if hosted || model.starts_with("agy:") =>
            {
                model
            }
            _ => id,
        };
        if !MODEL_ID.is_match(id) {
            continue;
        }
        let bare = id.strip_prefix("agy:").unwrap_or(id);
        if bare.starts_with("claude-code-")
            || bare.starts_with("claude-desktop-")
            || matches!(bare, "gemini-weekly" | "gemini-cli")
        {
            continue;
        }
        ids.insert(if hosted && id.starts_with("claude-") {
            format!("agy:{id}")
        } else {
            id.to_owned()
        });
    }
    ids
}

/// Model ids on each page that the catalog does not list, with the URLs they came from.
fn missing(catalog: &Value, pages: &[(String, HashSet<String>)]) -> BTreeMap<String, Vec<String>> {
    let routes: HashSet<&str> = catalog["routes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|route| route["id"].as_str())
        .collect();
    let known = &catalog["sources"]["known"];
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (url, ids) in pages {
        for id in ids {
            if routes.contains(id.as_str()) || known.get(id).is_some() {
                continue;
            }
            let urls = found.entry(id.to_owned()).or_default();
            if !urls.contains(url) {
                urls.push(url.clone());
            }
        }
    }
    found
}

fn render(missing: &BTreeMap<String, Vec<String>>) -> String {
    let mut out = String::new();
    for (id, urls) in missing {
        out += &format!("{id}\n");
        for url in urls {
            out += &format!("  {url}\n");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, http::StatusCode, response::Redirect, routing::get};
    use std::process::ExitCode;

    const ANTHROPIC: &str = "https://code.claude.com/docs/en/model-config.md";
    const OPENAI: &str = "https://developers.openai.com/codex/models/";
    const ANTIGRAVITY: &str = "https://antigravity.google/docs/business/models.md";

    fn catalog() -> Value {
        serde_json::from_str(CATALOG_JSON).unwrap()
    }

    fn page(url: &str, html: &str) -> (String, HashSet<String>) {
        (url.to_owned(), model_ids(url, html))
    }

    fn fixture_pages() -> Vec<(String, HashSet<String>)> {
        vec![
            page(
                ANTHROPIC,
                include_str!("../tests/fixtures/models/anthropic.html"),
            ),
            page(OPENAI, include_str!("../tests/fixtures/models/openai.html")),
        ]
    }

    #[test]
    fn reports_only_ids_the_catalog_lacks() {
        let found = missing(&catalog(), &fixture_pages());
        let ids: Vec<_> = found.keys().map(String::as_str).collect();
        assert_eq!(ids, ["claude-fixture-9-0", "gpt-6.4-fixture"]);
    }

    #[test]
    fn each_missing_id_lists_its_pages() {
        let found = missing(&catalog(), &fixture_pages());
        assert_eq!(found["claude-fixture-9-0"], [ANTHROPIC]);
        assert_eq!(found["gpt-6.4-fixture"], [OPENAI]);
    }

    #[test]
    fn product_names_and_partial_words_are_not_model_ids() {
        for word in [
            "claude-code",
            "claude-desktop",
            "myclaude-fixture-1",
            "xgpt-5",
            "claude-code-2.1.354",
            "gpt-6.4_telemetry",
            "gpt-6.4Beta",
        ] {
            assert!(model_ids(ANTHROPIC, word).is_empty(), "{word}");
        }
    }

    #[test]
    fn asset_paths_are_not_ids() {
        for path in ["gpt-6.3-astra.svg", "/images/gpt-6.4", "gpt-6.4/logo.png"] {
            assert!(model_ids(OPENAI, path).is_empty(), "{path}");
        }
    }

    #[test]
    fn quota_buckets_are_not_ids() {
        assert!(model_ids(ANTIGRAVITY, "gemini-5h gemini-weekly").is_empty());
    }

    #[test]
    fn only_visible_text_and_code_count() {
        let html = r#"
            <head><title>gpt-7</title></head>
            <a href="/gpt-8" title="a > gpt-9">gemini-helium</a>
            <!-- gpt-10 --> <style>.gpt-11 {}</style>
            <script>let id = "<code>gpt-12</code>"</script>
            <template>gpt-13</template><div hidden><div>gpt-14</div>gpt-15</div>
            <code><span>gpt&#45;6.</span><span>4-fixture</span></code>
        "#;
        assert_eq!(
            model_ids(OPENAI, html),
            HashSet::from(["gemini-helium".into(), "gpt-6.4-fixture".into()])
        );
    }

    #[test]
    fn digitless_ids_are_checked_against_the_catalog() {
        let pages = [page(ANTIGRAVITY, "gemini-helium and gemini-xenon.")];
        assert_eq!(pages[0].1.len(), 2);
        let found = missing(&catalog(), &pages);
        assert_eq!(found.len(), 1);
        assert_eq!(found["gemini-xenon"], [ANTIGRAVITY]);
    }

    #[test]
    fn a_known_id_on_an_antigravity_page_is_not_missing() {
        let pages = [page(
            ANTIGRAVITY,
            "Use agy:claude-opus-5-5 or claude-opus-5-5-high and gemini-helium-xhigh.",
        )];
        assert_eq!(pages[0].1.len(), 2);
        assert!(missing(&catalog(), &pages).is_empty());
    }

    #[test]
    fn the_new_five_six_routes_are_only_known_on_claude() {
        let pages = [
            page(
                ANTHROPIC,
                "claude-opus-5-6 claude-sonnet-5-6 agy:claude-opus-5-6",
            ),
            page(
                ANTIGRAVITY,
                "claude-opus-5-6 agy:claude-opus-5-6 claude-sonnet-5-6",
            ),
        ];
        let found = missing(&catalog(), &pages);
        assert_eq!(found.len(), 2);
        assert_eq!(found["agy:claude-opus-5-6"], [ANTHROPIC, ANTIGRAVITY]);
        assert_eq!(found["agy:claude-sonnet-5-6"], [ANTIGRAVITY]);
    }

    #[test]
    fn a_hosted_route_does_not_cover_the_native_route() {
        let catalog = serde_json::json!({"routes":[{"id":"agy:claude-opus-5-5"}]});
        let pages = [page(ANTHROPIC, "claude-opus-5-5")];
        assert_eq!(missing(&catalog, &pages)["claude-opus-5-5"], [ANTHROPIC]);
    }

    #[test]
    fn additions_to_a_known_model_table_are_reported_by_exact_route() {
        let mut table = include_str!("../tests/fixtures/models/antigravity.md").to_owned();
        let check = |text: &str| render(&missing(&catalog(), &[page(ANTIGRAVITY, text)]));
        assert_eq!(check(&table), "");
        table.push_str("| New Flash | `gemini-3.9-flash` |\n");
        table.push_str("| New Opus | `claude-opus-5-6-<level>` |\n");
        assert_eq!(
            check(&table),
            format!("agy:claude-opus-5-6\n  {ANTIGRAVITY}\ngemini-3.9-flash\n  {ANTIGRAVITY}\n")
        );
    }

    #[test]
    fn known_ids_have_reasons_and_never_hide_new_variants() {
        let catalog = catalog();
        for (id, reason) in catalog["sources"]["known"].as_object().unwrap() {
            assert!(MODEL_ID.is_match(id), "{id}");
            assert!(!reason.as_str().unwrap().trim().is_empty(), "{id}");
            assert!(
                !catalog["routes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["id"] == *id),
                "{id}"
            );
        }
        let pages = [
            page(ANTHROPIC, "claude-fable-5 claude-fable-5-3"),
            page(OPENAI, "gpt-5.4 gpt-5.4-max"),
        ];
        let found = missing(&catalog, &pages);
        assert_eq!(found.len(), 2);
        assert_eq!(found["claude-fable-5-3"], [ANTHROPIC]);
        assert_eq!(found["gpt-5.4-max"], [OPENAI]);
    }

    #[test]
    fn render_names_each_id_and_its_pages() {
        let found = missing(&catalog(), &fixture_pages());
        assert_eq!(
            render(&found),
            format!("claude-fixture-9-0\n  {ANTHROPIC}\ngpt-6.4-fixture\n  {OPENAI}\n")
        );
    }

    async fn serve(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    async fn run(base: &str, paths: &[&str], timeout: Duration) -> (ExitCode, String, String) {
        let mut catalog = catalog();
        let urls: Vec<_> = paths.iter().map(|path| format!("{base}/{path}")).collect();
        catalog["sources"]["harnesses"] = urls.into();
        let (mut out, mut errors) = (Vec::new(), Vec::new());
        let result = check_sources(&catalog, timeout, &mut out, &mut errors).await;
        let code = crate::exit_code(result.map(|_| 0));
        (
            code,
            String::from_utf8(out).unwrap(),
            String::from_utf8(errors).unwrap(),
        )
    }

    #[tokio::test]
    async fn redirects_keep_the_source_url_and_success_exit_code() {
        let app = Router::new()
            .route("/redirect", get(|| async { Redirect::temporary("/page") }))
            .route(
                "/page",
                get(|| async { include_str!("../tests/fixtures/models/openai.html") }),
            )
            .route("/known", get(|| async { "gemini-helium gpt-5.4" }));
        let base = serve(app).await;
        let (code, out, errors) = run(&base, &["redirect", "page"], TIMEOUT).await;
        assert_eq!(code, ExitCode::SUCCESS);
        assert_eq!(
            out,
            format!("gpt-6.4-fixture\n  {base}/redirect\n  {base}/page\n")
        );
        assert!(errors.is_empty());
        let (code, out, errors) = run(&base, &["known"], TIMEOUT).await;
        assert_eq!(code, ExitCode::SUCCESS);
        assert!(out.is_empty() && errors.is_empty());
    }

    #[tokio::test]
    async fn unreadable_pages_fail_without_hiding_partial_results() {
        let app = Router::new()
            .route("/found", get(|| async { (StatusCode::FOUND, "gpt-7") }))
            .route("/none", get(|| async { StatusCode::NO_CONTENT }))
            .route("/empty", get(|| async { "" }))
            .route(
                "/shell",
                get(|| async { "<div id='app'></div><script>load('gpt-8')</script>" }),
            )
            .route(
                "/error",
                get(|| async { (StatusCode::BAD_GATEWAY, "gpt-9") }),
            )
            .route("/good", get(|| async { "gpt-6.4-fixture" }));
        let base = serve(app).await;
        let bad = ["found", "none", "empty", "shell", "error", "missing"];
        let (code, out, errors) = run(&base, &bad, TIMEOUT).await;
        assert_eq!(code, ExitCode::FAILURE);
        assert!(out.is_empty());
        for path in bad {
            assert!(errors.contains(&format!("could not read {base}/{path}:")));
        }
        for status in ["302", "204", "502", "404"] {
            assert!(errors.contains(&format!("HTTP {status}")));
        }
        let (code, out, _) = run(&base, &["shell", "good"], TIMEOUT).await;
        assert_eq!(code, ExitCode::FAILURE);
        assert_eq!(out, format!("gpt-6.4-fixture\n  {base}/good\n"));
    }

    #[tokio::test]
    async fn concurrent_requests_share_one_deadline() {
        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let app = Router::new()
            .route("/stall", get(std::future::pending::<()>))
            .route(
                "/pair/{id}",
                get(move || async move {
                    barrier.wait().await;
                    "gemini-xenon"
                }),
            );
        let base = serve(app).await;
        let paths = ["stall", "pair/1", "pair/2"];
        let (code, out, errors) = run(&base, &paths, Duration::from_millis(500)).await;
        assert_eq!(code, ExitCode::FAILURE);
        assert_eq!(
            out,
            format!("gemini-xenon\n  {base}/pair/1\n  {base}/pair/2\n")
        );
        assert!(errors.contains(&format!("{base}/stall: timed out")));
    }

    #[test]
    fn harness_sources_come_from_the_catalog() {
        let urls = harness_urls(&catalog()).unwrap();
        for source in [ANTHROPIC, OPENAI, ANTIGRAVITY] {
            assert!(urls.iter().any(|url| url == source));
        }
        assert!(urls.iter().all(|url| url.starts_with("https://")));
        assert!(harness_urls(&serde_json::json!({})).is_err());
        assert!(harness_urls(&serde_json::json!({"sources":{"harnesses":[]}})).is_err());
    }
}
