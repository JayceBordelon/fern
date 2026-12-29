// Text from models, tools and files, made safe to show on one line or in a paragraph.
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g
const cut = (text: string, max: number) => text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, "")

export const safeText = (value: unknown) => typeof value === "string" ? value.replace(unsafe, " ") : ""
export const clean = (value: unknown, max = 8000) => cut(safeText(value).trim(), max)
export const line = (value: unknown, max = 160) => cut(clean(value, max * 4).replace(/\s+/g, " "), max)
// Source code keeps every column, so a control character leaves a mark.
export const visibleText = (text: string) => text.replace(unsafe, "\ufffd")

export function cleanTerminal(text: string) {
  if (!text.includes("\x1b") && !text.includes("\x9b")) return text
  // Skip OSC (including terminal hyperlinks) and CSI, even across partial frames.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b/g, "")
}

// Reindent valid JSON without changing precision, duplicate keys or escapes.
export function prettyJSON(text: string, limit = 65536) {
  if (text.length > limit || !/^\s*[[{]/.test(text)) return
  try {
    JSON.parse(text)
  } catch {
    return
  }
  let indent = "", output = ""
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|\[\s*\]|\{\s*\}|[^\s]/g)) {
    if (token === "{" || token === "[") {
      if (indent.length >= 64) return
      indent += "  "
      output += token + "\n" + indent
    } else if (token === "}" || token === "]") {
      indent = indent.slice(2)
      output += "\n" + indent + token
    } else if (token === ",") output += ",\n" + indent
    else if (token === ":") output += ": "
    else output += token
  }
  return output
}
