// The output of a command that the user typed after a `!`.
import { product } from "../product"
import type { CommandRow, OutputEvent } from "../bridge/data"

// The daemon keeps this many characters and sends the exact text once the command is over.
const limit = 30000
const ends: Record<string, string> = {
  running: "Running", stopping: "Stopping…", stopped: "Stopped", interrupted: "Interrupted", failed: "Failed",
}
const looks: Partial<Record<string, "inProgress" | "interrupted">> = {
  running: "inProgress", stopping: "inProgress", stopped: "interrupted", interrupted: "interrupted",
}

// Adds what an event says to a row of the daemon.
export function grow(row: CommandRow, { text, cut, file }: Pick<OutputEvent, "text" | "cut" | "file">): CommandRow {
  let output = row.output + text
  // Not at every line, because the page then draws all of it again.
  if (output.length > limit * 1.5) output = output.slice(-limit).replace(/^[\udc00-\udfff]/, "")
  return { ...row, output, cut, file }
}

export function commandOutcome({ status, code, cut, file, reason }: CommandRow) {
  return {
    status: looks[status] ?? (code === 0 ? "completed" as const : "failed" as const),
    outcome: ends[status] ?? (code === 0 ? "Succeeded" : code == null ? "Ended" : "Exit code " + code),
    note: [
      reason, status === "interrupted" && "The daemon stopped while it ran. " + product + " does not run it again.",
      cut && "The first " + cut.toLocaleString() + " characters are not shown." + (file ? " All of it is in " + file : ""),
    ].filter(Boolean).join(" "),
  }
}

// The sign of an agent that stands for the state of a command.
export const commandSigns = { inProgress: "working", completed: "finished", failed: "failed", interrupted: "stopped" } as const

export type Piece = string | { href: string }

// Finds the links in plain text. Joined, the pieces are exactly the text.
export function linked(text: string) {
  const pieces: Piece[] = []
  let from = 0
  for (const { 0: found, index } of text.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
    // The end of a sentence or a bracket around the link is not part of it.
    const href = found.replace(found.includes("(") ? /[.,;:!?]+$/ : /[.,;:!?)\]}]+$/, "")
    if (!URL.canParse(href)) continue
    if (index > from) pieces.push(text.slice(from, index))
    pieces.push({ href })
    from = index + href.length
  }
  if (from < text.length) pieces.push(text.slice(from))
  return pieces
}
