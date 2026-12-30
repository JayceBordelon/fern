// Where the reader is in a file. A line survives another width and new text above it, and pixels do not. So whatever has lines
// marks them with `data-row`, and the hunks around them with `data-group`.
import type { Position } from "../../state/viewer"

// The first row that is not above the paper. Each one is below the one before it.
function firstRow(paper: HTMLElement, top: number) {
  const rows = paper.querySelectorAll<HTMLElement>("[data-row]")
  let from = 0, end = rows.length
  while (from < end) {
    const middle = (from + end) >> 1, bottom = rows[middle]?.getBoundingClientRect().bottom ?? 0
    if (bottom > top) end = middle
    else from = middle + 1
  }
  return rows[from]
}

export function find(paper: HTMLElement): Position {
  const { top } = paper.getBoundingClientRect(), listTop = paper.parentElement?.querySelector(".changed")?.scrollTop ?? 0, row = firstRow(paper, top)
  if (!row) return { top: paper.scrollTop, left: paper.scrollLeft, listTop }
  const group = row.closest<HTMLElement>("[data-group]")?.dataset["group"], { top: from, height } = row.getBoundingClientRect()
  return { place: { row: Number(row.dataset["row"]), px: top - from, tall: height, ...(group === undefined ? {} : { group: Number(group) }) }, listTop }
}

type Wanted = Position & { line?: number; hunk?: number; mode?: string }

const rowAt = (paper: HTMLElement, row: number, group?: number) =>
  paper.querySelector<HTMLElement>(`${group === undefined ? "" : `[data-group="${group}"] `}[data-row="${row}"]`)

// Scrolls to where the reader was, or to the lines that they were sent to.
export function reveal(paper: HTMLElement, item: Wanted | undefined) {
  if (!item) return
  const { place, line, hunk, top = 0, left = 0 } = item
  if (place) {
    const row = rowAt(paper, place.row, place.group)
    if (row) {
      // A line that wraps differently now has another height.
      const share = place.px > 0 && place.tall ? row.offsetHeight / place.tall : 1
      return scrollTo(paper, row, place.px * share)
    }
  }
  const start = hunk === undefined ? line !== undefined && lineAt(paper, line) : paper.querySelector<HTMLElement>(`[data-group="${hunk}"]`)
  if (start) return scrollTo(paper, start, hunk === undefined ? -paper.clientHeight / 3 : 0)
  paper.scrollTo(left, top)
}

const lineAt = (paper: HTMLElement, line: number) => paper.querySelector<HTMLElement>(`[data-line="${line}"]`)

// Goes to a line, unless it is in sight.
export function jump(paper: HTMLElement, line: number) {
  const row = lineAt(paper, line), { top, bottom } = paper.getBoundingClientRect(), place = row?.getBoundingClientRect()
  if (row && place && (place.top < top || place.bottom > bottom)) scrollTo(paper, row, -paper.clientHeight / 3)
}

const scrollTo = (paper: HTMLElement, node: HTMLElement, px: number) =>
  paper.scrollBy(0, node.getBoundingClientRect().top - paper.getBoundingClientRect().top + px)
