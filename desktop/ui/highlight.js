// Color source text one line at a time, so a stream repaints only its unfinished line.
// Spans wrap the text and never change it, which keeps copying and selection exact.
const comment = "tok-comment", keyword = "tok-keyword", name = "tok-name", key = "tok-key";
const string = "tok-string", number = "tok-number";
const error = "tok-error", warn = "tok-warn", good = "tok-good";

// A reply can hold anything. Bound the matching per line and the spans per block.
const lineLimit = 2000, spanLimit = 8000;

// A rule is a class, a pattern and sometimes an end. The class can be a function of the match.
// A sticky end closes a token that may run over several lines. A function builds the end of a
// body that starts on the next line. Patterns never capture and never match an empty string.
function grammar(...rules) {
  const sources = rules.map(([, { source }]) => "(" + source + ")");
  // No token starts inside a word. WebKit tries every rule at every character without this check.
  return { rules, pattern: new RegExp("(?:(?<![\\w$])|(?=[^\\w\\s]))(?:" + sources.join("|") + ")", "g") };
}

const set = text => new Set(text.split(" "));
const called = /\(|![([{]/y;
// Capitals and calls are names. A word after a dot is a member, even when it matches a keyword.
const word = (keywords, fold) => (token, line, start) => {
  if (line[start - 1] !== "." && keywords.has(fold ? token.toLowerCase() : token)) return keyword;
  called.lastIndex = start + token.length;
  return /^[A-Z]/.test(token) || called.test(line) ? name : undefined;
};

const identifier = /[A-Za-z_$][\w$]*/;
const digits = [number, /(?<![\w$])\d\w*(?:\.\d\w*)?/];
const double = [string, /"[^"\\]*(?:\\.[^"\\]*)*"?/], single = [string, /'[^'\\]*(?:\\.[^'\\]*)*'?/];
const spanning = [string, /"/, /[^"\\]*(?:\\.[^"\\]*)*"/y];
const triple = [string, /"""/, /[^]*?"""/y];
// Three backticks in a row are a stray fence, not a template.
const template = [string, /(?<!`)`(?!``)/, /[^`\\]*(?:\\.[^`\\]*)*`/y];
const slashes = [comment, /\/\/.*/], block = [comment, /\/\*/, /[^]*?\*\//y];
const hash = [comment, /(?<!\S)#.*/], markupNote = [comment, /<!--/, /[^]*?-->/y];
const annotation = [name, /@[A-Za-z_][\w.]*/];

const js = grammar(template, slashes, block,
  [string, /(?=\/[^*\/])(?<=(?:^|[=(,:;!&|?{[]|\breturn)\s*)\/(?:[^\\\/[]|\\.|\[(?:[^\\\]]|\\.){0,99}\]){1,199}\/\w*/],
  double, single, digits, annotation,
  // These are ordinary names unless something follows them.
  [keyword, /(?<![.\w$])(?:abstract|as|asserts|declare|enum|from|get|implements|infer|interface|is|keyof|namespace|override|private|protected|public|readonly|satisfies|set|type)(?=\s+["'\w$[{*])/],
  [word(set("async await break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield")), identifier]);
const rust = grammar(slashes, block,
  [string, /\bb?r#"/, /[^]*?"#/y], [string, /'(?:[^'\\]|\\(?:u\{\w*\}|x\w\w|.))'/], [key, /'[a-z_]\w*/],
  [comment, /#!?\[[^\]]*\]?/], spanning, digits,
  [word(set("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while")), identifier]);
const python = grammar(hash, triple, [string, /'''/, /[^]*?'''/y], double, single, digits, annotation,
  [word(set("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield")), identifier]);
const go = grammar(template, slashes, block, double, single, digits,
  [word(set("break case chan const continue default defer else fallthrough false for func go goto if import interface iota map nil package range return select struct switch true type var")), identifier]);
const ruby = grammar(hash, double, single, digits,
  [word(set("alias and begin break case class def defmodule do else elsif end ensure false fn for function if import in include module next nil not or raise rescue require return self super then true undef unless until use when while yield")), identifier]);
// The remaining brace languages overlap enough to share their keywords.
const c = grammar(triple, slashes, block, [keyword, /^\s*#\s*[a-z]+/], double, single, digits, annotation,
  [word(set("abstract as async auto await bool boolean break byte case catch char class const constexpr continue default defer delete do double else enum explicit export extends extern false final finally float for foreach friend fun func function goto guard if implements import in inline instanceof int interface internal is lateinit let long match mutable namespace native new nil noexcept null nullptr object open operator override package private protected protocol public readonly return sealed self short signed sizeof static string struct super switch synchronized template this throw throws trait true try typedef typename union unsafe unsigned using val var virtual void volatile when where while yield")), identifier]);
const sql = grammar([comment, /--.*/], block, [string, /'[^']*(?:''[^']*)*'?|"[^"]*"?/], digits,
  [word(set("add all alter and as asc begin between by case check column commit constraint create cross default delete desc distinct drop else end exists explain false foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer over partition primary references returning right rollback select set table then true union unique update using values view when where window with"), true), identifier]);
const css = grammar(block, [comment, /(?<!:)\/\/.*/], double, single, [keyword, /@[\w-]+|![a-z]+/],
  [number, /#[\da-fA-F]{3,8}\b|(?<![\w-])-?(?:\d+\.?\d*|\.\d+)[a-z%]*/],
  // A selector such as a:hover reaches a brace before its line or declaration ends.
  [key, /(?=[a-z-])(?<=(?:^|[{;])\s*)[a-z-][\w-]*(?=\s*:[^{};]*(?:[;}]|$))|--[\w-]+/],
  [name, /[.#][A-Za-z_][\w-]*|(?<![\w-])[a-z-][\w-]*(?=\()/]);
const markup = grammar(markupNote, [keyword, /<[\/!?]?[A-Za-z][\w:.-]*/], [key, /(?<![\w:@.-])[\w:@.-]+(?==["'{])/],
  [string, /(?<==)(?:"[^"]*"?|'[^']*'?)/], [number, /&#?\w+;/]);
const markdown = grammar(
  [string, /^\s*`{3,}.*/, /^\s*`{3,}\s*$/y], [string, /^\s*~{3,}.*/, /^\s*~{3,}\s*$/y], markupNote,
  [keyword, /^ {0,3}#{1,6}\s.*/], [comment, /^\s*>[>\s]*/],
  [key, /^\s*(?:[-*+]|\d+[.)])(?=\s)(?:\s+\[[ xX]\](?=\s))?/],
  [string, /`[^`]+`/], [name, /\*\*[^*]+\*\*|__[^_]+__/], [key, /!?\[[^[\]]*\]\([^()\s]*\)/]);
const config = grammar(hash, [comment, /^\s*;.*/], [name, /^\s*\[[^\]]*\]+(?=\s*(?:#|$))/],
  [keyword, /^(?:ADD|ARG|CMD|COPY|ENTRYPOINT|ENV|EXPOSE|FROM|HEALTHCHECK|LABEL|RUN|USER|VOLUME|WORKDIR)\b/],
  [key, /^\s*(?:- +)*(?:export +)?[\w.\/"'@*-]+(?=\s*(?:=|:(?:\s|$)))/], triple,
  [string, /(?<!\w)(?:"[^"\\]*(?:\\.[^"\\]*)*"?|'[^']*'?)/], [key, /\$(?:\{[^}]*\}|\w+)/],
  [number, /(?<![\w.\/-])(?:-?\d[\d.:_-]*|true|false|null|yes|no|on|off)(?![\w.\/-])/]);
const json = grammar(
  [(token, line, start) => /^\s*:/.test(line.slice(start + token.length)) ? key : string, double[1]],
  [number, /-?\d[\d.eE+-]*|\b(?:true|false|null)\b/], slashes, block,
  // Any other word means this is not JSON after all. Leave the rest of the line alone.
  [undefined, /[A-Za-z_$<(].*/]);

const prompt = /^(?:\([\w.-]+\) )?(?:[\w.-]+@[\w.-]+[^$#%]{0,64}[$#%]|[$❯➜]) /;
const shell = grammar([comment, prompt], hash, [undefined, /\\./], spanning, [string, /'/, /[^']*'/y],
  [name, /(?<!<)<<(?!<)[-~]?\s*["']?[A-Za-z_]\w*["']?/, token => new RegExp("^\\s*" + /\w+/.exec(token) + "$", "y")],
  [key, /\$(?:\{[^}]*\}|\w+|[@*#?$!-])|(?<!\S)(?:--?[A-Za-z][\w-]*|[A-Za-z_]\w*(?==))/],
  // The first word of a command, after any assignments. Two parentheses open arithmetic instead.
  [keyword, /(?=[\w.\/~])(?<=(?:^|[|;`]|(?<!\()\(|(?<!>)&|\{ |[$❯➜#%] |\b(?:do|elif|else|env|exec|if|sudo|then|time|until|while|xargs) )\s*(?:\w+=\S* +)*)[\w.\/~+:@%-]+/]);

const levels = {
  error, err: error, fatal: error, critical: error, panic: error, severe: error, fail: error, failed: error,
  failure: error, warn, warning: warn, info: key, notice: key, note: key, help: key, hint: key,
  debug: comment, trace: comment, ok: good, pass: good, passed: good, success: good,
};
const level = Object.keys(levels).join("|"), titled = level.replace(/\b\w/g, letter => letter.toUpperCase());
// Logs, stack traces, test results and command output, in any mix. Unlabelled code lands here
// too, so an error needs the punctuation of a report. A call such as new Error() has none.
const output = grammar(
  [comment, /(?<![\w.-])\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)?(?!\w)|(?<![\w:.])\d\d:\d\d:\d\d(?:[.,]\d+)?(?![\w:])/],
  [error, /(?<![\w$.])[\w$.]*(?:Error|Exception|Interrupt)(?=$|[:)]| \[| in )|\bERR!|\bpanicked\b|\bTraceback\b[^:]*|[✗✘✖❌]|(?<!\S)[1-9]\d* (?:failed|failures?|errors?)\b/],
  [warn, /(?<!\S)[1-9]\d* warnings?\b|⚠/], [good, /[✓✔✅]|(?<!\S)\d+ pass(?:ed|ing)\b|\bok(?=$|\. )/],
  [token => levels[token.toLowerCase()],
    new RegExp(`\\b(?:${level.toUpperCase()})\\b|\\b(?:${level}|${titled})(?=[\\]:[!])|(?<=\\blevel=)(?:${level})\\b`)],
  [key, /\bFile "[^"]*", line \d+|(?<![\w@.~\/\\+:-])(?:file:\/\/)?[\w@.~\/\\+-]+\.\w+(?::\d+){1,2}(?!\w)/],
  [name, /(?<=^\s*at (?:async |new )?)[^\s(]+(?=\s?\()|(?=[^\s:])(?<=^\s*\d+: +)\S+::\S+/],
  [string, /(?<!\\)"[^"\\]*(?:\\.[^"\\]*)*"/], [key, /(?<![\w.-])[\w.-]+(?==\S)|^\s*(?:- )?[A-Za-z_][\w.-]*(?=: )/]);
const diff = grammar(["hunk", /^(?:@@|(?:---|\+\+\+) (?:[ab]\/|\S+(?:\t.*)?$)).*/],
  [comment, /^(?:diff |index |Index: |={3}|(?:old|new) mode |(?:new|deleted) file |similarity |rename |copy |Binary |\\ ).*/],
  ["added", /^\+.*/], ["removed", /^-.*/]);

const grammars = new Map([
  ["js jsx mjs cjs javascript json5 ts tsx mts cts typescript", js], ["json jsonc jsonl ndjson", json],
  ["rust rs", rust], ["python python3 py pyi", python], ["go golang", go], ["ruby rb elixir ex exs r julia jl perl pl", ruby],
  ["c h cpp c++ cc hpp cs csharp c# dart groovy java kotlin kt objc objective-c php proto scala swift zig", c],
  ["sql mysql postgres postgresql psql sqlite", sql], ["css less scss", css], ["html svelte svg vue xhtml xml", markup],
  ["markdown md mdx", markdown], ["conf dockerfile dotenv env hcl ini makefile make properties terraform tf toml yaml yml", config],
  ["bash fish sh shell zsh", shell], ["diff patch", diff],
  ["console log logs output plaintext shell-session shellsession stacktrace terminal text traceback txt", output],
].flatMap(([names, rules]) => names.split(" ").map(alias => [alias, rules])));

const patch = /^(?:diff --git |--- (?:a\/|\/dev\/null)|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/;
const record = /^\s*(?:"[^"\\]*(?:\\.[^"\\]*)*"\s*:|\{\s*"|\[\s*[{"])/, element = /^\s*<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/;

function scan(line, { rules, pattern }, open) {
  const tokens = [];
  let from = 0, to = 0, next;
  for (;;) {
    if (open) {
      open.end.lastIndex = to;
      const closed = open.end.test(line);
      to = closed ? open.end.lastIndex : line.length;
      if (to > from) tokens.push([open.kind, from, to]);
      if (!closed) return { tokens, open };
      open = undefined;
    }
    pattern.lastIndex = to;
    const match = pattern.exec(line);
    if (!match) return { tokens, open: next };
    const [token] = match, [kind, , end] = rules[match.indexOf(token, 1) - 1];
    from = match.index;
    to = pattern.lastIndex;
    if (end instanceof RegExp) {
      open = { kind, end };
      continue;
    }
    if (end) next = { kind: string, end: end(token) };
    const type = typeof kind === "function" ? kind(token, line, from) : kind;
    if (type) tokens.push([type, from, to]);
  }
}

// Terminal text mixes prompts, patches, records and logs, so choose its rules line by line.
function read(line, { rules, open, more, left }) {
  if (!open && (rules === shell || rules === diff) && prompt.test(line)) rules = output;
  if (rules === output && patch.test(line)) rules = diff;
  let use = rules;
  if (rules === output) {
    if (more || prompt.test(line)) use = shell;
    else if (record.test(line)) use = json;
    else if (element.test(line)) use = markup;
  }
  const { tokens, open: rest } = scan(line, use, open);
  left -= tokens.length + 1;
  return { tokens, state: left > 0 ? {
    rules, left, open: use === rules ? rest : undefined, more: use !== rules && use === shell && line.endsWith("\\"),
  } : undefined };
}

// An unlabelled block reads as terminal output. An unknown language stays plain.
export function startSyntax(language) {
  const rules = language ? grammars.get(/^[\w+#-]*/.exec(language.toLowerCase())[0]) : output;
  return rules && { rules, left: spanLimit };
}

// Append one line as a single child and return the state for the next. No state means plain text.
export function paintLine(parent, line, state, lead = "") {
  const head = line.length > lineLimit ? line.slice(0, lineLimit).replace(/[\ud800-\udbff]$/, "") : line;
  const { tokens, state: next } = state ? read(head, state) : { tokens: [] };
  if (!tokens.length) {
    parent.append(lead + line);
    return next;
  }
  const row = document.createElement("span");
  let at = 0, text = lead;
  for (const [kind, from, to] of tokens) {
    text += line.slice(at, from);
    if (text) row.append(text);
    const span = document.createElement("span");
    span.className = kind;
    span.textContent = line.slice(from, to);
    row.append(span);
    at = to;
    text = "";
  }
  if (at < line.length) row.append(line.slice(at));
  parent.append(row);
  return next;
}

// Repaint finished text in place, such as a command or a tool result.
export function highlight(node, language = "", text = node.textContent) {
  let state = startSyntax(language);
  node.replaceChildren();
  text.split("\n").forEach((line, i) => { state = paintLine(node, line, state, i ? "\n" : ""); });
}
