// Draws what a terminal would print: names, square lines and a sign for each state, in the look of the agents panel.
import { CheckIcon, CircleHalfIcon, CircleIcon, ProhibitIcon, XIcon } from '@phosphor-icons/react/ssr'
import { draw } from '../icons.mjs'

// The ways a line takes from the middle of its cell: to the left, right, top or bottom.
const ways = { '─': 'lr', '│': 'tb', '└': 'tr', '├': 'tbr', '┐': 'lb', '┤': 'tbl', '┘': 'tl', '◀': 'r' }
const signs = {
  '○': [CircleIcon, 'bold', 'quiet'],
  '◐': [CircleHalfIcon, 'fill', 'text'],
  '●': [CircleIcon, 'fill', 'text'],
  '✓': [CheckIcon, 'bold', 'finished'],
  '✕': [XIcon, 'bold', 'failed'],
  '⊘': [ProhibitIcon, 'bold', 'quiet'],
}
const drawn = Object.keys({ ...ways, ...signs }).join('')
const words = new RegExp(`[^\\s${drawn}]+(?: [^\\s${drawn}]+)*`, 'g')
const round = (value) => +value.toFixed(2)

// Where lines run through a row or a column of cells. Each cell has two halves, and halves that touch are one line.
function runs(count, has) {
  const found = []
  for (let from = 0, to; from < count * 2; from = to + 1) {
    for (to = from; to < count * 2 && has(to >> 1, to % 2); to++);
    if (to > from) found.push([from / 2, to / 2])
  }
  return found
}

export function tree(art, { size, line }) {
  const rows = art.trim().split('\n'), columns = Math.max(...rows.map((row) => row.length)), cell = size * 0.6, sign = size + 1
  const goes = (row, column, way) => ways[rows[row][column]]?.includes(way), middle = (row) => (row + 0.5) * line
  const lines = [], out = []
  rows.forEach((row, r) => {
    for (const [from, to] of runs(columns, (c, end) => goes(r, c, end ? 'r' : 'l'))) lines.push(`M${round(from * cell)} ${middle(r)}H${round(to * cell)}`)
    for (const { 0: name, index } of row.matchAll(/\S/gu)) {
      if (name === '◀') out.push(`<path d="M${round(index * cell + 1)} ${middle(r)}l5-3.5v7z" fill="var(--edge)"/>`)
      if (!signs[name]) continue
      const [icon, weight, color] = signs[name]
      out.push(draw(icon, { weight, size: sign, color: `var(--${color})`, x: round((index + 0.5) * cell - sign / 2), y: middle(r) - sign / 2 }))
    }
    for (const { 0: text, index } of row.matchAll(words)) {
      // The name of a state follows its sign. Beside it, only the names of tools are as bright.
      const [, , color] = signs[row[index - 2]] ?? [], failed = color === 'failed'
      const look = color ? `fill="var(--${failed ? 'failed' : 'text'})" font-weight="var(--${failed ? 'strong' : 'medium'})"` : 'fill="var(--quiet)"'
      out.push(`<text x="${round(index * cell)}" y="${round(middle(r) + size * 0.35)}" textLength="${round(text.length * cell)}" ${look}>${text.replace(/\w+_\w+/g, '<tspan fill="var(--text)">$&</tspan>')}</text>`)
    }
  })
  for (let c = 0; c < columns; c++)
    for (const [from, to] of runs(rows.length, (r, end) => goes(r, c, end ? 'b' : 't'))) lines.push(`M${round((c + 0.5) * cell)} ${from * line}V${to * line}`)
  // A sign is wider than its cell, so the first one needs some room.
  const room = round((sign - cell) / 2)
  return {
    width: round(columns * cell + room),
    height: rows.length * line,
    body: `<g transform="translate(${room})" font-family="var(--mono)" font-size="${size}">
<path d="${lines.join('')}" fill="none" stroke="var(--edge)" shape-rendering="crispEdges" vector-effect="non-scaling-stroke"/>
${out.join('\n')}
</g>`,
  }
}
