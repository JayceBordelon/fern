//! Picks the notes to offer for one message and says why. It only reads. Sending stays with the user.
use super::{
    Note,
    claims::{shared_topic, stem, stems},
};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};
use unicode_segmentation::UnicodeSegmentation;

/// The line above the notes in a message. Learning stops reading there, so a note never becomes evidence.
pub(crate) const HEADING: &str = "My saved notes:";
/// How many notes go into one answer, and their size with everything that comes along.
pub(super) struct Limit {
    items: usize,
    tokens: usize,
    /// Whether Heldout adds them in a block of its own, which takes more than a heading.
    block: bool,
}
/// For a message, where the user picks.
pub(super) const OFFER: Limit = Limit {
    items: 3,
    tokens: 300,
    block: false,
};
/// For the start of a chat, where nobody picks.
pub(super) const OPEN: Limit = Limit {
    block: true,
    ..OFFER
};
/// For a model that asks for notes itself.
pub(super) const SEARCH: Limit = Limit {
    items: 10,
    tokens: 1000,
    block: false,
};

// What each reason adds to a score. A word counts for less when several notes share it.
const WORD: i64 = 12;
const TOPIC: i64 = 6;
const ALWAYS: i64 = 3;
const RATING: i64 = 4;

/// Words too common to say what a message is about, in every form they take.
const COMMON_WORDS: &str = "a about add after all also always an and any are as at avoid be been before but by can change check \
     could create did do does doing don't each every file fix for from get give go going had has have help \
     here how i if in instead into is it its just keep let let's like look make me more must my need never \
     new no not now of on only or our out over please prefer put run see should show so some start take tell \
     than that the them then there these they this those to try up update use used using want was we were \
     what when where which who why will with work would write you your";
static COMMON: LazyLock<BTreeSet<String>> =
    LazyLock::new(|| COMMON_WORDS.split(' ').map(stem).collect());

/// Why a note fits a message, in words the user can check.
#[derive(Default)]
pub(super) struct Match {
    pub score: i64,
    pub why: Vec<String>,
}

/// Scores each note for one message, or None when it has nothing to do with it. Scope, conflicts, pauses
/// and the token budget are settled outside, so a ranker only ever orders notes that may be offered.
// TODO: Try a ranker trained on this computer once there is enough opted-in feedback to test one. It must
// run offline, explain each match and pass evaluation.rs with no failure that Lexical does not have.
pub(super) trait Ranker {
    fn rank(&self, message: &str, notes: &[&Note]) -> Vec<Option<Match>>;
}

/// The baseline: shared words, known topics and the user's own ratings.
pub(super) struct Lexical;

impl Ranker for Lexical {
    fn rank(&self, message: &str, notes: &[&Note]) -> Vec<Option<Match>> {
        let asked = terms(message);
        let message = stems(message);
        let words: Vec<_> = notes.iter().map(|note| terms(&note.text)).collect();
        // Every note that shares a word makes it say less.
        let weight = |stem: &str| {
            let holders = words.iter().filter(|own| own.contains_key(stem)).count();
            (WORD / holders.max(1) as i64).max(1)
        };
        let score = |note: &Note, own: &BTreeMap<String, String>| {
            let mut found = Match::default();
            let shared: Vec<_> = asked
                .iter()
                .filter(|(stem, _)| own.contains_key(*stem))
                .collect();
            if !shared.is_empty() {
                found.score += shared.iter().map(|(stem, _)| weight(stem)).sum::<i64>();
                let named: Vec<_> = shared
                    .iter()
                    .take(3)
                    .map(|(_, word)| word.as_str())
                    .collect();
                found.why.push(format!("Matches: {}", named.join(", ")));
            }
            if let Some(topic) = shared_topic(&message, &stems(&note.text)) {
                found.score += TOPIC;
                found.why.push(format!("About: {topic}"));
            }
            if note.always {
                found.score += ALWAYS;
                found.why.push("Meant for any message".to_owned());
            }
            if found.why.is_empty() {
                return None;
            }
            found.score += note.reach();
            if let Some(helpful) = note.helpful {
                found.score += if helpful { RATING } else { -RATING };
                let word = if helpful { "helpful" } else { "unhelpful" };
                found.why.push(format!("You marked it {word}"));
            }
            Some(found)
        };
        notes
            .iter()
            .zip(&words)
            .map(|(note, own)| score(note, own))
            .collect()
    }
}

/// Preserve the original scorer for comparisons. User instructions and ratings take
/// precedence. Reject ambiguous matches before spending any context.
pub(super) struct Selective;

impl Ranker for Selective {
    fn rank(&self, message: &str, notes: &[&Note]) -> Vec<Option<Match>> {
        let intent = super::claims::read(message);
        let asked = terms(message);
        let has = |words: &[&str]| words.iter().any(|word| asked.contains_key(&stem(word)));
        let question = message.trim_end().ends_with('?');
        let promise = question
            && message.to_lowercase().contains("commit to ")
            && !has(&["git", "branch", "repo", "repository", "changes"]);
        let ui = has(&[
            "page",
            "screen",
            "browser",
            "navigation",
            "sidebar",
            "window",
            "toolbar",
        ]) && !has(&["indent", "indentation", "spaces", "whitespace"]);
        let plural: BTreeSet<_> = message
            .unicode_words()
            .map(str::to_lowercase)
            .filter(|word| word.ends_with("ie"))
            .map(|word| format!("{word}s"))
            .collect();
        // A stem can collide with an unrelated common word, as in theme and them.
        // Keep exact matches for longer nouns that lost their final vowel.
        let exact: BTreeSet<_> = message
            .unicode_words()
            .map(str::to_lowercase)
            .filter(|word| {
                word.ends_with('e')
                    && word.len() >= 4
                    && COMMON.contains(&stem(word))
                    && !COMMON_WORDS.split_whitespace().any(|common| common == word)
            })
            .collect();
        let mut matches = Lexical.rank(message, notes);
        for (found, note) in matches.iter_mut().zip(notes) {
            if note.helpful == Some(false)
                || intent.iter().any(|claim| note.opposes(claim))
                || super::claims::grants(&note.text)
                || super::claims::secret(&note.text)
            {
                *found = None;
                continue;
            }
            if note.always {
                if let Some(hit) = found {
                    hit.score += 1000;
                }
                continue;
            }
            if found.is_none()
                && (!plural.is_empty() || !exact.is_empty())
                && let Some(word) = note.text.unicode_words().find(|w| {
                    plural.contains(&w.to_lowercase()) || exact.contains(&w.to_lowercase())
                })
            {
                *found = Some(Match {
                    score: WORD + note.reach(),
                    why: vec![format!("Matches: {word}")],
                });
            }
            if found.is_none() {
                continue;
            }
            let own = terms(&note.text);
            let mentions = |terms: &[&str]| terms.iter().any(|t| own.contains_key(&stem(t)));
            if (promise && mentions(&["commit"]))
                || (ui && mentions(&["indent", "indentation"]) && has(&["tabs"]))
            {
                *found = None;
            }
        }
        matches
    }
}

/// The distinct words worth matching, by stem, with the first spelling that was used.
fn terms(text: &str) -> BTreeMap<String, String> {
    let mut terms = BTreeMap::new();
    for word in text.unicode_words() {
        let word = word.to_lowercase().replace('’', "'");
        let stem = stem(&word);
        if word.len() > 1 && !COMMON.contains(&stem) {
            terms.entry(stem).or_insert(word);
        }
    }
    terms
}

/// The notes that fit the budget, with the reasons for each and for the ones left out.
pub(super) fn offer(
    notes: &[Note],
    message: &str,
    stage: &str,
    ranker: &dyn Ranker,
    limit: &Limit,
) -> Value {
    let mut usable: Vec<&Note> = notes
        .iter()
        .filter(|note| note.enabled && (note.stage == "any" || note.stage == stage))
        .collect();
    // The narrowest scope wins a conflict, then the newest note.
    usable.sort_by_key(|note| Reverse((note.reach(), note.changed(), note.id)));
    let mut kept: Vec<&Note> = Vec::new();
    let mut beaten: BTreeMap<i64, Vec<&str>> = BTreeMap::new();
    for note in usable {
        match kept.iter().find(|winner| winner.clashes(note)) {
            Some(winner) => beaten.entry(winner.id).or_default().push(&note.text),
            None => kept.push(note),
        }
    }
    let mut ranked: Vec<_> = kept
        .iter()
        .zip(ranker.rank(message, &kept))
        .filter_map(|(note, found)| Some((*note, found?)))
        .collect();
    ranked.sort_by_key(|(note, found)| Reverse((found.score, note.changed(), note.id)));

    let mut items = Vec::new();
    let mut skipped = Vec::new();
    let mut total = match limit.block {
        true => tokens("\n\n") + tokens(&block("")),
        false => overhead(),
    };
    for (note, found) in ranked {
        let cost = match limit.block {
            true => tokens("\n") + tokens(&line(&note.text, note.author.as_deref())),
            false => cost(&note.text),
        };
        let reason = if items.len() == limit.items {
            "limit"
        } else if total + cost > limit.tokens {
            "tokens"
        } else {
            total += cost;
            let mut item = note.show();
            item["why"] = found.why.into();
            item["tokens"] = cost.into();
            item["overrides"] = beaten.remove(&note.id).unwrap_or_default().into();
            items.push(item);
            continue;
        };
        skipped.push(json!({"id": note.key(), "text": note.text, "reason": reason}));
    }
    json!({
        "tokens": if items.is_empty() { 0 } else { total },
        "items": items,
        "skipped": skipped,
        "heading": HEADING,
        "limit": {"items": limit.items, "tokens": limit.tokens},
    })
}

/// A note in the block that Heldout adds. It must not look like the end of what Heldout says.
pub(crate) fn line(text: &str, author: Option<&str>) -> String {
    let line = match author {
        Some(author) => format!("- {text} (saved by {author})"),
        None => format!("- {text}"),
    };
    line.replace("</heldout", "< /heldout")
}

/// Notes for a model that the user has not picked, marked as such.
pub(crate) fn block(notes: &str) -> String {
    let text = crate::prompts::fill(
        include_str!("../../../prompts/notes.txt"),
        &[("HELDOUT_NOTES", notes)],
    );
    format!(
        "<heldout source=\"notes\">\n{}\n</heldout>",
        text.trim_end()
    )
}

/// A note too long to be offered on its own could never be offered at all.
pub(super) fn fits(text: &str) -> bool {
    overhead() + cost(text) <= OFFER.tokens
}

/// The blank line and the heading that come with any note.
fn overhead() -> usize {
    tokens("\n\n") + tokens(HEADING)
}
fn cost(text: &str) -> usize {
    tokens("\n- ") + tokens(text)
}

/// Rounds up on purpose. Providers count tokens differently and Heldout ships no tokenizer.
pub(crate) fn tokens(text: &str) -> usize {
    let mut total = 0;
    let mut run = 0;
    for c in text.chars() {
        if c.is_ascii_alphabetic() {
            total += usize::from(run % 3 == 0);
            run += 1;
        } else {
            run = 0;
            total += if c == ' ' { 0 } else { c.len_utf8() };
        }
    }
    total
}
