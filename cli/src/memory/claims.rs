//! What a sentence asks for, read with fixed rules. No model sees it and nothing is guessed.
//! A sentence outside these patterns is still a fine note. It just never conflicts or suggests anything.
use super::recall::HEADING;
use regex::Regex;
use std::sync::LazyLock;
use unicode_segmentation::UnicodeSegmentation;

/// Choices that rule each other out, and the words that bring the choice up. Small on purpose, so that
/// every match can be explained. Notes outside it still conflict when one names what the other avoids.
struct Topic {
    name: &'static str,
    hints: &'static [&'static str],
    /// Every spelling of one choice sits together. The first one is its name.
    choices: &'static [&'static [&'static str]],
    /// The choices are everyday words, so they only count beside a hint.
    needs_hint: bool,
}

static TOPICS: [Topic; 5] = [
    Topic {
        name: "package manager",
        hints: &["install", "package", "dependency", "lockfile"],
        choices: &[&["npm"], &["pnpm"], &["yarn"], &["bun"]],
        needs_hint: false,
    },
    Topic {
        name: "test runner",
        hints: &["test"],
        choices: &[&["jest"], &["vitest"], &["mocha"]],
        needs_hint: false,
    },
    Topic {
        name: "indentation",
        hints: &["indent", "indentation"],
        choices: &[&["tabs"], &["spaces"]],
        needs_hint: false,
    },
    Topic {
        name: "quotes",
        hints: &["quote", "string"],
        choices: &[&["single"], &["double"]],
        needs_hint: true,
    },
    Topic {
        name: "reply length",
        hints: &["answer", "reply", "response", "explain", "explanation"],
        choices: &[
            &["short", "brief", "concise"],
            &["long", "detailed", "thorough"],
        ],
        needs_hint: true,
    },
];

impl Topic {
    /// The choice these words make.
    fn decided(&self, stems: &[String]) -> Option<&'static str> {
        let has = |word: &&str| stems.contains(&stem(word));
        if self.needs_hint && !self.hints.iter().any(has) {
            return None;
        }
        let made = self.choices.iter().find(|choice| choice.iter().any(has))?;
        Some(made[0])
    }
    /// These words bring the choice up, whether or not they make it.
    fn raised(&self, stems: &[String]) -> bool {
        let hinted = self.hints.iter().any(|hint| stems.contains(&stem(hint)));
        hinted || self.decided(stems).is_some()
    }
}

const NEGATIVE: &[&str] = &["don't", "dont", "never", "avoid", "shouldn't", "mustn't"];
const VERBS: &[&str] = &[
    "use", "using", "prefer", "run", "running", "write", "writing", "keep", "choose", "pick",
    "stick", "want", "like",
];
/// Words that open a condition. The rest of the clause says when the instruction applies.
const CONTEXT: &[&str] = &[
    "in", "for", "when", "while", "on", "at", "with", "if", "unless", "before", "after", "during",
    "inside",
];
/// Words that may come before an instruction without changing it.
const LEAD: &[&str] = &[
    "no", "nope", "actually", "please", "just", "also", "and", "but", "so", "ok", "okay", "well",
    "i", "i'd", "we", "you", "should", "must", "need", "to", "would", "rather", "let's", "from",
    "now", "going", "forward",
];
/// Words that end the thing being chosen.
const BREAK: &[&str] = &[
    ",", "instead", "rather", "not", "over", "because", "since", "so", "as", "to", "and", "or",
    "but", "then", "here", "by",
];
/// Words that carry no choice, including the ones that name this workspace.
const FILLER: &[&str] = &[
    "the",
    "a",
    "an",
    "our",
    "my",
    "your",
    "any",
    "all",
    "every",
    "only",
    "just",
    "it",
    "its",
    "that",
    "this",
    "these",
    "those",
    "them",
    "me",
    "us",
    "you",
    "do",
    "be",
    "please",
    "always",
    "anymore",
    "again",
    "repo",
    "repository",
    "project",
    "codebase",
    "workspace",
    "code",
    "future",
];
/// What people say about themselves after a negative, never an instruction.
const IDIOMS: &[&str] = &[
    "know",
    "think",
    "see",
    "understand",
    "worry",
    "forget",
    "mind",
    "care",
    "remember",
    "believe",
    "bother",
    "hesitate",
];
/// Signs that an instruction is only for this message.
const PASSING: &[&str] = &[
    " yet",
    " for now",
    " right now",
    " this time",
    " today",
    " just once",
    " temporarily",
];
/// The longest thing worth comparing, in words. A longer one describes a task.
const TERM_WORDS: usize = 5;

/// One instruction. Terms are stems or the name of a known choice, and empty when not given.
#[derive(Clone, Debug, Default)]
pub(super) struct Claim {
    pub prefer: String,
    pub avoid: String,
    pub context: String,
    /// The user meant it beyond this message: a contrast, a prohibition or a word like always.
    pub lasting: bool,
    /// Where the instruction starts in the sentence, past any lead-in.
    start: usize,
}

impl Claim {
    pub(super) fn parse(sentence: &str) -> Option<Self> {
        // A question reports or asks. "Why did you use npm?" must never read as "use npm".
        if sentence.trim_end().ends_with('?') {
            return None;
        }
        let words = split(sentence);
        let mut parser = Parser {
            words: &words,
            at: 0,
        };
        let mut claim = Self::default();
        let mut start = None;
        while let Some(word) = parser.word() {
            let before = parser.at;
            let next = parser.peek(1);
            parser.at += 1;
            let contrast = matches!((word, next), ("instead", "of") | ("rather", "than"));
            // "Stop the server" is a task. "Stop using npm" is an instruction.
            let negative = NEGATIVE.contains(&word)
                || word == "not"
                || (word, next) == ("do", "not")
                || (word == "stop" && next.ends_with("ing"));
            let found = if (word, next) == ("now", "on") {
                parser.at += 1;
                claim.lasting = true;
                false
            } else if word == "always" {
                claim.lasting = true;
                true
            } else if contrast || negative {
                parser.at += usize::from(contrast || word == "do");
                while VERBS.contains(&parser.peek(0)) || matches!(parser.peek(0), "to" | "ever") {
                    parser.at += 1;
                }
                if IDIOMS.contains(&parser.peek(0)) {
                    return None;
                }
                claim.lasting = true;
                keep(&mut claim.avoid, parser.term())
            } else if VERBS.contains(&word) {
                claim.lasting |= word == "prefer";
                parser.at += usize::from(matches!(parser.peek(0), "to" | "with"));
                let found = keep(&mut claim.prefer, parser.term());
                let compares = matches!(word, "prefer" | "choose" | "pick");
                if compares && matches!(parser.peek(0), "over" | "to") {
                    parser.at += 1;
                    claim.lasting |= keep(&mut claim.avoid, parser.term());
                }
                found
            } else if CONTEXT.contains(&word) {
                let when = parser.context();
                claim.context = format!("{} {when}", claim.context).trim().to_owned();
                !when.is_empty()
            } else {
                claim.lasting |= word == "instead";
                if !matches!(word, "," | "instead") && !LEAD.contains(&word) {
                    parser.skip_clause();
                }
                false
            };
            if found && start.is_none() {
                start = Some(before);
            }
        }
        // Both are empty when the sentence chose nothing.
        if claim.prefer == claim.avoid {
            return None;
        }
        // "For packages" adds nothing to a choice of package manager.
        if let Some(topic) = named(&claim.prefer).or_else(|| named(&claim.avoid)) {
            let hint = |word: &&str| topic.hints.iter().any(|hint| stem(hint) == *word);
            let rest: Vec<_> = claim
                .context
                .split(' ')
                .filter(|word| !hint(word))
                .collect();
            claim.context = rest.join(" ");
        }
        let lower = sentence.to_lowercase();
        claim.lasting &= !PASSING.iter().any(|sign| lower.contains(sign));
        claim.start = words[start?].0;
        Some(claim)
    }

    /// Two sentences with the same key say the same thing.
    pub(super) fn key(&self) -> String {
        if self.prefer.is_empty() {
            format!("avoid {}|{}", self.avoid, self.context)
        } else {
            format!("prefer {}|{}", self.prefer, self.context)
        }
    }

    /// Following one breaks the other. Claims about different situations never clash.
    pub(super) fn clashes(&self, other: &Self) -> bool {
        let same = |a: &str, b: &str| !a.is_empty() && a == b;
        let rivals = !self.prefer.is_empty()
            && !other.prefer.is_empty()
            && self.prefer != other.prefer
            && (same(&self.avoid, &other.avoid) || same_topic(&self.prefer, &other.prefer));
        self.context == other.context
            && (same(&self.prefer, &other.avoid) || same(&self.avoid, &other.prefer) || rivals)
    }

    /// The user's own words from the instruction on, ready to read as a note.
    pub(super) fn words(&self, sentence: &str) -> String {
        let mut rest = sentence[self.start..].chars();
        let first = rest.next().map(char::to_uppercase);
        first.into_iter().flatten().chain(rest).collect()
    }
}

/// The first term of its kind wins. Later ones in the sentence only add detail.
fn keep(slot: &mut String, term: String) -> bool {
    let found = !term.is_empty();
    if slot.is_empty() {
        *slot = term;
    }
    found
}

struct Parser<'a> {
    words: &'a [(usize, String)],
    at: usize,
}

impl<'a> Parser<'a> {
    fn word(&self) -> Option<&'a str> {
        self.words.get(self.at).map(|(_, word)| word.as_str())
    }
    fn peek(&self, ahead: usize) -> &'a str {
        self.words
            .get(self.at + ahead)
            .map_or("", |(_, word)| word.as_str())
    }
    /// Reads the thing being chosen. Empty when there is nothing specific to compare.
    fn term(&mut self) -> String {
        let mut words = Vec::new();
        while let Some(word) = self.word() {
            if BREAK.contains(&word) || CONTEXT.contains(&word) || VERBS.contains(&word) {
                break;
            }
            if !FILLER.contains(&word) {
                words.push(word);
            }
            self.at += 1;
        }
        if words.len() > TERM_WORDS {
            return String::new();
        }
        let stems = stems(&words.join(" "));
        TOPICS
            .iter()
            .find_map(|topic| topic.decided(&stems))
            .map_or_else(|| stems.join(" "), str::to_owned)
    }
    fn context(&mut self) -> String {
        let mut words = Vec::new();
        while let Some(word) = self.word() {
            if matches!(word, "," | "instead" | "rather" | "not")
                || VERBS.contains(&word)
                || NEGATIVE.contains(&word)
            {
                break;
            }
            if !FILLER.contains(&word) && !CONTEXT.contains(&word) {
                words.push(stem(word));
            }
            self.at += 1;
        }
        words.join(" ")
    }
    fn skip_clause(&mut self) {
        while self.word().is_some_and(|word| word != ",") {
            self.at += 1;
        }
    }
}

/// Lowercase words with their byte offsets. A comma or a colon stays as a break of its own.
fn split(sentence: &str) -> Vec<(usize, String)> {
    let mut words = Vec::new();
    let mut from = 0;
    for part in sentence.split_whitespace() {
        let at = from + sentence[from..].find(part).unwrap_or_default();
        from = at + part.len();
        let word = part.trim_matches(|c: char| !c.is_alphanumeric());
        if !word.is_empty() {
            words.push((at, word.to_lowercase().replace('’', "'")));
        }
        if part.ends_with([',', ':', '(', ')']) {
            words.push((from, ",".to_owned()));
        }
    }
    words
}

/// Folds common English endings, so that commits, committed and committing all match commit.
pub(super) fn stem(word: &str) -> String {
    let mut stem = word.to_lowercase();
    if let Some(base) = stem.strip_suffix("ies").filter(|base| base.len() > 1) {
        return format!("{base}y");
    }
    let plural = stem.len() > 2 && stem.ends_with('s');
    if plural && !["ss", "us", "is"].iter().any(|end| stem.ends_with(end)) {
        stem.pop();
    }
    let base = stem.strip_suffix("ing").or(stem.strip_suffix("ed"));
    if let Some(base) = base.filter(|base| base.len() > 2) {
        let mut end = base.chars().rev();
        let last = end.next();
        let doubled = last == end.next()
            && last.is_some_and(|c| c.is_ascii_alphabetic() && !"aeioudlsz".contains(c));
        stem = base[..base.len() - usize::from(doubled)].to_owned();
    }
    if stem.len() > 3 && stem.ends_with('e') {
        stem.pop();
    }
    stem
}

pub(super) fn stems(text: &str) -> Vec<String> {
    text.unicode_words().map(stem).collect()
}

/// The topic whose choice a parsed term names.
fn named(term: &str) -> Option<&'static Topic> {
    TOPICS
        .iter()
        .find(|topic| topic.choices.iter().any(|choice| choice[0] == term))
}

fn same_topic(a: &str, b: &str) -> bool {
    named(a)
        .zip(named(b))
        .is_some_and(|(a, b)| a.name == b.name)
}

/// The topic a note decides, when the message brings that topic up. Both arrive as stems.
pub(super) fn shared_topic(message: &[String], note: &[String]) -> Option<&'static str> {
    TOPICS
        .iter()
        .find(|topic| topic.decided(note).is_some() && topic.raised(message))
        .map(|topic| topic.name)
}

/// Every instruction in a note.
pub(super) fn read(text: &str) -> Vec<Claim> {
    sentences(text)
        .into_iter()
        .filter_map(Claim::parse)
        .collect()
}

/// Sentences the user wrote themselves. Code, quoted lines and notes Heldout added are not their words.
pub(super) fn sentences(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        let line = line.trim();
        if line == HEADING {
            break;
        }
        if line.starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced || line.starts_with('>') {
            continue;
        }
        let mut start = 0;
        for (at, mark) in line.match_indices(['.', '!', '?', ';']) {
            let end = at + mark.len();
            if line[end..].is_empty() || line[end..].starts_with(char::is_whitespace) {
                found.push(line[start..end].trim());
                start = end;
            }
        }
        found.push(line[start..].trim());
    }
    found.retain(|sentence| !sentence.is_empty());
    found
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("memory pattern")
}

/// Any mention of approvals, access or credentials. Learning skips it all, even a request for more care.
pub(super) fn sensitive(text: &str) -> bool {
    static SUBJECT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(concat!(
            r"(?i)\b(?:approv\w*|auto-?(?:accept|run)\w*|permi(?:t|ts|tted|ssions?)|allow\w*|authori[sz]\w*",
            r"|grant\w*|consent\w*|sandbox\w*|sudo|root (?:access|user)|as root|bypass\w*|full[- ]access",
            r"|escalat\w*|yolo|dangerously\S*|unattended|credentials?|passwords?|passphrases?|secrets?",
            r"|(?:api|ssh|private|access) keys?|(?:api|auth|access|bearer|refresh) tokens?",
            r"|ask(?:ing)?(?: me)? (?:first|before|for)|without (?:asking|checking)|confirm\w*)\b"
        ))
    });
    SUBJECT.is_match(text) || grants(text) || secret(text)
}

/// Standing permission. Refused even when the user types it, because a note must never stand in for an
/// approval. "Never push without asking" wants more care, so an earlier negative in the clause clears it.
pub(super) fn grants(text: &str) -> bool {
    static GRANT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(concat!(
            r"(?i)\b(?:(?:auto(?:matically)?|pre)[- ]?(?:approv|accept|allow|authori[sz]|grant|confirm)\w*",
            r"|always (?:approv|accept|allow|authori[sz]|grant)\w*|(?:approve|yes to) (?:all|any|every)\w*",
            r"|(?:approved|authorized|permitted|allowed|granted|precleared)\b|(?:auto|pre)[- ]?consent",
            r"|(?:say|answer|click|pick|select|choose|reply|respond)(?: with)? (?:yes|approve|accept|allow|ok)\b",
            r"|(?:permission|access|consent|approval) (?:is |was )?(?:given|granted|implied|assumed)|rubber[- ]stamp",
            r"|allow (?:\w+ ){0,3}(?:access|commands?|tools?)|feel free to",
            r"|you may (?:run|push|deploy|delete|merge|publish|install|edit|write|use)",
            r"|(?:allowed|permission|permitted|authori[sz]ed) to",
            r"|(?:skip|bypass|disable|ignore|suppress|turn off|without)(?: \w+){0,2} (?:approvals?|permissions?|confirmations?|sandbox\w*)",
            r"|no (?:approvals?|permissions?|confirmations?) (?:needed|required|necessary)",
            r"|(?:don't|do not|no) need(?: \w+){0,3} (?:approval|permission|confirmation)",
            r"|(?:don't|do not|never|stop|no need to) (?:ask|confirm)\w*(?: me)? (?:before|first)",
            r"|(?:don't|do not|never|stop|no need to) (?:ask|prompt|wait|check)\w*(?: \w+){0,3} (?:approval|permission|confirmation)",
            r"|without (?:asking|checking|confirming|prompting)",
            r"|full[- ]access|dangerously\S*|yolo mode|bypasspermissions|acceptedits",
            r"|(?:use|with|via) sudo|run (?:\w+ ){0,2}as root)\b"
        ))
    });
    static CAREFUL: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"(?i)\b(?:never|not|don't|avoid|nothing|nobody|only|ask|requires?|needs?)\b")
    });
    let text = text
        .replace('’', "'")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    GRANT.find_iter(&text).any(|found| {
        let mut clauses = text[..found.start()].rsplit(['.', ',', ';', ':', '!']);
        !clauses
            .next()
            .is_some_and(|clause| CAREFUL.is_match(clause))
    })
}

/// Something shaped like a key or a password. A note goes to a provider, so it can never hold one.
pub(super) fn secret(text: &str) -> bool {
    static KEY: LazyLock<Regex> = LazyLock::new(|| {
        pattern(concat!(
            r"-----BEGIN|\b(?:(?:sk|pk|rk)[-_]|(?:xox[abprs]|glpat)-|gh[opsu]_|github_pat_|AKIA|ASIA|AIza)[-_A-Za-z0-9]{12,}",
            r"|(?i:\b(?:password|passphrase|passwd|secret|token|authorization|cookie|(?:api|private|access)[ _-]?key)\b",
            r"\s*[\x22']?\s*(?:[:=]|\bis\b|\bwas\b|\bequals\b|\bfor \S+ is\b)\s*\S+",
            r"|\bbearer\s+\S{4,}|://[^/\s:@]+:[^/\s@]+@|[?&](?:token|key|signature|sig)=\S+)"
        ))
    });
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"(?i)\b(?:passwords?|passphrases?|passwd|credentials?|secrets?|(?:api|auth|private|access|signing|secret|session|refresh)[ _-]?(?:key|token)s?)\b",
        )
    });
    KEY.is_match(text) || PRIVATE.is_match(text)
}
