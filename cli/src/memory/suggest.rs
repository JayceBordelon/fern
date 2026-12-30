//! What the user keeps saying, worked out from their own quotes on every read. A suggestion is never stored
//! and `recall` never sees one, so it can't act before it is confirmed or outlive its evidence.
use super::{Note, claims::Claim};
use rusqlite::Row;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Different days on which the user must say the same thing before Heldout suggests it. One chat can go
/// on for weeks, so chats say nothing about how often it was said.
const DAYS: usize = 2;

/// One sentence in which the user corrected a reply, with the chat it came from.
pub(super) struct Quote {
    pub id: i64,
    pub session: String,
    pub claim: Claim,
    stage: String,
    text: String,
    at: i64,
}

impl Quote {
    /// A later version may read sentences differently. One it can't place counts for nothing.
    pub(super) fn read(row: &Row<'_>) -> rusqlite::Result<Option<Self>> {
        let text: String = row.get(3)?;
        let Some(claim) = Claim::parse(&text) else {
            return Ok(None);
        };
        Ok(Some(Self {
            id: row.get(0)?,
            session: row.get(1)?,
            stage: row.get(2)?,
            at: row.get(4)?,
            text,
            claim,
        }))
    }
    pub(super) fn day(&self) -> i32 {
        crate::local_day(self.at)
    }
    pub(super) fn show(&self) -> Value {
        json!({"quote": self.text, "session": self.session, "at": self.at})
    }
}

pub(super) struct Suggestion<'a> {
    /// Named after its oldest quote, so the ID holds while more arrive.
    pub id: String,
    quotes: Vec<&'a Quote>,
    against: Vec<&'a Quote>,
    /// Notes in use that ask for the opposite.
    conflicts: Vec<&'a Note>,
    days: usize,
    pub ready: bool,
}

impl<'a> Suggestion<'a> {
    /// Everything heard that no note says yet, grouped by claim and oldest first.
    pub(super) fn all(notes: &'a [Note], heard: &'a [Quote]) -> Vec<Self> {
        let mut groups: Vec<Vec<&Quote>> = Vec::new();
        for quote in heard {
            if notes.iter().any(|note| note.says(&quote.claim)) {
                continue;
            }
            let key = quote.claim.key();
            match groups.iter_mut().find(|group| group[0].claim.key() == key) {
                Some(group) => group.push(quote),
                None => groups.push(vec![quote]),
            }
        }
        groups
            .into_iter()
            .map(|quotes| Self::weigh(quotes, notes, heard))
            .collect()
    }

    fn weigh(quotes: Vec<&'a Quote>, notes: &'a [Note], heard: &'a [Quote]) -> Self {
        let claim = &quotes[0].claim;
        let against: Vec<_> = heard
            .iter()
            .filter(|quote| claim.clashes(&quote.claim))
            .collect();
        let conflicts: Vec<_> = notes
            .iter()
            .filter(|note| note.enabled && note.opposes(claim))
            .collect();
        // One day is one source, and only its latest word counts.
        let mut latest = BTreeMap::new();
        for (side, agrees) in [(&quotes, true), (&against, false)] {
            for quote in side {
                let word = (quote.at, quote.id, agrees);
                let last = latest.entry(quote.day()).or_insert(word);
                *last = word.max(*last);
            }
        }
        let days = latest.values().filter(|(_, _, agrees)| *agrees).count();
        // A saved note is the user's word too, and rating it helpful says it again.
        let saved: usize = conflicts
            .iter()
            .map(|note| 1 + usize::from(note.helpful == Some(true)))
            .sum();
        let doubts = latest.len() - days + saved;
        let oldest = quotes.iter().map(|quote| quote.id).min();
        Self {
            id: format!("s{}", oldest.unwrap_or_default()),
            quotes,
            against,
            conflicts,
            days,
            ready: days >= DAYS && days > doubts,
        }
    }

    pub(super) fn claim(&self) -> &Claim {
        &self.quotes[0].claim
    }
    /// The user's latest wording, as it would be saved.
    pub(super) fn text(&self) -> String {
        let latest = self.quotes[self.quotes.len() - 1];
        latest.claim.words(&latest.text)
    }
    /// Never wider than where it was heard.
    pub(super) fn stage(&self) -> &str {
        let first = &self.quotes[0].stage;
        let same = self.quotes.iter().all(|quote| quote.stage == *first);
        if same { first } else { "any" }
    }

    pub(super) fn show(&self) -> Value {
        let quotes = |list: &[&Quote]| list.iter().map(|quote| quote.show()).collect::<Value>();
        let conflicts: Value = self
            .conflicts
            .iter()
            .map(|note| json!({"id": note.key(), "text": note.text}))
            .collect();
        json!({
            "id": self.id,
            "text": self.text(),
            "scope": "workspace",
            "stage": self.stage(),
            "ready": self.ready,
            "days": self.days,
            "for": quotes(&self.quotes),
            "against": quotes(&self.against),
            "conflicts": conflicts,
        })
    }
}
