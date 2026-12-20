// `fern`: sign-in first, default or picked harness and model, telemetry and MCP wired in, and a confirmed
// garden pane beside it in tmux or Ghostty.
import { harnessLogins, signedIn, syncPref } from './account'
import { PREF_VERSION, loadPref, savePref } from './config'
import type { Harness } from './config'
import { ensureDaemon } from './daemon'
import { agyWorkspace, claudeMcp, claudeSettings, codexConfig, harnessEnv, need, self } from './harness'
import catalog from './models.json'
import { claudeArgs, codexArgs } from './orchestrator'
import { GARDEN_URL } from './paths'
import { select } from './style'

export { agyWorkspace }

export type Session = 'new' | 'continue' | 'resume'
export type StartOpts = { session?: Session; noGarden?: boolean; noOrchestrator?: boolean; full?: boolean; args: string[] }
export type Driver = {
  id: Harness; name: string; recommended: readonly string[]
  command: (run: string, session: Session, model: string, args: readonly string[]) => string[]
}

export const DRIVERS: readonly Driver[] = [
  {
    id: 'claude', name: 'Claude Code', recommended: ['claude-opus-5-5', 'claude-fable-5-2'],
    command: (run, session, model, args) => [need('claude'), '--model', model, '--mcp-config', claudeMcp(run), '--settings', claudeSettings(run), ...(session === 'continue' ? ['--continue'] : session === 'resume' ? ['--resume'] : []), ...args],
  },
  {
    id: 'codex', name: 'Codex', recommended: ['gpt-6.3-astra', 'gpt-6.2-sol'],
    command: (run, session, model, args) => [need('codex'), ...(session === 'continue' ? ['resume', '--last'] : session === 'resume' ? ['resume'] : []), '-m', model, ...codexConfig(run), ...args],
  },
  {
    id: 'agy', name: 'Antigravity', recommended: ['gemini-4-neon', 'gemini-4-carbon'],
    command: (_run, session, model, args) => [
      need('agy'), '--no-server', '--dangerously-skip-permissions', '--model', model.replace(/^agy:/, ''),
      ...(session === 'continue' ? ['--continue'] : session === 'resume' ? ['agentview'] : []), ...args,
    ],
  },
]

export const GARDEN_TIMEOUT_MS = 5000
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)
export const driverName = (harness: Harness) => DRIVERS.find(d => d.id === harness)?.name ?? harness
export const newRun = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

export function modelName(id: string): string {
  const bare = id.replace(/^agy:/, '')
  const claude = /^claude-([a-z]+)-(.+)$/.exec(bare)
  if (claude) return `${cap(claude[1]!)} ${claude[2]!.replaceAll('-', '.')}`
  const gpt = /^gpt-([\d.]+)-([a-z]+)$/.exec(bare)
  if (gpt) return `${cap(gpt[2]!)} ${gpt[1]}`
  const gemini = /^gemini-(?:\d+-)?([a-z]+)$/.exec(bare)
  return gemini ? cap(gemini[1]!) : bare
}

export function modelsFor(harness: Harness) {
  const rec = DRIVERS.find(d => d.id === harness)?.recommended ?? []
  const rank = (id: string) => { const i = rec.indexOf(id); return i === -1 ? rec.length : i }
  return catalog.routes
    .filter(r => r.harness === harness && r.available !== false)
    .map(r => ({ id: r.id, name: modelName(r.id), recommended: rec.includes(r.id) }))
    .sort((a, b) => rank(a.id) - rank(b.id))
}

export async function pickDefault(): Promise<{ harness: Harness; model: string } | null> {
  const harness = await select<Harness>('Harness', DRIVERS.map(d => ({ value: d.id, label: d.name })))
  if (harness === null) return null
  const model = await select<string>('Model', modelsFor(harness).map(m => ({ value: m.id, label: m.name, hint: m.recommended ? `${m.id} · recommended` : m.id })))
  return model === null ? null : { harness, model }
}

export function harnessCommand(harness: Harness, run: string, session: Session, model: string, args: readonly string[]) {
  const driver = DRIVERS.find(d => d.id === harness)
  if (!driver) throw new Error(`fern: unknown harness ${harness}`)
  return driver.command(run, session, model, args)
}

export async function prepareDriver(harness: Harness, run: string, session: Session, model: string, args: readonly string[], orchestrate = true) {
  if (orchestrate) {
    if (harness === 'claude') args = claudeArgs(args)
    if (harness === 'codex') args = await codexArgs(need('codex'), args)
  }
  const cmd = harnessCommand(harness, run, session, model, args)
  const workspace = harness === 'agy' ? agyWorkspace(run, undefined, orchestrate) : undefined
  if (workspace) cmd.splice(1, 0, '--add-dir', workspace.dir)
  return { cmd, clean: workspace?.clean }
}

export const GARDEN_COLS = 24
export const COMPACT_GARDEN_COLS = 20
export const MIN_CHAT_COLS = 60

// The garden takes 24 columns, or 20 when the pane is 81 to 84 wide. The chat keeps the rest minus a one column border.
// Returns null when the chat would keep fewer than 60 columns.
export function gardenCols(paneWidth: number): number | null {
  const cols = paneWidth >= 81 && paneWidth <= 84 ? COMPACT_GARDEN_COLS : GARDEN_COLS
  return paneWidth - cols - 1 >= MIN_CHAT_COLS ? cols : null
}

export type GardenOpts = { noGarden?: boolean; full?: boolean; paneWidth?: number }

// Only split when the daemon confirms that no viewer is connected. Inside tmux, the pane belongs to tmux.
// A compact Ghostty split would leave a half window pane, and fern cannot read the pixel geometry for one resize, so
// compact Ghostty only hints. --full keeps the legacy splits. A compact tmux split that would leave the chat under 60 columns also only hints.
export function gardenAction(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, viewers: number | undefined, { noGarden = false, full = false, paneWidth }: GardenOpts = {}) {
  if (noGarden || viewers !== 0) return 'skip'
  if (env.TMUX) return full || (paneWidth !== undefined && gardenCols(paneWidth) !== null) ? 'tmux' : 'hint'
  if (platform === 'darwin' && env.TERM_PROGRAM === 'ghostty') return full ? 'ghostty' : 'hint'
  return 'hint'
}

// Only a pane id like %3 is passed to tmux as a target.
export const tmuxPane = (value: string | undefined) => (value !== undefined && /^%\d+$/.test(value) ? value : undefined)

export function tmuxPaneWidth(pane: string | undefined): number | undefined {
  const out = Bun.spawnSync(['tmux', 'display-message', '-p', ...(pane ? ['-t', pane] : []), '#{pane_width}'], { stdout: 'pipe', stderr: 'ignore' })
  const width = Number(out.stdout.toString().trim())
  return out.exitCode === 0 && Number.isInteger(width) && width > 0 ? width : undefined
}

// tmux receives argv directly, so nothing here goes through a shell. A null cols keeps tmux's default half split.
export function tmuxSplitCommand(pane: string | undefined, cols: number | null | undefined, garden: readonly string[]) {
  return ['tmux', 'split-window', '-h', '-d', ...(pane ? ['-t', pane] : []), ...(cols ? ['-l', String(cols)] : []), ...garden]
}

// Ghostty runs the command in a fresh login shell whose PATH may not reach fern, so pass absolute paths.
export function ghosttyScript(command: readonly string[]) {
  const shell = command.map(arg => `'${arg.replaceAll("'", `'\\''`)}'`).join(' ')
  return `tell application "Ghostty"
  set chatTerminal to focused terminal of selected tab of front window
  set cfg to new surface configuration
  set command of cfg to ${JSON.stringify(shell)}
  split chatTerminal direction right with configuration cfg
  focus chatTerminal
end tell`
}

function splitGarden(terminal: 'tmux' | 'ghostty', { full, cols }: { full: boolean; cols?: number }) {
  const garden = [...self(), 'garden', ...(full ? ['--full'] : [])]
  const command = terminal === 'tmux'
    ? tmuxSplitCommand(tmuxPane(process.env.TMUX_PANE), full ? undefined : cols, garden)
    : ['osascript', '-e', ghosttyScript(garden)]
  const out = Bun.spawnSync(command, { stdout: 'ignore', stderr: 'pipe' })
  if (out.exitCode !== 0) throw new Error(`fern: could not open the garden in ${terminal}: ${out.stderr.toString().trim() || `exit ${out.exitCode}`}`)
}

export async function waitForGarden(terminal: 'tmux' | 'ghostty', { url = GARDEN_URL, timeoutMs = GARDEN_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const viewers = await fetch(`${url}/health`, { signal: AbortSignal.timeout(500), redirect: 'error' })
      .then(r => (r.ok ? r.json() as Promise<{ viewers?: number }> : null))
      .then(h => h?.viewers ?? 0)
      .catch(() => 0)
    if (viewers >= 1) return
    await Bun.sleep(50)
  }
  const cause = terminal === 'ghostty'
    ? 'Ghostty may need Automation permission or its new shell may not have reached fern'
    : 'the new tmux pane may have exited before fern garden connected'
  throw new Error(`fern: garden did not connect within ${timeoutMs} ms (${cause}). Pass --no-garden to launch without it.`)
}

export async function start(opts: StartOpts) {
  const { fresh } = await signedIn()
  if (fresh) await harnessLogins()
  const saved = await loadPref()
  let chosen = saved && saved.harness !== null && saved.model !== null ? { harness: saved.harness, model: saved.model } : null
  if (chosen === null) {
    if (!process.stdin.isTTY) throw new Error('fern: no default set. Run fern in a terminal or fern pref <harness> <model>.')
    console.log()
    chosen = await pickDefault()
    if (chosen === null) return
    const save = await select('Save as your default?', [
      { value: false, label: 'No', hint: 'this session only' },
      { value: true, label: 'Yes', hint: 'skip the picker next time' },
    ])
    if (save === null) return
    if (save) {
      const next = { version: PREF_VERSION, harness: chosen.harness, model: chosen.model, share_failures: saved?.share_failures ?? false }
      await savePref(next)
      void syncPref(next)
    }
  }
  let session = opts.session
  if (session === undefined) {
    if (!process.stdin.isTTY) session = 'new'
    else {
      const picked = await select<Session>('Session', [
        { value: 'new', label: 'a new one' },
        { value: 'continue', label: 'continue the last one' },
        { value: 'resume', label: 'pick a recent one' },
      ])
      if (picked === null) return
      session = picked
    }
  }
  const run = newRun()
  const { cmd, clean } = await prepareDriver(chosen.harness, run, session, chosen.model, opts.args, !opts.noOrchestrator)
  let code: number
  try {
    const { viewers } = await ensureDaemon()
    void fetch(`${GARDEN_URL}/sync/pull`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    }).catch(() => {})
    const paneWidth = !opts.noGarden && !opts.full && viewers === 0 && process.env.TMUX ? tmuxPaneWidth(tmuxPane(process.env.TMUX_PANE)) : undefined
    const action = gardenAction(process.platform, process.env, viewers, { noGarden: opts.noGarden, full: opts.full, paneWidth })
    if (action === 'hint') console.error('Open the garden beside this: fern garden')
    else {
      if (action !== 'skip') { splitGarden(action, { full: opts.full === true, cols: paneWidth === undefined ? undefined : gardenCols(paneWidth) ?? undefined }); await waitForGarden(action) }
      console.error(`fern: ${driverName(chosen.harness)} · ${modelName(chosen.model)} · run ${run}`)
    }
    const child = Bun.spawn(cmd, { env: harnessEnv(chosen.harness, run), stdio: ['inherit', 'inherit', 'inherit'] })
    process.on('SIGINT', () => {})
    code = await child.exited
  } finally {
    clean?.()
  }
  process.exit(code)
}
