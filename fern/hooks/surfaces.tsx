import { atom, read } from 'claude-code'
import type { On, OpEventResult, SettingsSource } from 'claude-code'
import type { Tone } from './tokens'
import type { Quotas } from '../types'

import { ensureDisplay } from './display'
import { PROVIDERS, WINDOWS } from './quota'
import { updateLine } from './update'
import { CAPS, idlePhrases, turnEnd, workingWord } from './words'
import { BAR_FULL, BAR_HALF, BAR_TRACK, CLEARING, CROZIER, DIM, ELLIPSIS, EMBER, FROND, MOSS, OPEN, SECONDARY, SEPARATOR, SPROUT, STILL_COIL, TEXT, TIP, WILT_MARK, WORDS, cellsOf, contextBar, display, family, fit, oneLine, paint, spinnerGlyph, stopwatch, themed, toolWord } from './tokens'

// The mod's own state, as hooks/register.tsx writes it.
const frame = atom({ plugin: 'fern', key: 'frame' } as const, 0)
const startedAt = atom({ plugin: 'fern', key: 'startedAt' } as const, null)
const cards = atom({ plugin: 'fern', key: 'cards' } as const, [], { shape: 'cards-5' })
const mainModel = atom({ plugin: 'fern', key: 'mainModel' } as const, null)
const context = atom({ plugin: 'fern', key: 'context' } as const, null)
const place = atom({ plugin: 'fern', key: 'place' } as const, null)
const spin = atom({ plugin: 'fern', key: 'spin' } as const, 0)
const quotas = atom({ plugin: 'fern', key: 'quotas' } as const, {})

// The transcript's own rows, redrawn as a fiddlehead: a small mark and a lowercase name over each speaker, the
// body indented under it, tool calls hanging off a stem as alternating leaflets, and the turn closing on an open
// frond. The ctrl+o view (`isExpanded`) always gets the engine's full rows.

// The body column: every row under a speaker starts this many cells in, under the name.
export const INDENT = 2
const MARGIN = 2
const MIN_WIDTH = 8
const DEFAULT_COLUMNS = 80
// The tool column: the word, then space out to the argument.
export const LABEL_CELLS = 10
// The person's mark is neutral, Claude's is the small gardener, so the two sides tell apart at a glance.
export const YOU_MARK = '›'
// The person's messages sit in a clearing: a moss tint across the row, a thin sprout gutter on every line and
// `you` in bold sprout. Claude's replies have no tint, so the two sides part at a glance.
export const YOU_GUTTER = '▎'
export const CLAUDE_MARK = TIP
const YOU = 'you'
const CLAUDE = 'claude'
const QUESTION = 'question'
const INTERRUPTED_WORD = 'interrupted'
const CALLS_WORD = 'calls'
const WAITING = 'waiting on'
const AGENT_WORD = 'agent'
const AGENTS_WORD = 'agents'
const WORKFLOW_WORD = 'workflow'
const WORKFLOWS_WORD = 'workflows'
const AND = ' and '
// The transcript's stem: each tool call is a small braille leaf off a branch, leaning one way then the other,
// an agent call grows from the small gardener, and the turn closes on an open frond. A leaf sits in the middle
// two dot rows of its cell, so it never touches the rows above or below and never joins them into a box.
export const BRANCH = '├'
export const LEAFLETS = ['⠔', '⠢']
export const END_STEM = '╰─'
export const END_MARK = `${END_STEM}${OPEN}`
export const CUT_MARK = '–'
const NOTICE_MARK = '·'
const PAIR = '  '
const DEFAULT_AGENT = 'general-purpose'
const AGENT_TOOL = 'Agent'
// A running call ends on a dim ellipsis. It is still, since a whole transcript of moving rows would never rest.
// Only a running agent's row carries the coil, as its pane row does.
export const RUNNING_MARK = ' …'
// Who typed a row: these are the person's own words, every other origin keeps the engine's row.
const PERSON = ['composer', 'bridge', 'sdk']
// The argument a call is best known by, first match wins.
const ARG_FIELDS = ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'query', 'url', 'skill', 'title', 'prompt', 'description', 'action']
const NEWLINE = /\r?\n/

// The session's folder, read at start: file arguments are drawn relative to it.
let root = ''
// Which side each row's leaflet grows on, by the order the rows were first drawn, so neighbours alternate.
const sides = new Map<string, number>()

export function leafletOf(row: string) {
  if (!sides.has(row)) sides.set(row, sides.size)
  return LEAFLETS[(sides.get(row) ?? 0) % LEAFLETS.length] ?? ''
}

export function rowWidth(columns: number | undefined) {
  return Math.max(MIN_WIDTH, (columns ?? DEFAULT_COLUMNS) - MARGIN)
}

function record(input: unknown) {
  return (typeof input === 'object' && input !== null ? input : {}) as Readonly<Record<string, unknown>>
}

function firstLine(text: string) {
  const lines = text.split(NEWLINE).map(line => line.trim()).filter(line => line !== '')
  return (lines[0] ?? '') + (lines.length > 1 ? ` ${ELLIPSIS}` : '')
}

export function relative(text: string) {
  return root !== '' && text.startsWith(root + '/') ? text.slice(root.length + 1) : text
}

// The person's words wrapped to `width` cells, keeping their own line breaks and case. A word longer than the
// row is split, so every line fits behind the gutter.
export function wrapText(text: string, width: number) {
  const out: string[] = []
  for (const paragraph of text.split(NEWLINE)) {
    let line = ''
    for (const word of paragraph.split(' ')) {
      let rest = word
      while (cellsOf(rest) > width) {
        if (line !== '') {
          out.push(line)
          line = ''
        }
        const head = Array.from(rest).slice(0, width).join('')
        out.push(head)
        rest = rest.slice(head.length)
      }
      const next = line === '' ? rest : `${line} ${rest}`
      if (cellsOf(next) <= width) line = next
      else {
        out.push(line)
        line = rest
      }
    }
    out.push(line)
  }
  return out
}

export function argOf(input: unknown) {
  const call = record(input)
  const field = ARG_FIELDS.find(name => typeof call[name] === 'string' && call[name] !== '')
  return field === undefined ? '' : relative(firstLine(String(call[field])))
}

// `taken` cells of the column already hold a wide mark, so the argument after it still starts in line.
export function labelCell(word: string, taken = 0) {
  return fit(word, LABEL_CELLS - 1 - taken).padEnd(LABEL_CELLS - taken)
}

type CallState = { isRunning: boolean; isErrored: boolean; isInterrupted: boolean }

// The leaflet and the word column carry the call's state: frond, ember once it wilts, dim once cut.
function labelColor(call: CallState) {
  if (call.isErrored) return paint(EMBER)
  if (call.isInterrupted) return paint(DIM)
  return paint(FROND)
}

function stateWord(call: CallState) {
  if (call.isErrored) return { text: `${PAIR}${WILT_MARK} ${WORDS.failed}`, color: paint(EMBER) }
  if (call.isInterrupted) return { text: `${PAIR}${CUT_MARK} ${INTERRUPTED_WORD}`, color: paint(DIM) }
  if (call.isRunning) return { text: RUNNING_MARK, color: paint(DIM) }
  return undefined
}

export function countLine(calls: readonly { tool: string }[]) {
  const counts = new Map<string, number>()
  for (const call of calls) counts.set(toolWord(call.tool), (counts.get(toolWord(call.tool)) ?? 0) + 1)
  return [...counts].map(([word, n]) => `${word} ${n}`).join(SEPARATOR)
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`
}

function waitingLine(agents: number, workflows: number) {
  const parts = [...(agents > 0 ? [plural(agents, AGENT_WORD, AGENTS_WORD)] : []), ...(workflows > 0 ? [plural(workflows, WORKFLOW_WORD, WORKFLOWS_WORD)] : [])]
  return `${WAITING} ${parts.join(AND)}`
}

// The context window as a braille frond that fills left to right, two dot columns a cell, on a moss rachis.
export const BAR_CELLS = 12
export const BAR_MIN = 6
export { BAR_FULL, BAR_HALF, BAR_TRACK, contextBar }
export const BAR_WARM = 70
export const BAR_HOT = 90
// Running agents as one dot each, past this many a dim count.
export const AGENT_DOT = '•'
export const AGENT_DOTS = 6

// Frond while there is room, crozier as it nears full, ember only when it is nearly out.
export function barTone(percent: number) {
  if (percent > BAR_HOT) return EMBER
  if (percent >= BAR_WARM) return CROZIER
  return FROND
}

export function agentDots(running: number) {
  const shown = Math.min(running, AGENT_DOTS)
  return { dots: AGENT_DOT.repeat(shown), more: running > shown ? `+${running - shown}` : '' }
}

export type Run = { text: string; tone: Tone }
export type BandFacts = { place: string | null; model: string | null; percent: number | null; running: number }

function runsCells(runs: readonly Run[]) {
  return runs.reduce((sum, run) => sum + cellsOf(run.text), 0)
}

// The left side at its fullest that fits `room`: the agent dots go first, then the bar shrinks to its least,
// then its figure goes, then the bar, and last the folder and model end in an ellipsis.
export function bandLeft(facts: BandFacts, room: number): Run[] {
  const words = [facts.place, facts.model].filter((one): one is string => one !== null && one !== '').join(SEPARATOR)
  const gap = (runs: Run[]) => (runs.length === 0 || words === '' ? runs : [{ text: SEPARATOR, tone: DIM }, ...runs])
  const bar = (cells: number, isFigured: boolean): Run[] => {
    if (facts.percent === null) return []
    const { fill, track } = contextBar(facts.percent, cells)
    return [{ text: fill, tone: barTone(facts.percent) }, { text: track, tone: MOSS }, ...(isFigured ? [{ text: ` ${facts.percent}%`, tone: DIM }] : [])]
  }
  const { dots, more } = agentDots(facts.running)
  const agents: Run[] = facts.running === 0 ? [] : [{ text: dots, tone: FROND }, ...(more === '' ? [] : [{ text: more, tone: DIM }])]
  const tries: Run[][] = [gap([...bar(BAR_CELLS, true), ...(agents.length === 0 || facts.percent === null ? [] : [{ text: SEPARATOR, tone: DIM }]), ...agents])]
  for (let cells = BAR_CELLS; cells >= BAR_MIN; cells--) tries.push(gap(bar(cells, true)))
  tries.push(gap(bar(BAR_MIN, false)))
  for (const tail of tries) {
    const runs = [{ text: words, tone: DIM }, ...tail].filter(run => run.text !== '')
    if (runsCells(runs) <= room) return runs
  }
  const kept = fit(words, room)
  return kept === '' ? [] : [{ text: kept, tone: DIM }]
}

// The band: where the session is on the left, the idle phrase or the turn clock at the right, exactly `width` cells.
export function bandParts(facts: BandFacts, right: string, width: number) {
  const room = width - cellsOf(right) - PAIR.length
  if (room < 1) {
    const shown = cellsOf(right) <= width ? right : ''
    return { left: [] as Run[], fill: ' '.repeat(Math.max(0, width - cellsOf(shown))), right: shown }
  }
  const left = bandLeft(facts, room)
  return { left, fill: ' '.repeat(width - runsCells(left) - cellsOf(right)), right }
}

// Plan usage, a row per signed in subscription at the right of the footer: the name, then each window's label, a
// small bar in the context bar's tones and its figure. A window a plan does not report leaves its column blank.
export const QUOTA_BAR_CELLS = 4
const FIGURE_CELLS = 4

export function quotaRows(plans: Quotas): Run[][] {
  const shown = PROVIDERS.filter(name => (plans[name] ?? []).length > 0)
  const nameCells = Math.max(0, ...shown.map(cellsOf))
  return shown.map(name => [
    { text: name.padEnd(nameCells), tone: SECONDARY },
    ...WINDOWS.flatMap(label => {
      const window = plans[name]?.find(one => one.label === label)
      const slot = `${PAIR}${label} `
      if (window === undefined) return [{ text: ' '.repeat(cellsOf(slot) + QUOTA_BAR_CELLS + 1 + FIGURE_CELLS), tone: DIM }]
      const { fill, track } = contextBar(window.percent, QUOTA_BAR_CELLS)
      return [{ text: slot, tone: DIM }, { text: fill, tone: barTone(window.percent) }, { text: track, tone: MOSS }, { text: ` ${`${window.percent}%`.padStart(FIGURE_CELLS)}`, tone: DIM }]
    }),
  ])
}

// The engine draws the permission mode's label, then a dot, ahead of the band, and the hint line opens with that label.
const MODE_LABEL = /^(.*\bon)\b/
const HINT_MARGIN = 4

export function hintWidth(columns: number | undefined, hint: string) {
  const mode = (hint.split(SEPARATOR)[0] ?? '').match(MODE_LABEL)?.[1] ?? ''
  return Math.max(0, (columns ?? DEFAULT_COLUMNS) - HINT_MARGIN - cellsOf(mode) - cellsOf(SEPARATOR))
}

// The merged settings, as every reader gets them, carry the theme. A read of one source is left as loaded.
export function withTheme(out: OpEventResult<'settings.read'>, source: SettingsSource | undefined): OpEventResult<'settings.read'> {
  if (source !== undefined || out.value === undefined) return out
  return { value: { ...out.value, theme: themed(out.value.theme) } }
}

// Idle, the band's right side is the idle phrase, or a newer release's line in its place while that fits whole.
export function idleRight(notice: string | undefined, width: number) {
  return notice !== undefined && cellsOf(notice) + PAIR.length <= width ? notice : idlePhrases().band.padStart(CAPS.idle)
}

export function noteRoot(cwd: string) {
  root = cwd
}

export function registerSurfaces(on: On) {
  // Fern colors everything the engine draws itself, unless the person picked a custom theme of their own.
  on('settings.read', async ($, e, next) => withTheme(await next(e), e.source))

  // The band under the prompt, after the engine's permission mode label: where the session is, what it runs on, the
  // context bar and a dot per unfurling agent, then an idle phrase, or the coil, the turn's silly word and the turn
  // clock. Both right parts are padded to their caps, so a new word never moves the clock or the left side. It
  // carries the agent count the status line would have, since the engine draws a status line as a warning.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    await ensureDisplay($)
    const { Text } = $.ui.resolve(e)
    const [folder, model, filled, since, board] = await Promise.all([read($, place), read($, mainModel), read($, context), read($, startedAt), read($, cards)])
    const isBusy = since !== null
    const [step] = isBusy ? await Promise.all([read($, spin), read($, frame)]) : [0]
    const now = isBusy ? await $.clock.now() : 0
    const running = board.filter(one => one.outcome === 'running').length
    const coil = display.isStill ? STILL_COIL : spinnerGlyph(step)
    const width = hintWidth(e.viewport?.columns, e.props.hint)
    const state = isBusy ? `${coil} ${workingWord(since, now, display.isStill).padEnd(CAPS.working)} ${stopwatch(now - since)}` : idleRight(await updateLine($), width)
    const band = bandParts({ place: folder, model, percent: filled, running }, state, width)
    const mark = isBusy && band.right.startsWith(coil) ? coil : ''
    return (
      <Text wrap="truncate-end">
        {band.left.map(run => (
          <Text color={paint(run.tone)}>{run.text}</Text>
        ))}
        <Text>{band.fill}</Text>
        {mark === '' ? null : <Text color={paint(FROND)}>{mark}</Text>}
        <Text color={paint(isBusy ? SECONDARY : DIM)}>{band.right.slice(mark.length)}</Text>
      </Text>
    )
  })

  // The mode labels at the right of the footer stay hidden on the terminal. Plan usage stands in their place.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    await ensureDisplay($)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {quotaRows(await read($, quotas)).map(runs => (
          <Text wrap="truncate-end">
            {runs.map(run => (
              <Text color={paint(run.tone)}>{run.text}</Text>
            ))}
          </Text>
        ))}
      </Box>
    )
  })

  // The person's prompt in a clearing: `▎ you` in bold sprout, then their words in their own case, each line
  // behind the same sprout gutter, the whole block on the moss tint out to the row's edge.
  on('ui.render', { component: 'UserMessage' }, ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isExpanded || !PERSON.includes(e.props.origin.kind)) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const width = rowWidth(e.viewport?.columns)
    const room = Math.max(1, width - INDENT)
    const ground = paint(CLEARING)
    const row = (body: JSX.Element, used: number) => (
      <Text backgroundColor={ground}>
        <Text color={paint(SPROUT)}>{YOU_GUTTER} </Text>
        {body}
        <Text>{' '.repeat(Math.max(0, room - used))}</Text>
      </Text>
    )
    return (
      <Box flexDirection="column" marginTop={1}>
        {row(<Text color={paint(SPROUT)} bold>{YOU}</Text>, cellsOf(YOU))}
        {wrapText(e.props.text, room).map(line => row(<Text color={paint(TEXT)}>{line}</Text>, cellsOf(line)))}
      </Box>
    )
  })

  // A reply opens under the small gardener and `claude` in bold frond, the model dim, and its words sit in the body
  // column on the plain ground.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isSummary === true) return next(e)
    await ensureDisplay($)
    const { Box, Markdown, Text } = $.ui.resolve(e)
    const body = (
      <Box paddingLeft={INDENT}>
        <Markdown text={e.props.text} />
      </Box>
    )
    if (!e.props.isFirstOfReply) return <Box marginTop={1}>{body}</Box>
    const model = await read($, mainModel)
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text>
          <Text color={paint(FROND)} bold>
            {CLAUDE_MARK}{' '}
          </Text>
          <Text color={paint(FROND)} bold>
            {CLAUDE}
          </Text>
          {model === null ? null : <Text color={paint(DIM)}>{SEPARATOR + model}</Text>}
        </Text>
        {body}
      </Box>
    )
  })

  // A call as one leaf off the stem: `├⠔ read      src/file.ts`. An Agent call grows from the small gardener, `├⢞⡳ agent`,
  // names its type and model, then its task, and carries the coil while it runs.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isExpanded === true) return next(e)
    const { Text } = $.ui.resolve(e)
    const call = record(e.props.input)
    let arg = argOf(e.props.input)
    let note = ''
    if (e.props.tool === AGENT_TOOL) {
      const type = typeof call.subagent_type === 'string' && call.subagent_type !== '' ? call.subagent_type : DEFAULT_AGENT
      const description = typeof call.description === 'string' ? oneLine(call.description) : ''
      const board = await read($, cards)
      const card = board.find(one => one.description === description && one.type === type)
      const model = family(typeof call.model === 'string' ? call.model : undefined) ?? card?.model
      const meta = [type, model].filter((one): one is string => one !== undefined && one !== '').join(SEPARATOR)
      if (description !== '') {
        arg = description
        note = meta === '' ? '' : PAIR + meta
      } else {
        arg = meta
        note = ''
      }
    }
    const isAgent = e.props.tool === AGENT_TOOL
    const isGrowing = isAgent && e.props.isRunning && !e.props.isErrored && !e.props.isInterrupted
    const step = isGrowing ? await read($, spin) : 0
    const state = isGrowing ? { text: ` ${display.isStill ? STILL_COIL : spinnerGlyph(step)}`, color: paint(FROND) } : stateWord(e.props)
    const color = labelColor(e.props)
    const isTip = isAgent && !e.props.isErrored && !e.props.isInterrupted
    return (
      <Text wrap="truncate-end">
        <Text color={color}>{' '.repeat(INDENT)}{BRANCH}</Text>
        {isTip ? <Text color={paint(FROND)}>{TIP} </Text> : <Text color={color}>{leafletOf(e.props.tool_use_id)} </Text>}
        <Text color={color}>{labelCell(toolWord(e.props.tool), isTip ? cellsOf(TIP) - 1 : 0)}</Text>
        <Text color={paint(SECONDARY)}>{arg}</Text>
        <Text color={paint(DIM)}>{note}</Text>
        {state === undefined ? null : <Text color={state.color}>{state.text}</Text>}
      </Text>
    )
  })

  // A folded run of reads and searches: one row counting each tool.
  on('ui.render', { component: 'ToolGroup' }, ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isExpanded || e.props.isCallsOnly !== true) return next(e)
    const { Text } = $.ui.resolve(e)
    const isRunning = e.props.isActive && e.props.calls.some(call => call.isRunning)
    return (
      <Text wrap="truncate-end">
        <Text color={paint(FROND)}>{' '.repeat(INDENT)}{BRANCH}{leafletOf(e.requestId)} </Text>
        <Text color={labelColor({ isRunning, isErrored: false, isInterrupted: false })}>{labelCell(`${e.props.calls.length} ${CALLS_WORD}`)}</Text>
        <Text color={paint(SECONDARY)}>{countLine(e.props.calls)}</Text>
        {isRunning ? <Text color={paint(DIM)}>{RUNNING_MARK}</Text> : null}
      </Text>
    )
  })

  // The turn closes on an open frond and a closing line of its own: `╰─🌿 fully fronded · 01:04`. The line is kept
  // by the row, so a redraw says the same thing. A turn still waiting on agents stays curled.
  on('ui.render', { component: 'TurnDuration' }, ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isExpanded === true) return next(e)
    const { Text } = $.ui.resolve(e)
    const waiting = e.props.waitingFor
    const words = waiting === undefined ? `${turnEnd(e.requestId)}${SEPARATOR}${stopwatch(e.props.durationMs)}` : `${WORDS.waiting}${SEPARATOR}${waitingLine(waiting.agents.length, waiting.workflows)}`
    return (
      <Text wrap="truncate-end">
        <Text color={paint(SPROUT)}>{' '.repeat(INDENT)}{END_STEM}</Text>
        {waiting === undefined ? <Text>{OPEN} </Text> : <Text color={paint(FROND)}>{TIP} </Text>}
        <Text color={paint(DIM)}>{fit(words, Math.max(1, rowWidth(e.viewport?.columns) - INDENT - cellsOf(END_MARK) - 1))}</Text>
      </Text>
    )
  })

  on('ui.render', { component: 'InfoNotice' }, ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    const { Text } = $.ui.resolve(e)
    return (
      <Text>
        <Text color={paint(DIM)}>
          {' '.repeat(INDENT)}
          {NOTICE_MARK} {e.props.text}
        </Text>
        {e.props.command === null ? null : <Text color={paint(SECONDARY)}>{PAIR}/{e.props.command}</Text>}
      </Text>
    )
  })

  // A question gets a quiet header over the engine's own dialog, which is drawn as is.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const dialog = await next(e)
    return (
      <Box flexDirection="column">
        <Text>
          <Text color={paint(FROND)}>{CLAUDE_MARK} </Text>
          <Text color={paint(SECONDARY)}>{QUESTION}</Text>
        </Text>
        {dialog}
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
