//! `fern models check` reads the harness pages listed in the catalog and prints model ids that the catalog lacks.
use anyhow::{Context, Result, bail};
use html5gum::{DefaultEmitter, Token, Tokenizer};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
    time::Duration,
};

const CATALOG_JSON: &str = include_str!("../models.json");
const TIMEOUT: Duration = Duration::from_secs(15);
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
    let catalog: Value = serde_json::from_str(CATALOG_JSON).context("cli/models.json")?;
    let urls = harness_urls(&catalog)?;
    let client = reqwest::Client::builder().timeout(TIMEOUT).build()?;
    let pages = read(&client, &urls).await;
    let complete = pages.len() == urls.len();
    print!("{}", render(&missing(&catalog, &pages), complete));
    ensure_all_read(urls.len() - pages.len(), urls.len())
}

/// The pages that could be read. Each page that could not is named on stderr.
async fn read(client: &reqwest::Client, urls: &[String]) -> Vec<(String, HashSet<String>)> {
    let mut pages = Vec::new();
    for url in urls {
        match fetch(client, url).await {
            Ok(body) => pages.push((url.clone(), model_ids(url, &body))),
            Err(err) => eprintln!("  could not read {url}: {err:#}"),
        }
    }
    pages
}

fn harness_urls(catalog: &Value) -> Result<Vec<String>> {
    catalog["sources"]["harnesses"]
        .as_array()
        .context("cli/models.json needs sources.harnesses")?
        .iter()
        .map(|url| {
            url.as_str()
                .map(str::to_owned)
                .context("sources.harnesses holds a value that is not a URL")
        })
        .collect()
}

async fn fetch(client: &reqwest::Client, url: &str) -> Result<String> {
    let response = client.get(url).send().await?.error_for_status()?;
    Ok(response.text().await?)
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
    // Antigravity documents its hosted Claude models without Fern's route prefix.
    let hosted = url.starts_with("https://antigravity.google/")
        || url.starts_with("https://github.com/google-antigravity/");
    let mut ids = HashSet::new();
    for word in visible_text(html)
        .split(|c: char| !c.is_alphanumeric() && !matches!(c, '.' | '-' | '_' | '/' | ':'))
    {
        let id = word.trim_end_matches(['.', ':']);
        // Antigravity also accepts the effort as a suffix on the model id.
        let id = match id.rsplit_once('-') {
            Some((model, "low" | "medium" | "high" | "xhigh" | "max")) => model,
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
    let known: HashSet<&str> = catalog["routes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|route| route["id"].as_str())
        .collect();
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (url, ids) in pages {
        for id in ids {
            if known.contains(id.as_str()) {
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

/// The all-clear line needs every page, so an unread page never looks like a complete catalog.
fn render(missing: &BTreeMap<String, Vec<String>>, complete: bool) -> String {
    if missing.is_empty() && complete {
        return "The catalog lists every model id on the harness pages.\n".to_owned();
    }
    let mut out = String::new();
    for (id, urls) in missing {
        out += &format!("{id}\n");
        for url in urls {
            out += &format!("  {url}\n");
        }
    }
    out
}

fn ensure_all_read(failed: usize, total: usize) -> Result<()> {
    if failed > 0 {
        bail!("{failed} of {total} harness sources could not be read.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANTHROPIC: &str = "https://code.claude.com/docs/en/model-config";
    const OPENAI: &str = "https://developers.openai.com/codex/models/";
    const ANTIGRAVITY: &str = "https://antigravity.google/docs/models/";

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
    fn render_names_each_id_and_its_pages() {
        let found = missing(&catalog(), &fixture_pages());
        assert_eq!(
            render(&found, true),
            format!("claude-fixture-9-0\n  {ANTHROPIC}\ngpt-6.4-fixture\n  {OPENAI}\n")
        );
        assert_eq!(render(&found, false), render(&found, true));
        assert_eq!(
            render(&BTreeMap::new(), true),
            "The catalog lists every model id on the harness pages.\n"
        );
    }

    // An unparsable URL fails before any connection, like a lookup with no network.
    #[tokio::test]
    async fn an_unreadable_source_fails_the_check_without_an_all_clear() {
        let urls = ["not a url".to_owned()];
        let pages = read(&reqwest::Client::new(), &urls).await;
        assert!(pages.is_empty());
        assert_eq!(render(&missing(&catalog(), &pages), false), "");
        assert!(ensure_all_read(0, 14).is_ok());
        let err = ensure_all_read(1, 14).unwrap_err().to_string();
        assert_eq!(err, "1 of 14 harness sources could not be read.");
    }

    #[test]
    fn harness_sources_come_from_the_catalog() {
        let urls = harness_urls(&catalog()).unwrap();
        assert!(urls.iter().any(|url| url == OPENAI));
        assert!(urls.iter().all(|url| url.starts_with("https://")));
        assert!(harness_urls(&serde_json::json!({})).is_err());
    }
}
