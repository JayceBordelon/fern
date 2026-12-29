// Which links in a reply may do something. Everything else stays text.
export interface FileRequest { path: string, line?: number, endLine?: number }
export interface Link { href: string, title: string, label: string, external: boolean }

// Keep link labels and viewer coordinates in agreement. Rust verifies the resolved path,
// including relative links from a rendered Markdown file.
function fileReference(href: string) {
  const decoded = decodeURIComponent(href)
  const path = /^file:\/\/\//i.test(href) ? decoded.slice(7) : decoded
  if (path.startsWith("//") || path !== path.trim() || /[\x00-\x1f\x7f\\]/.test(path)) return
  const match = /^([^:?#]+)(?:(#L|:)([1-9]\d*)(?:-L?([1-9]\d*)|:([1-9]\d*))?)?$/.exec(path)
  if (!match) return
  const [, name, separator, line, end, column] = match as (string | undefined)[]
  if (!name || separator === ":" && !/[./]/.test(name)) return
  if (line && !Number.isSafeInteger(+line) || end && (!Number.isSafeInteger(+end) || +end < +line!)) return
  return { name, line, end, column }
}

export function viewerLink(href: string, from = ""): FileRequest | undefined {
  try {
    const file = fileReference(href)
    if (!file) return
    const { name, line, end } = file
    const folder = name.startsWith("/") ? "" : from.slice(0, from.lastIndexOf("/") + 1)
    const request: FileRequest = { path: folder + name }
    if (line) request.line = +line
    if (end) request.endLine = +end
    return request
  } catch {
    return
  }
}

export function parseLink(href: string, label?: string): Link | undefined {
  const enclosed = href.startsWith("<") && href.endsWith(">")
  if (enclosed) href = href.slice(1, -1)
  let title = href
  const external = /^https:\/\/[^/?#]/i.test(href)
  if (!href || /[<>"`\\]/.test(href) || (!enclosed || external) && /\s/.test(href)) return
  try {
    const decoded = decodeURIComponent(href)
    if (/[\x00-\x1f\x7f\\]/.test(decoded)) return
    if (external) {
      const url = new URL(href)
      if (url.username || url.password) return
    } else {
      const file = fileReference(href)
      if (!file) return
      const { name, line, end, column } = file
      const location = line ? ":" + line + (end ? "-" + end : column ? ":" + column : "") : ""
      title = name + location
      label = label?.replace(/^`(.+)`$/, "$1")
      if (!label || label === href || label.includes("/")) label = name.split("/").filter(Boolean).at(-1) || name
      if (location) label = label.replace(/[:#]L?\d+(?:[-:]L?\d+)?$/, "") + location
    }
  } catch {
    return
  }
  return { href, title, label: label || href, external }
}
