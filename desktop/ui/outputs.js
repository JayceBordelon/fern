// The provider's original reply stays available through Copy response.
import {renderMarkdown} from "./markdown.js";

export function cleanTerminal(text) {
  if (!text.includes("\x1b") && !text.includes("\x9b")) return text;
  // Skip OSC (including terminal hyperlinks) and CSI, even across partial frames.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b/g, "");
}

// Reindent valid JSON without changing precision, duplicate keys or escapes.
export function prettyJSON(text) {
  if (text.length > 65536 || !/^\s*[[{]/.test(text)) return;
  try { JSON.parse(text); } catch { return; }
  let indent = "", output = "";
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|\[\s*\]|\{\s*\}|[^\s]/g)) {
    if (token === "{" || token === "[") {
      if (indent.length >= 64) return;
      indent += "  ";
      output += token + "\n" + indent;
    } else if (token === "}" || token === "]") {
      indent = indent.slice(2);
      output += "\n" + indent + token;
    } else if (token === ",") output += ",\n" + indent;
    else if (token === ":") output += ": ";
    else output += token;
  }
  return output;
}

function diff(code) {
  const lines = code.textContent.split("\n");
  if (lines.length > 4000) return;
  const fragment = document.createDocumentFragment();
  lines.forEach((line, i) => {
    const row = document.createElement("span");
    row.className = /^(@@|--- |\+\+\+ )/.test(line) ? "hunk" :
      line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "";
    row.textContent = line + (i < lines.length - 1 ? "\n" : "");
    fragment.append(row);
  });
  code.replaceChildren(fragment);
}

async function equation(node, source) {
  if (!source || source.length > 4096) return;
  try {
    const {default: temml} = await import("./vendor/temml.mjs");
    const math = document.createElement("div");
    math.className = "equation";
    temml.render(source, math, {displayMode:true, trust:false, throwOnError:true, maxExpand:250, maxSize:[20,20]});
    if (node.isConnected) node.replaceWith(math);
  } catch { /* Keep the readable source when the notation is unsupported. */ }
}

// Run once after streaming or on replay. Never interpret text inside another fence.
export function formatOutput(article, source) {
  const text = cleanTerminal(source).trim();
  const json = prettyJSON(text);
  if (json) {
    renderMarkdown(article, "~~~json\n" + text + "\n~~~");
    article.querySelector("pre code").textContent = json;
    return;
  }
  for (const block of article.querySelectorAll(".codeblock")) {
    const code = block.querySelector("pre code");
    const language = block.querySelector(".codebar span").textContent.toLowerCase();
    switch (language) {
      case "json": {
        const formatted = prettyJSON(code.textContent);
        if (formatted) code.textContent = formatted;
        break;
      }
      case "patch":
      case "diff": diff(code); break;
      case "math":
      case "latex": void equation(code.parentNode, code.textContent); break;
    }
  }
  if (!text.includes("$$") && !text.includes("\\[")) return;
  for (const p of article.querySelectorAll("p")) {
    if (p.querySelector("code,button")) continue;
    const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])$/.exec(p.textContent);
    if (match) void equation(p, match[1] || match[2]);
  }
}
