// Draws what a terminal would print: names, square lines and a sign for each state, in the look of the agents panel.
import { CaretRightIcon, CheckIcon, CircleHalfIcon, CircleIcon, ProhibitIcon, QuestionIcon, XIcon } from '@phosphor-icons/react/ssr'
import { draw } from '../icons.mjs'

// The ways a line takes from the middle of its cell: to the left, right, top or bottom. Double lines are the borders of a window.
const thin = { '─': 'lr', '│': 'tb', '┌': 'rb', '┐': 'lb', '└': 'tr', '┘': 'tl', '├': 'tbr', '┤': 'tbl', '◀': 'r', '▶': 'l', '▼': 't' }
const double = { '═': 'lr', '║': 'tb', '╔': 'rb', '╗': 'lb', '╚': 'tr', '╝': 'tl', '╦': 'lrb', '╩': 'lrt' }
const arrows = { '◀': (cell) => `M${round(1 - cell / 2)} 0l5-3.5v7z`, '▶': (cell) => `M${round(cell / 2 - 1)} 0l-5-3.5v7z`, '▼': () => 'M0 4l-3.5-5h7z' }
const signs = {
  '○': [CircleIcon, 'bold', 'quiet'],
  '◐': [CircleHalfIcon, 'fill', 'text'],
  '●': [CircleIcon, 'fill', 'text'],
  '¿': [QuestionIcon, 'bold', 'text'],
  '✓': [CheckIcon, 'bold', 'finished'],
  '✕': [XIcon, 'bold', 'failed'],
  '⊘': [ProhibitIcon, 'bold', 'quiet'],
  '›': [CaretRightIcon, 'bold', 'accent'],
}
const drawn = Object.keys({ ...thin, ...double, ...signs }).join('')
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

// For the text column of the docs and for a phone. Every drawing is as wide as its kind, so the text has one size on all pages.
export const WIDE = { size: 13, line: 28, columns: 86 }
export const NARROW = { size: 12, line: 20, columns: 48 }

// `names` are words that are as bright as the name of a state after its sign, each the first time it stands there.
export function tree(art, { size, line, columns, names = [] }) {
  const rows = art.slice(1, -1).split('\n'), cell = size * 0.6, sign = size + 1
  const middle = (row) => (row + 0.5) * line, left = new Set(names)
  const lines = (ways, color) => {
    const goes = (row, column, way) => ways[rows[row][column]]?.includes(way)
    let path = ''
    for (let r = 0; r < rows.length; r++)
      for (const [from, to] of runs(columns, (c, end) => goes(r, c, end ? 'r' : 'l'))) path += `M${round(from * cell)} ${middle(r)}H${round(to * cell)}`
    for (let c = 0; c < columns; c++)
      for (const [from, to] of runs(rows.length, (r, end) => goes(r, c, end ? 'b' : 't'))) path += `M${round((c + 0.5) * cell)} ${from * line}V${to * line}`
    return path && `<path d="${path}" fill="none" stroke="var(--${color})" shape-rendering="crispEdges" vector-effect="non-scaling-stroke"/>`
  }
  const out = [lines(double, 'border'), lines(thin, 'edge')].filter(Boolean)
  rows.forEach((row, r) => {
    for (const { 0: name, index } of row.matchAll(/\S/gu)) {
      if (arrows[name]) out.push(`<path d="${arrows[name](cell)}" transform="translate(${round((index + 0.5) * cell)} ${middle(r)})" fill="var(--edge)"/>`)
      if (!signs[name]) continue
      const [icon, weight, color] = signs[name]
      out.push(draw(icon, { weight, size: sign, color: `var(--${color})`, x: round((index + 0.5) * cell - sign / 2), y: middle(r) - sign / 2 }))
    }
    for (const { 0: text, index } of row.matchAll(words)) {
      const color = signs[row[index - 2]]?.[2], failed = color === 'failed', bright = left.delete(text) || (color && color !== 'accent')
      const look = bright ? `fill="var(--${failed ? 'failed' : 'text'})" font-weight="var(--${failed ? 'strong' : 'medium'})"` : 'fill="var(--quiet)"'
      // The ID of an agent stays quiet beside its name, and the name of a tool is bright in any text.
      const body = text.replace(/ [wt]\d+$|\w+_\w+/g, (part) => `<tspan fill="var(--${part.includes('_') ? 'text' : 'quiet'})">${part}</tspan>`)
      out.push(`<text x="${round(index * cell)}" y="${round(middle(r) + size * 0.35)}" textLength="${round(text.length * cell)}" ${look}>${body}</text>`)
    }
  })
  // A window begins and ends with its border, which runs through the middle of a cell. A sign is wider than its cell and needs room.
  const room = round(double[rows[0][0]] ? (1 - cell) / 2 : (sign - cell) / 2)
  return {
    width: round(columns * cell + room + Math.min(room, 0)),
    height: rows.length * line,
    body: `<g transform="translate(${room})" font-family="var(--mono)" font-size="${size}">\n${out.join('\n')}\n</g>`,
  }
}
