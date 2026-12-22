const singleLeaf="M4 20v-8a9 9 0 0 1 9-9h8v8a9 9 0 0 1-9 9H4Zm0 0-2 2M9 11.5h7"
const leafPair="M3 15V9a7 7 0 0 1 7-7h6M7 20v-7a7 7 0 0 1 7-7h7v7a7 7 0 0 1-7 7H7Zm0 0-2 2m6-9h6"
const inbox="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-6 3v-4q-1-1-1-2V7a3 3 0 0 1 3-3ZM9 11h6"
const glyphs = {
  leftPanel:"M9 4v16M6 4h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V7q0-3 3-3Z",
  rightPanel:"M15 4v16M6 4h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V7q0-3 3-3Z",
  x:"m6 6 12 12M18 6 6 18",
  clock:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6.5V12l3.5 2",
  bud:singleLeaf+"m-3.5-3.5v7", leafOpen:singleLeaf,
  unfold:leafPair+"m-3-3v6", fold:leafPair,
  inboxOpen:inbox+"m-3-3v6", inboxClose:inbox,
  unrouted:"M5 3h14M5 21h14M7 3v3q0 3 5 6 5-3 5-6V3M7 21v-3q0-3 5-6 5 3 5 6v3m-7-3h4",
  locate:"M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-6 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM12 2v4m0 12v4M2 12h4m12 0h4",
  openCard:"M6 3h12q2 0 2 2v14q0 2-2 2H6q-2 0-2-2V5q0-2 2-2ZM8 8h8m-8 4h8m-8 4h4",
  choices:"M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11",
  check:"m5 12 4 4 10-10",
  up:"M12 20V4m-6 6 6-6 6 6", descend:"M12 4v16m-6-6 6 6 6-6",
  across:"M4 12h16m-6-6 6 6-6 6", peer:"M5 5v6q0 4 4 4h10m-5-5 5 5-5 5",
  broadcast:"M12 4v15M7 8H5v11m-3-3 3 3 3-3m9-8h2v11m-3-3 3 3 3-3m-13 0 3 3 3-3",
}
const markup = name => '<svg class="sym" viewBox="0 0 24 24" aria-hidden="true">' +
  (name==="leftPanel"||name==="rightPanel"?'<path d="'+glyphs[name]+'"/><path fill="none" stroke="none" d="'+(name==="leftPanel"?"M4 5h5v14H4Z":"M15 5h5v14h-5Z")+'"/>':
  name === "leaf" ? '<path d="M11.5 21v-8"/><path class="leaf pale" d="M11.5 17Q2 17 2 8Q11.5 8 11.5 17Z"/><path class="leaf" d="M11.5 13Q11.5 2.5 22 2.5Q22 13 11.5 13Z"/>' : '<path d="' + glyphs[name] + '"/>') + '</svg>'
export const label = (button,name,hint=name) => {
  button.title = hint
  button.setAttribute("aria-label",name)
}

export function element(tag, name = "", text) {
  const node = document.createElement(tag)
  if (name) node.className = name
  if (text != null) node.textContent = text
  return node
}

// Only static glyphs enter the SVG template. Stream text uses textContent.
export function icon(name) {
  const span = element("span","glyph")
  span.innerHTML = markup(name)
  return span
}

export function leafToggle() {
  const toggle = element("span","leaf-toggle")
  toggle.append(icon("bud"),icon("leafOpen"))
  return toggle
}

const labs = {gpt:"openai",gemini:"gemini",sonnet:"claude",opus:"claude",fable:"claude",haiku:"claude"}
export const lab = family => labs[family] || ""
export function mark(family) {
  const name = lab(family)
  if (!name) return icon("unrouted")
  const logo = element("span","lab "+name)
  logo.setAttribute("aria-hidden","true")
  return logo
}

export function person(row) {
  const name = element("span","person")
  name.append(mark(row.family),element("span","",row.role))
  if (row.id) name.append(element("code","",row.id))
  return name
}
