// Where a check comes from, and what a test run prints.
import type { Basis } from "@app/bridge/data"

export const words = (text: string): Basis => ({ kind: "words", text })
export const project = (text: string): Basis => ({ kind: "project", text })
export const practice: Basis = { kind: "practice", text: "" }

export const passed = (tests: readonly string[], time: string) =>
  [...tests.map((test) => " ✓ " + test), "", ` Tests  ${tests.length} passed (${tests.length})`, ` Time   ${time}`].join("\n")
export const suite = (file: string, tests: number, time: string) => ` ✓ ${file} (${tests} tests)\n\n Tests  ${tests} passed (${tests})\n Time   ${time}`
