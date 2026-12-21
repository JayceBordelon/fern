//! `fern models check` reads the harness pages listed in the catalog and prints model ids that the catalog lacks.
use anyhow::{Context, Result, bail};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
    time::Duration,
};

const CATALOG_JSON: &str = include_str!("../models.json");
const TIMEOUT: Duration = Duration::from_secs(15);

// Ids are lowercase and contain a digit, so product names such as claude-code are skipped.
// A new id without a digit, like gemini-helium, is missed for the same reason.
// The regex crate has no lookbehind, so the character before an id is consumed and not captured.
static MODEL_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[^A-Za-z0-9._-])((?:claude|gpt|gemini)-[a-z0-9.-]*[0-9][a-z0-9.-]*)").unwrap()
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
async fn read(client: &reqwest::Client, urls: &[String]) -> Vec<(String, String)> {
    let mut pages = Vec::new();
    for url in urls {
        match fetch(client, url).await {
            Ok(body) => pages.push((url.clone(), body)),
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

/// Model ids on each page that the catalog does not list, with the URLs they came from.
fn missing(catalog: &Value, pages: &[(String, String)]) -> BTreeMap<String, Vec<String>> {
    // Antigravity routes carry an agy: prefix, but the same model id can appear on a page without it.
    let known: HashSet<&str> = catalog["routes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|route| route["id"].as_str())
        .map(|id| id.strip_prefix("agy:").unwrap_or(id))
        .collect();
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (url, body) in pages {
        for capture in MODEL_ID.captures_iter(body) {
            let id = capture[1].trim_end_matches(['.', '-']);
            if known.contains(id) {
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

    fn fixture_pages() -> Vec<(String, String)> {
        vec![
            (
                ANTHROPIC.to_owned(),
                include_str!("../tests/fixtures/models/anthropic.html").to_owned(),
            ),
            (
                OPENAI.to_owned(),
                include_str!("../tests/fixtures/models/openai.html").to_owned(),
            ),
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
        let pages = [(
            ANTHROPIC.to_owned(),
            "claude-code, claude-desktop, myclaude-fixture-1 and xgpt-5.".to_owned(),
        )];
        assert!(missing(&catalog(), &pages).is_empty());
    }

    #[test]
    fn a_known_id_on_an_antigravity_page_is_not_missing() {
        let pages = [(
            ANTIGRAVITY.to_owned(),
            "Use agy:claude-opus-5-5 or claude-opus-5-5 in the picker.".to_owned(),
        )];
        assert!(missing(&catalog(), &pages).is_empty());
    }

    #[test]
    fn the_new_five_six_routes_are_known() {
        let pages = [(
            ANTHROPIC.to_owned(),
            "claude-opus-5-6 claude-sonnet-5-6".to_owned(),
        )];
        assert!(missing(&catalog(), &pages).is_empty());
    }

    #[test]
    fn render_names_each_id_and_its_pages() {
        let found = missing(&catalog(), &fixture_pages());
        assert_eq!(
            render(&found, true),
            format!(
                "claude-fixture-9-0\n  {ANTHROPIC}\ngpt-6.4-fixture\n  {OPENAI}\n"
            )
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
