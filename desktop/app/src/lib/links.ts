// Which links in a reply may do something. Everything else stays text.
export interface FileRequest { path: string, line?: number }
export interface Link { href: string, title: string, label: string, external: boolean }

// The label of a link and the line that opens come from the same place. The shell checks the path.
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

export function fileLink(href: string): FileRequest | undefined {
  try {
    const file = fileReference(href)
    if (!file) return
    return file.line ? { path: file.name, line: +file.line } : { path: file.name }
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
