export type Frame = number

/** Where one agent's run stands, as the Agents pane draws it. */
export type Outcome = 'running' | 'done' | 'failed'

/** One subagent as the Agents pane keeps it, finished ones until they expire. */
export type Card = {
  id: string
  description: string
  /** The agent type it was spawned as (`implementer`, `reviewer`), empty when the engine gave none. */
  type: string
  /** The family the model id names, in lowercase (`opus`), absent when unknown. */
  model?: string
  startTime: number
  /** What it did last: a progress summary or its latest tool call, empty before either. */
  step: string
  outcome: Outcome
  /** True while it runs but waits (pending, or waiting on the person), drawn with a still mark. */
  isWaiting?: boolean
  /** Its word from Fern's voice: drawn when it starts, drawn again when it ends, kept in between. */
  mood?: string
  /** When the pane first saw it finished, in ms since the epoch. */
  finishedAt?: number
}

/** The milestones one agent declared, and which of them it has reached. */
export type Plan = {
  names: string[]
  /** One flag per name, true once the agent marked that milestone done. */
  reached: boolean[]
  /** When a milestone was last newly reached, in ms since the epoch, so the tip can unroll the curl ahead. */
  grewAt?: number
}

declare module 'claude-code' {
  interface PluginState {
    fern: {
      frame: Frame
      paneFrame: Frame
      spin: Frame
      startedAt: number | null
      cards: Shaped<Card[]>
      plans: Shaped<Record<string, Plan>>
      mainModel: string | null
      context: number | null
      place: string | null
      gardenFrame: Frame
    }
  }
}
