import { paintLine, startSyntax } from "./highlight.js";

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

// Keep link labels and viewer coordinates in agreement. Rust verifies the
// resolved path, including relative links from a rendered Markdown file.
function fileReference(href) {
  const decoded = decodeURIComponent(href)
  const path = /^file:\/\/\//i.test(href) ? decoded.slice(7) : decoded
  if (path.startsWith("//") || path !== path.trim() || /[\x00-\x1f\x7f\\]/.test(path)) return
  const match = /^([^:?#]+)(?:(#L|:)([1-9]\d*)(?:-L?([1-9]\d*)|:([1-9]\d*))?)?$/.exec(path)
  if (!match) return
  const [, name, separator, line, end, column] = match
  if (separator === ":" && !/[./]/.test(name)) return
  if (line && !Number.isSafeInteger(+line) || end && (!Number.isSafeInteger(+end) || +end < +line)) return
  return {name, line, end, column}
}

export function viewerLink(href, from = "") {
  try {
    const file = fileReference(href)
    if (!file) return
    const {name, line, end} = file
    const folder = name.startsWith("/") ? "" : from.slice(0, from.lastIndexOf("/") + 1)
    const request = {path: folder + name}
    if (line) request.line = +line
    if (end) request.endLine = +end
    return request
  } catch {
    return
  }
}

function link(href, label) {
  const enclosed = href.startsWith("<") && href.endsWith(">");
  if (enclosed) href = href.slice(1, -1);
  let title = href;
  const external = /^https:\/\/[^/?#]/i.test(href);
  if (!href || /[<>"`\\]/.test(href) || ((!enclosed || external) && /\s/.test(href))) return;
  try {
    const decoded = decodeURIComponent(href);
    if (/[\x00-\x1f\x7f\\]/.test(decoded)) return;
    if (external) {
      const url = new URL(href);
      if (url.username || url.password) return;
    } else {
      const file = fileReference(href)
      if (!file) return
      const {name, line, end, column} = file
      const location = line ? ":" + line + (end ? "-" + end : column ? ":" + column : "") : "";
      title = name + location;
      label = label?.replace(/^`(.+)`$/, "$1");
      if (!label || label === href || label.includes("/")) label = name.split("/").filter(Boolean).at(-1) || name;
      if (location) label = label.replace(/[:#]L?\d+(?:[-:]L?\d+)?$/, "") + location;
    }
  } catch {
    return;
  }
  const button = element("button");
  button.type = "button";
  button.className = "fern-link";
  button.title = title;
  if (external && label) inline(button, label, undefined, false);
  else button.textContent = label || href;
  button.onclick = () => {
    const target = !external && button.closest?.(".viewer-markdown") || document
    target.dispatchEvent(new CustomEvent("fern-link", {detail: {href}}))
  }
  return button;
}

const codeSpan = /(`+)(?!`)(.+?)(?<!`)\1(?!`)/y;
const markdownLink = /!?\[([^\[\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/y;

// Only paired markers and validated destinations create elements.
function inline(parent, text, endOffset, links = true) {
  // Only paired markers consume text. Keep unmatched openers literal while streaming.
  const open = [], parts = [];
  // Leave punctuation in the tail, without splitting a delimiter run or escape.
  const separator = /(?:(?![\\`*_~\[])\p{P})*\s/uy;
  let tail, unfinished = false;
  function fill(node, start, end, from) {
    for (let i = from; i < parts.length; i++) {
      const part = parts[i];
      if (part.start > start) node.append(text.slice(start, part.start));
      node.append(part.node);
      start = part.end;
      separator.lastIndex = start;
      if (endOffset && node === parent && !open.length && !unfinished && separator.test(text)) {
        tail = { group: parent, count: parent.childNodes.length, offset: endOffset - text.length + start };
      }
    }
    parts.length = from;
    if (start < end) node.append(text.slice(start, end));
  }
  const tokens = /\\(?:`+|\*+|_+|~+|\[|<|\\)|\n|`+|!?\[|<[^<>\n]*>|<|(?<![^\s*_~])(?:https:\/\/|file:\/\/\/)[^\s<>"`]+|\*+|_+|~+/gi;
  let match;
  while ((match = tokens.exec(text))) {
    const [token] = match;
    let start = match.index;
    if (token[0] === "\\") continue;
    if (token === "\n") {
      parts.push({ start, end: tokens.lastIndex, node: element("br") });
      continue;
    }
    if (token[0] === "`") {
      codeSpan.lastIndex = start;
      const code = codeSpan.exec(text);
      if (!code) unfinished = true;
      else {
        tokens.lastIndex = codeSpan.lastIndex;
        parts.push({ start, end: tokens.lastIndex, node: element("code", code[2]) });
      }
      continue;
    }
    if (!/^[*_~]/.test(token)) {
      if (!links) continue;
      let href, label;
      if (token.endsWith("[")) {
        markdownLink.lastIndex = start;
        const pair = markdownLink.exec(text);
        if (!pair) {
          unfinished = true;
          continue;
        }
        tokens.lastIndex = markdownLink.lastIndex;
        if (token === "![") continue;
        label = pair[1];
        href = pair[2].replace(/\s+"[^"]*"$/, "");
      } else if (token[0] === "<") {
        if (token === "<") unfinished = true;
        if (!/^<(?:https:\/\/|file:\/\/\/)/i.test(token)) continue;
        href = token;
      } else {
        href = token.replace(/[.,;:!?}\]]+$/, "");
        if (open.length) href = href.replace(/[*_~]+$/, "");
        if (!href.includes("(")) href = href.replace(/\)+$/, "");
        tokens.lastIndex = start + href.length;
      }
      const node = link(href, label);
      if (node) parts.push({ start, end: tokens.lastIndex, node });
      continue;
    }
    const end = tokens.lastIndex;
    if (token.length > 3 || (token[0] === "~" && token !== "~~")) continue;
    const word = token[0] === "_" ? /\w/ : null;
    if (!/\s/.test(text[start - 1]) && !word?.test(text[end] ?? "")) {
      while (start < end && open.length && text.startsWith(open.at(-1).mark, start)) {
        const { mark, index, from } = open.pop();
        const node = element(mark === "~~" ? "del" : mark.length === 2 ? "strong" : "em");
        fill(node, index + mark.length, start, from);
        start += mark.length;
        parts.push({ start: index, end: start, node });
      }
    }
    if (end < text.length && !/\s/.test(text[end]) && !word?.test(text[start - 1] ?? "")) {
      // Bound DOM depth even for long runs of unmatched openers.
      while (start < end && open.length < 32) {
        const mark = text.slice(start, end - start === 3 ? start + 1 : end);
        open.push({ mark, index: start, from: parts.length });
        start += mark.length;
      }
    }
  }
  fill(parent, 0, text.length, 0);
  return { tail, pending: open.length > 0 };
}

export async function copyCode(text) {
  // WebKit needs the selection and copy command inside the original click.
  if (document.execCommand) {
    const focus = document.activeElement;
    const field = element("textarea");
    field.readOnly = true;
    field.value = text;
    field.className = "copy-field";
    document.body.append(field);
    try {
      field.focus({ preventScroll: true });
      field.select();
      field.setSelectionRange(0, text.length);
      if (document.execCommand("copy")) return;
    } catch {
      // The host may only allow the Clipboard API.
    } finally {
      field.remove();
      focus?.focus({ preventScroll: true });
    }
  }
  await navigator.clipboard.writeText(text);
}

function codeBlock(language) {
  const block = element("div"), bar = element("div"), pre = element("pre");
  const code = element("code");
  block.className = "codeblock";
  bar.className = "codebar";
  const button = element("button", "Copy");
  button.type = "button";
  button.setAttribute("aria-live", "polite");
  let timer;
  button.onclick = async () => {
    try {
      await copyCode(code.textContent);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy failed";
    }
    clearTimeout(timer);
    timer = setTimeout(() => { button.textContent = "Copy"; }, 1600);
  };
  bar.append(element("span", language || "Code"), button);
  pre.append(code);
  block.append(bar, pre);
  return { block, code };
}

function cells(line) {
  const parts = [];
  const tokens = /`+|\\\||\|/g;
  let match, start = line.startsWith("|") ? 1 : 0;
  tokens.lastIndex = start;
  while ((match = tokens.exec(line))) {
    if (match[0] === "|") {
      parts.push(line.slice(start, match.index));
      start = tokens.lastIndex;
    } else if (match[0][0] === "`") {
      codeSpan.lastIndex = match.index;
      if (codeSpan.test(line)) tokens.lastIndex = codeSpan.lastIndex;
    }
  }
  if (start < line.length) parts.push(line.slice(start));
  return parts.map(part => part.trim().replaceAll("\\|", "|"));
}

function tableHeader(line, next) {
  const divider = cells(next.trim());
  if (!divider.length || !divider.every(cell => /^:?-+:?$/.test(cell))) return;
  const header = cells(line);
  if (header.length !== divider.length) return;
  const align = divider.map(cell => !cell.endsWith(":") ? "" : cell.startsWith(":") ? "center" : "right");
  return { header, align };
}

function tableRow(parent, tag, parts, align) {
  const row = element("tr");
  for (const [index, part] of parts.entries()) {
    const cell = element(tag);
    if (align[index]) cell.className = align[index];
    inline(cell, part);
    row.append(cell);
  }
  parent.append(row);
}

const rule = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

// Consume just the indentation and quote markers belonging to the open blocks.
function continuation(raw, stack) {
  let depth = 0;
  for (const frame of stack) {
    const line = raw.trimStart();
    if (frame.list) {
      const indent = raw.length - line.length;
      if (line && indent <= frame.indent) break;
      raw = raw.slice(Math.min(indent, frame.width));
    } else {
      if (!line.startsWith(">")) break;
      raw = line.replace(/^> ?/, "");
    }
    depth++;
  }
  return { raw, depth };
}

function blocks(container, stack, raw, depth) {
  let list = stack[depth]?.list;
  stack.length = depth;
  let parent = stack.at(-1)?.node ?? container;
  while (stack.length < 32) {
    const line = raw.trimStart();
    if (line.startsWith(">")) {
      const node = element("blockquote");
      parent.append(node);
      stack.push({ node });
      parent = node;
      raw = line.replace(/^> ?/, "");
    } else {
      const item = /^(?:[-+*]|(\d{1,9})[.)])\s+/.exec(line);
      if (!item || rule.test(line)) break;
      const tag = item[1] ? "ol" : "ul";
      if (list?.localName !== tag) {
        list = element(tag);
        if (item[1]) list.start = Number(item[1]);
        parent.append(list);
      }
      const node = element("li"), indent = raw.length - line.length;
      list.append(node);
      stack.push({ node, list, indent, width: indent + item[0].length });
      parent = node;
      raw = line.slice(item[0].length);
    }
    list = null;
  }
  return { parent, line: raw.trim() };
}

function task(entry, line) {
  const match = /^\[([ xX])\](?:\s+|$)/.exec(line);
  if (!match) return line;
  const box = element("input");
  box.type = "checkbox";
  box.checked = match[1] !== " ";
  box.disabled = true;
  box.setAttribute("aria-label", "Task");
  entry.className = "task";
  entry.append(box);
  return line.slice(match[0].length);
}

const streams = new WeakMap();

function trimGroup({ group, count }) {
  while (group && group.childNodes.length > count) group.removeChild(group.lastChild);
}

export function renderMarkdown(container, text) {
  // Resume inside an open block, discarding only its unfinished tail.
  const previous = streams.get(container);
  if (previous?.text === text && previous.end === container.lastElementChild) return;
  // A new line or table pipe can change the block containing the span.
  const tail = previous?.tail;
  if (tail && previous.end === container.lastElementChild && text.startsWith(previous.text)) {
    const suffix = text.slice(tail.offset);
    if (!/[\n|]/.test(suffix)) {
      trimGroup(tail);
      const next = inline(tail.group, suffix.trimEnd(), text.trimEnd().length).tail;
      streams.set(container, { ...previous, text, tail: next ?? tail });
      return;
    }
  }
  let saved = { offset: 0, stack: [] };
  if (previous?.last?.parentNode === container &&
      text.startsWith(previous.text.slice(0, previous.offset + previous.lookahead))) {
    saved = previous;
    saved.counts.forEach(trimGroup);
    if (saved.replay) {
      trimGroup(saved.pending);
      inline(saved.group, saved.pending.text);
    }
  } else {
    container.replaceChildren();
  }

  let { offset, group, marker, syntax, align, pending } = saved;
  const stack = saved.stack.slice();
  const lines = text.slice(offset).split("\n");
  let sealed = 0, nextTail;
  for (let i = 0; i < lines.length;) {
    const wrap = pending;
    pending = null;
    const { raw, depth } = continuation(lines[i++].replace(/\r$/, ""), stack);
    if (depth < stack.length) group = marker = null;
    let parent = stack.at(-1)?.node ?? container, line = raw.trim();
    if (!marker && !(group?.localName === "tbody" && line.includes("|"))) {
      ({ parent, line } = blocks(container, stack, raw, depth));
      if (depth < stack.length) group = null;
    }
    const fence = /^(`{3,}|~{3,})\s*(\S*)/.exec(line);
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    let header;
    if (!marker && group?.localName !== "tbody" && line.includes("|") && lines[i]?.includes("|")) {
      const next = continuation(lines[i], stack);
      if (next.depth === stack.length) header = tableHeader(line, next.raw);
    }
    let lookahead = 0;
    if (marker) {
      if (line.startsWith(marker) && /^(`+|~+)$/.test(line)) {
        marker = group = null;
      } else {
        syntax = paintLine(group, raw, syntax, group.childNodes.length ? "\n" : "");
      }
    } else if (group?.localName === "tbody" && line.includes("|")) {
      tableRow(group, "td", cells(line), align);
    } else if (!line) {
      group = null;
    } else if (fence) {
      const { block, code } = codeBlock(fence[2]);
      parent.append(block);
      marker = fence[1];
      syntax = startSyntax(fence[2]);
      group = code;
    } else if (rule.test(line)) {
      parent.append(element("hr"));
      group = null;
    } else if (heading) {
      const title = element("h" + heading[1].length);
      inline(title, heading[2].replace(/\s+#+$/, ""));
      parent.append(title);
      group = null;
    } else if (header) {
      const table = element("table"), head = element("thead"), body = element("tbody");
      align = header.align;
      tableRow(head, "th", header.header, align);
      i++;
      table.append(head, body);
      const scroll = element("div");
      scroll.className = "table-scroll";
      scroll.tabIndex = 0;
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", "Table");
      scroll.append(table);
      parent.append(scroll);
      group = body;
    } else {
      // Revisit an open span only when a wrapped line could close it.
      if (wrap && group === wrap.group && /[*_~]/.test(line)) {
        // A correction to this line may need the unpaired text back.
        if (saved.pending?.group === group) saved = { ...saved, replay: true };
        trimGroup(wrap);
        line = wrap.text + "\n" + line;
      } else if (group === parent || group?.localName === "p") {
        group.append(element("br"));
        if (wrap) pending = { ...wrap, text: wrap.text + "\n" + line };
      } else if (parent !== container && !parent.childNodes.length) {
        group = parent;
        if (parent.localName === "li" && depth < stack.length) line = task(parent, line);
      } else {
        group = element("p");
        parent.append(group);
      }
      const end = i === lines.length && !/[\n|]/.test(line) ? text.trimEnd().length : 0;
      const count = group.childNodes.length;
      const result = inline(group, line, end);
      nextTail = result.tail;
      if (result.pending) pending = { group, count, text: line };
      // Reuse a potential table header only if its following line is unchanged.
      if (line.includes("|")) {
        if (i + 1 >= lines.length) continue;
        lookahead = lines[i].length + 1;
      }
    }
    if (i < lines.length) {
      // The unfinished line can append to any open list, quote or leaf block.
      const nodes = [container];
      for (const { node, list } of stack) {
        if (list) nodes.push(list);
        nodes.push(node);
      }
      if (group && group !== nodes.at(-1)) nodes.push(group);
      const counts = nodes.map(group => ({ group, count: group.childNodes.length }));
      saved = { last: container.lastElementChild, stack: stack.slice(), counts, group, marker, syntax, align, pending, lookahead };
      sealed = i;
    }
  }
  if (sealed) offset += lines.slice(0, sealed).join("\n").length + 1;
  streams.set(container, { ...saved, text, offset, tail: nextTail, end: container.lastElementChild });
}
