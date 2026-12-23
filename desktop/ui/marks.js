// One plant for the whole app. The logo is a fern in the shape of an f. A closed branch is a curled
// fiddlehead and an open one is its unfurled frond. The pairs do the same for every branch at once.
const curled="M7.5 21V11.5A7.5 7.5 0 0 1 15 4a5.2 5.2 0 0 1 5.2 5.2 4.2 4.2 0 0 1-4.2 4.2 3 3 0 0 1-3-3 1.9 1.9 0 0 1 1.9-1.8"
const curledPair="M10 21V11.5A4.7 4.7 0 0 0 5.3 6.8A3.2 3.2 0 0 0 2.2 10 2.6 2.6 0 0 0 4.8 12.6 1.6 1.6 0 0 0 6.3 11M14 21V11.5A4.7 4.7 0 0 1 18.7 6.8 3.2 3.2 0 0 1 21.8 10 2.6 2.6 0 0 1 19.2 12.6 1.6 1.6 0 0 1 17.7 11"
const frond=["M12 21.5V6","M12 7.5Q8.8 4.8 12 1.5 15.2 4.8 12 7.5ZM12 13Q10.6 7.3 4.6 7.6 6.3 13.3 12 13ZM12 13Q13.4 7.3 19.4 7.6 17.7 13.3 12 13ZM12 19Q10.3 12.7 3.2 13.3 5.3 19.3 12 19ZM12 19Q13.7 12.7 20.8 13.3 18.7 19.3 12 19Z"]
const frondPair=["M6.5 21V8M17.5 21V8","M6.5 9Q4.2 6.5 6.5 3.5 8.8 6.5 6.5 9ZM6.5 13.5Q5.6 9.5 1.5 9.7 2.6 13.7 6.5 13.5ZM6.5 13.5Q7.4 9.5 11.5 9.7 10.4 13.7 6.5 13.5ZM6.5 18.5Q5.6 14.5 1.5 14.7 2.6 18.7 6.5 18.5ZM6.5 18.5Q7.4 14.5 11.5 14.7 10.4 18.7 6.5 18.5ZM17.5 9Q15.2 6.5 17.5 3.5 19.8 6.5 17.5 9ZM17.5 13.5Q16.6 9.5 12.5 9.7 13.6 13.7 17.5 13.5ZM17.5 13.5Q18.4 9.5 22.5 9.7 21.4 13.7 17.5 13.5ZM17.5 18.5Q16.6 14.5 12.5 14.7 13.6 18.7 17.5 18.5ZM17.5 18.5Q18.4 14.5 22.5 14.7 21.4 18.7 17.5 18.5Z"]
// The logo on the 24 unit grid. index.html has the same shapes in parts, so the thinking line can move them.
export const fern=['<path stroke-width="2.7" d="M9 21.5V8.2A4.7 4.7 0 0 1 13.7 3.5 3.2 3.2 0 0 1 16.9 6.7 1.9 1.9 0 0 1 15 8.3"/>',
  '<path class="leaf" d="M9 12.5Q7 8.3 2.7 10.5 4.9 14.7 9 12.5ZM9 12.5Q12.1 15.6 15.3 12.5 12.1 9.4 9 12.5ZM9 16.6Q7.5 12.9 3.9 14.5 5.4 18.2 9 16.6ZM9 20.3Q7.9 17.2 4.9 18.5 6 21.6 9 20.3Z"/>',
  '<circle class="bud" cx="15" cy="8.3" r="1.75"/>'].join("")
const glyphs = {
  leftPanel:"M9 4v16M6 4h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V7q0-3 3-3Z",
  openFile:"M13.5 3H7Q4.5 3 4.5 5.5v13Q4.5 21 7 21h10q2.5 0 2.5-2.5V9ZM13.5 3v6h6M10 12.5l-2.5 2.5 2.5 2.5m4-5 2.5 2.5-2.5 2.5",
  closeFile:"M13.5 3H7Q4.5 3 4.5 5.5v13Q4.5 21 7 21h10q2.5 0 2.5-2.5V9ZM13.5 3v6h6M8 12.5l2.5 2.5L8 17.5m8-5-2.5 2.5 2.5 2.5",
  x:"m6 6 12 12M18 6 6 18",
  clock:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6.5V12l3.5 2",
  curled, frond, unfold:curledPair, fold:frondPair,
  unrouted:"M5 3h14M5 21h14M7 3v3q0 3 5 6 5-3 5-6V3M7 21v-3q0-3 5-6 5 3 5 6v3m-7-3h4",
  locate:"M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-6 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM12 2v4m0 12v4M2 12h4m12 0h4",
  choices:"M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11",
  check:"m5 12 4 4 10-10",
}
const markup = name => '<svg class="sym" viewBox="0 0 24 24" aria-hidden="true">' +
  (name==="leftPanel"?'<path d="'+glyphs[name]+'"/><path fill="none" stroke="none" d="M4 5h5v14H4Z"/>':
  name === "fern" ? fern : [glyphs[name]].flat().map((d,leaves) => '<path '+(leaves ? 'class="leaf" ' : "")+'d="'+d+'"/>').join("")) + '</svg>'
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
  toggle.append(icon("curled"),icon("frond"))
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
