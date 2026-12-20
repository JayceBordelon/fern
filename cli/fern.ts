#!/usr/bin/env bun
// fern: one launch command, a garden for every harness and worker.
import { createInterface } from 'node:readline'
import pkg from '../package.json'
import { login, logout } from './account'
import { formatStop, runDaemon, stopDaemon } from './daemon'
import { start } from './launch'
import type { Session } from './launch'
import { MILESTONES_TOOL } from './harness'
import { report } from './draw/plans'
import type { QuotaWindow } from './draw/types'
import { GARDEN_URL } from './paths'
import { PREF_USAGE, failures, pref, status } from './status'
import { accent, bold, dim } from './style'
import { garden } from './tui'

const COMMANDS = [
  ['fern', 'start your default, or pick a harness and model'],
  ['fern pref', 'see and change your default'],
  ['fern status', 'what is running and who you are signed in as'],
  ['fern failures', 'recent failures by worker and driver model'],
  ['fern stop', 'bring everything down'],
  ['fern login', 'sign in'],
  ['fern logout', 'sign out'],
] as const

export function help() {
  const width = Math.max(...COMMANDS.map(([cmd]) => cmd.length))
  const rows = COMMANDS.map(([cmd, desc]) => `  ${bold(cmd.padEnd(width))}   ${desc}`)
  const pref = dim(`  without a terminal: ${PREF_USAGE.join(', ')}`)
  const flags = dim('  flags: --new, --continue, --resume, --full, --no-garden, --no-orchestrator, --version, -- <harness args>')
  return `${bold(accent('fern'))} ${dim(pkg.version)}\n\n${rows.join('\n')}\n\n${pref}\n${flags}`
}

type Parsed = { positional: string[]; flags: Record<string, string | true>; rest: string[] }

const BOOLEAN = new Set(['no-garden', 'no-orchestrator', 'new', 'continue', 'resume', 'full', 'help', 'version', 'clear'])

export function parse(argv: readonly string[]): Parsed {
  const out: Parsed = { positional: [], flags: {}, rest: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      out.rest = argv.slice(i + 1)
      break
    }
    if (arg === '-h') out.flags.help = true
    else if (arg === '-v') out.flags.version = true
    else if (arg.startsWith('--')) {
      const name = arg.slice(2)
      if (BOOLEAN.has(name)) out.flags[name] = true
      else {
        const value = argv[++i]
        if (value === undefined) throw new Error(`fern: --${name} needs a value`)
        out.flags[name] = value
      }
    } else out.positional.push(arg)
  }
  return out
}

const flag = (p: Parsed, name: string) => (typeof p.flags[name] === 'string' ? (p.flags[name] as string) : undefined)

// A Claude Code hook: a subagent's milestones call gets the subagent's own id, every other event goes to the garden.
async function hook(p: Parsed) {
  const run = flag(p, 'run')
  if (run === undefined) throw new Error('fern: fern hook --run <run>')
  const body = await Bun.stdin.text()
  const event = JSON.parse(body) as { tool_name?: unknown; agent_id?: unknown; tool_input?: Record<string, unknown> }
  if (event.tool_name !== MILESTONES_TOOL) {
    const res = await fetch(`${GARDEN_URL}/hook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fern-run': run }, body })
    if (!res.ok) throw new Error(`fern: the garden refused a hook (${res.status}): ${await res.text()}`)
  } else if (typeof event.agent_id === 'string' && event.tool_input?.agent === undefined) {
    const updatedInput = { ...event.tool_input, agent: event.agent_id }
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } }))
  }
}

// Claude Code's status line: its plan windows go to the garden's quota table, the model name is the line.
async function statusLine(body: string) {
  const line = JSON.parse(body) as { model?: { display_name?: string }; rate_limits?: Record<string, { used_percentage?: number; resets_at?: number }> }
  const windows = { five_hour: '5h', seven_day: 'week' } as const
  const rows: QuotaWindow[] = Object.entries(windows).flatMap(([kind, window]) => {
    const limit = line.rate_limits?.[kind]
    if (typeof limit?.used_percentage !== 'number') return []
    const resets_at = typeof limit.resets_at === 'number' ? new Date(limit.resets_at * 1000).toISOString() : null
    return [{ plan: 'Claude', window, used: Math.min(100, Math.round(limit.used_percentage)), resets_at }]
  })
  if (rows.length) {
    await fetch(`${GARDEN_URL}/usage`, { method: 'POST', headers: { 'x-fern-claude': '1' }, body: JSON.stringify(report(rows)), signal: AbortSignal.timeout(2000) }).catch(() => undefined)
  }
  console.log(line.model?.display_name ?? '')
}

// Relay Codex and Antigravity MCP messages between stdio and the garden.
function mcpShim(p: Parsed) {
  const run = flag(p, 'run')
  if (run === undefined) throw new Error('fern: fern mcp --run <run>')
  const agent = flag(p, 'agent')
  const headers = { 'content-type': 'application/json', 'x-fern-run': run, ...(agent === undefined ? {} : { 'x-fern-agent': agent }) }
  const lines = createInterface({ input: process.stdin })
  lines.on('line', async line => {
    if (line.trim() === '') return
    const msg = JSON.parse(line) as { id?: unknown }
    const res = await fetch(`${GARDEN_URL}/mcp`, { method: 'POST', headers, body: line }).catch(() => undefined)
    if (msg.id === undefined) return
    if (res === undefined) return void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'the garden daemon is not running' } })}\n`)
    if (res.status !== 202) process.stdout.write(`${await res.text()}\n`)
  })
}

async function main() {
  const p = parse(process.argv.slice(2))
  const [command] = p.positional
  if (p.flags.help === true || command === 'help') return console.log(help())
  if (p.flags.version === true) return console.log(pkg.version)
  if (command === undefined) {
    const session: Session | undefined = p.flags.continue ? 'continue' : p.flags.resume ? 'resume' : p.flags.new ? 'new' : undefined
    return start({ session, noGarden: p.flags['no-garden'] === true, noOrchestrator: p.flags['no-orchestrator'] === true, full: p.flags.full === true, args: p.rest })
  }
  if (command === 'pref') return pref({ args: p.positional.slice(1), clear: p.flags.clear === true, share: flag(p, 'share-failures') })
  if (command === 'status') return status()
  if (command === 'failures') return failures()
  if (command === 'stop') return console.log(formatStop(await stopDaemon()))
  if (command === 'login') return login()
  if (command === 'logout') return logout()
  if (command === 'garden') return garden({ attach: flag(p, 'attach'), replay: flag(p, 'replay'), full: p.flags.full === true })
  if (command === 'daemon') {
    if (p.positional.length === 1) return runDaemon()
    if (p.positional.length === 2 && p.positional[1] === 'stop') return console.log(formatStop(await stopDaemon()))
    throw new Error('fern: fern daemon [stop]')
  }
  if (command === 'hook') return hook(p)
  if (command === 'statusline') return statusLine(await Bun.stdin.text())
  if (command === 'mcp') return mcpShim(p)
  throw new Error(`fern: no command ${command}. Run fern help.`)
}

if (import.meta.main) {
  main().catch(error => {
    console.error((error as Error).message)
    process.exit(1)
  })
}
