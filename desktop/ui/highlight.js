// Color source text one line at a time, so a stream repaints only its unfinished line.
// Spans wrap the text and never change it, which keeps copying and selection exact.
import { diff, languageOf, lines, output, prompt, rulesFor, shell, string } from "./highlight.languages.js";

// A reply can hold anything. Bound the matching per line, the nesting and the spans per block.
const lineLimit = 2000, spanLimit = 8000, fileLimit = 40000, depthLimit = 24;

const patch = /^(?:diff --git |--- (?:a\/|\/dev\/null)|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/;
const record = /^\s*(?:"[^"\\]*(?:\\.[^"\\]*)*"\s*:|\{\s*"|\[\s*[{"])/, element = /^\s*<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/;

// The stack holds the grammars entered so far. The open token runs until its own end.
function scan(line, rules, open, stack) {
  const tokens = [];
  let from = 0, to = 0, next;
  const add = kind => {
    if (!kind || to <= from) return;
    const last = tokens.at(-1);
    if (last?.[0] === kind && last[2] === from) last[2] = to;
    else tokens.push([kind, from, to]);
  };
  for (;;) {
    if (open) {
      open.end.lastIndex = to;
      const closed = open.end.test(line);
      to = closed ? open.end.lastIndex : line.length;
      add(open.kind);
      if (!closed) return { tokens, open, stack };
      open = undefined;
    }
    const at = to, { rules: list, pattern, fill } = stack.at(-1) ?? rules;
    pattern.lastIndex = to;
    const match = pattern.exec(line);
    if (fill) {
      from = at;
      to = match ? match.index : line.length;
      add(fill);
    }
    if (!match) {
      const ends = stack.findIndex(({ line }) => line);
      return { tokens, open: next, stack: ends < 0 ? stack : stack.slice(0, ends) };
    }
    const [token] = match, [kind, , then] = list[match.indexOf(token, 1) - 1];
    from = match.index;
    to = pattern.lastIndex;
    // An escape can end in the middle of an emoji.
    if ((line.charCodeAt(to) & 0xfc00) === 0xdc00) to++;
    if (then instanceof RegExp) {
      open = { kind, end: then };
      continue;
    }
    if (typeof then === "function") next = { kind: string, end: then(token) };
    else if (then) {
      const enter = then.push ?? then.swap;
      if (!then.push) stack = stack.slice(0, -1);
      if (enter && stack.length < depthLimit) stack = [...stack, enter(token)];
    }
    add(typeof kind === "function" ? kind(token, line, from) : kind);
  }
}

// Terminal text mixes prompts, patches, records and logs, so choose its rules line by line.
function read(line, { rules, open, stack, more, left }) {
  const log = output();
  if (!open && !stack.length && (rules === shell() || rules === diff()) && prompt.test(line)) rules = log;
  if (rules === log && patch.test(line)) rules = diff();
  let use = rules;
  if (rules === log) {
    if (more || prompt.test(line)) use = shell();
    else if (record.test(line)) use = lines.json();
    else if (element.test(line)) use = lines.markup();
  }
  const { tokens, open: rest, stack: inner } = scan(line, use, open, stack);
  left -= tokens.length + 1;
  return { tokens, state: left > 0 ? {
    rules, left, open: use === rules ? rest : undefined, stack: use === rules ? inner : [],
    more: use !== rules && use === shell() && line.endsWith("\\"),
  } : undefined };
}

const begin = (rules, left = spanLimit) => rules && { rules, left, stack: [] };

// An unlabelled block reads as terminal output. An unknown language stays plain.
export const startSyntax = language => begin(language ? rulesFor(language) : output());

// A file goes by its name or its first line, and an unknown one stays plain.
export function fileSyntax(path, text) {
  const language = languageOf(path, text);
  return begin(language ? rulesFor(language) : undefined, fileLimit);
}
const cut = line => line.length > lineLimit ? line.slice(0, lineLimit).replace(/[\ud800-\udbff]$/, "") : line;

// Read lines without drawing them, so a window in the middle of a file starts with the right colors.
export function skipLines(lines, state) {
  for (const line of lines) if (state) state = read(cut(line), { ...state, left: fileLimit }).state;
  return state && { ...state, left: fileLimit };
}

// Append one line as a single child and return the state for the next. No state means plain text.
export function paintLine(parent, line, state, lead = "") {
  const head = cut(line);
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
