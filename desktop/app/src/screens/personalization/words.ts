// What a note says about itself.
import type { Note, Suggestion } from "../../bridge/data"
import { places } from "../../state/memory"

const day = (at: number) => new Date(at).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" })
const joined = (parts: readonly (string | false | undefined)[]) => parts.filter(Boolean).join(" · ")
const stageOf = (stage: string) => stage !== "any" && "Only in " + stage.replaceAll("_", " ")

// Who wrote it, where it holds and how it did.
export const aboutNote = ({ source, scope, stage, always, helpful, enabled }: Note) =>
  joined([
    "By " + (source.kind === "learned" ? "you, from your corrections" : source.author ?? "you"), places[scope], day(source.edited ?? source.at), stageOf(stage), always && "Offered with any message",
    typeof helpful === "boolean" && (helpful ? "Rated helpful" : "Rated not helpful"), enabled === false && "Paused",
  ])

export const aboutSuggestion = ({ days, scope, stage }: Suggestion) =>
  joined([`Said on ${days} ${days === 1 ? "day" : "days"}`, places[scope], stageOf(stage)])

export const against = ({ conflicts = [] }: Pick<Note, "conflicts">) =>
  conflicts.length > 0 && " · Goes against " + conflicts.map(({ text }) => `“${text}”`).join(", ")
