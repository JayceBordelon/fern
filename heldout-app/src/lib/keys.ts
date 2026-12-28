// A list is one stop for Tab. The arrow keys move inside it.
import type { KeyboardEvent } from "react"

export function arrows(event: KeyboardEvent<HTMLElement>, items: string) {
  const all = [...event.currentTarget.querySelectorAll<HTMLElement>(items)], at = all.indexOf(document.activeElement as HTMLElement)
  const next = { ArrowDown: all[at + 1], ArrowUp: all[at - 1], Home: all[0], End: all.at(-1) }[event.key]
  if (at < 0 || !next) return
  event.preventDefault()
  next.focus()
}
