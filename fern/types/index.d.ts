export type Frame = number

/** Where one agent's run stands, as the Agents pane draws it. */
export type Outcome = 'running' | 'done' | 'failed'

/** One subagent as the Agents pane keeps it, finished ones until they expire. Change the `cards` shape tag in both hooks when its fields change. */
export type Card = {
  id: string
  description: string
  /** The agent type it was spawned as (`implementer`, `reviewer`), empty when the engine gave none. */
  type: string
  /** The family the model id names, in lowercase (`opus`), absent when unknown. */
  model?: string
  startTime: number
  outcome: Outcome
  /** True while it runs but waits (pending, or waiting on the person), drawn with a still mark. */
  isWaiting?: boolean
  /** Its word from Fern's voice for how it ended, drawn once when it ends and kept. */
  mood?: string
  /** When the pane first saw it finished, in ms since the epoch. */
  finishedAt?: number
  /** Its friend's color in the garden, an index into the crew tokens, kept for its whole run. */
  color?: number
  /** Who it runs on, drawn over its track. Only the standalone garden sets it. */
  badge?: Badge
}

/** The model an agent runs on, as its badge draws it. */
export type Badge = {
  family: 'anthropic' | 'openai' | 'neutral'
  model?: string
  effort?: string
  role?: string
  /** Short plain-language name for the work, leading the badge in place of role. */
  title?: string
  /** A worker given full access, drawn plainly so nobody misses it. */
  full?: boolean
}

/** The milestones one agent declared, and which of them it has reached. */
export type Plan = {
  names: string[]
  /** One flag per name, true once the agent marked that milestone done. */
  reached: boolean[]
  /** When a milestone was last newly reached, in ms since the epoch, so the tip can unroll the curl ahead. */
  grewAt?: number
  /** Optional task title refined through the milestones tool. */
  title?: string
}

/** A newer release this session heard of, and whether the band still shows it. `latest` is null when the first prompt came before any check. */
export type UpdateNotice = {
  latest: string | null
  isShown: boolean
}

/** A subscription whose plan usage the footer shows. */
export type Provider = 'claude' | 'codex' | 'antigravity'

/** How much of one plan window is used, a whole percentage, by its label (`5h`, `wk`). */
export type QuotaWindow = { label: string; percent: number }

/** Each signed in subscription's windows. A provider that is absent is not shown. */
export type Quotas = Partial<Record<Provider, QuotaWindow[]>>

declare module 'claude-code' {
  interface PluginState {
    fern: {
      frame: Frame
      crewFrame: Frame
      spin: Frame
      startedAt: number | null
      cards: Shaped<Card[]>
      plans: Shaped<Record<string, Plan>>
      mainModel: string | null
      context: number | null
      place: string | null
      gardenFrame: Frame
      update: UpdateNotice | null
      quotas: Quotas
    }
  }
}
