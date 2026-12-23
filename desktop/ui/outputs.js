// The provider's original reply stays available through Copy response.
import {highlight} from "./highlight.js";
import {renderMarkdown} from "./markdown.js";

export function cleanTerminal(text) {
  if (!text.includes("\x1b") && !text.includes("\x9b")) return text;
  // Skip OSC (including terminal hyperlinks) and CSI, even across partial frames.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b/g, "");
}

// Reindent valid JSON without changing precision, duplicate keys or escapes.
export function prettyJSON(text, limit = 65536) {
  if (text.length > limit || !/^\s*[[{]/.test(text)) return;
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
    renderMarkdown(article, "~~~json\n" + json + "\n~~~");
    return;
  }
  for (const block of article.querySelectorAll(".codeblock")) {
    const code = block.querySelector("pre code");
    const language = block.querySelector(".codebar span").textContent.toLowerCase();
    switch (language) {
      case "json": {
        // Text that is already formatted keeps its nodes, and with them the reader's selection.
        const formatted = prettyJSON(code.textContent);
        if (formatted && formatted !== code.textContent) highlight(code, language, formatted);
        break;
      }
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
