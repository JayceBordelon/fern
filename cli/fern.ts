#!/usr/bin/env bun
// fern: the garden for any agent harness, its account profiles and its worker roles.
import { createInterface } from 'node:readline'
import pkg from '../fern/.claude-plugin/plugin.json'
import { logout } from './account'
import { loadRoles, rolesPath, saveRoles } from './config'
import { runDaemon, stopDaemon } from './daemon'
import type { Session } from './launch'
import { agy, login, start } from './launch'
import { GARDEN_URL } from './paths'
import { addProfile, listProfiles, removeProfile } from './profiles'
import { garden } from './tui'

const USAGE = `fern ${pkg.version}

  fern garden [--attach <run>] [--replay <file>]   the garden, here
  fern daemon [stop]                               run the garden daemon here or stop it
  fern start [profile] [--no-garden] [--new|--continue|--resume] [-- harness args]
  fern agy [--no-garden] [--new|--continue|--resume] [-- agy args]
  fern profiles                                     who each profile is logged in as
  fern profiles add <name> --harness claude|codex|agy [--isolated|--dir <path>] [--label <l>] [--permissions <mode>]
  fern profiles remove <name>
  fern login <profile>
  fern logout                                       sign out of Fern on this machine
  fern roles [list|edit|add <name> --purpose <p> [--preamble <text>]]
  fern log export --run <run>
  fern workers --run <run>                         stream worker results for the Claude Code mod
  fern mcp [--run <run>] [--agent <id>]            the garden's MCP tools over stdio, for Codex and agy`

type Parsed = { positional: string[]; flags: Record<string, string | true>; rest: string[] }

const BOOLEAN = new Set(['no-garden', 'new', 'continue', 'resume', 'isolated', 'help'])

function parse(argv: readonly string[]): Parsed {
  const out: Parsed = { positional: [], flags: {}, rest: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      out.rest = argv.slice(i + 1)
      break
    }
    if (arg.startsWith('--')) {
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

async function roles(p: Parsed) {
  const [, action = 'list', name] = p.positional
  if (action === 'list') {
    for (const role of loadRoles()) console.log(`${role.name}: ${role.purpose}`)
    return
  }
  if (action === 'edit') {
    loadRoles()
    const editor = process.env.VISUAL || process.env.EDITOR
    if (!editor) throw new Error(`fern: set VISUAL or EDITOR, or open ${rolesPath()} yourself.`)
    const code = await Bun.spawn([...editor.split(' '), rolesPath()], { stdio: ['inherit', 'inherit', 'inherit'] }).exited
    loadRoles()
    process.exit(code)
  }
  if (action === 'add') {
    if (name === undefined) throw new Error('fern: name the role: fern roles add <name> ...')
    const all = loadRoles()
    if (all.some(r => r.name === name)) throw new Error(`fern: a role named ${name} already exists. Edit it with fern roles edit.`)
    const purpose = flag(p, 'purpose')
    if (!purpose) throw new Error('fern: --purpose is required')
    saveRoles([...all, { name, purpose, preamble: flag(p, 'preamble') ?? `You are a ${name}. ${purpose}` }])
    console.log(`Added ${name}.`)
    return
  }
  throw new Error(`fern: roles takes list, edit or add, not ${action}`)
}

async function logExport(p: Parsed) {
  const run = flag(p, 'run')
  if (p.positional[1] !== 'export' || run === undefined) throw new Error('fern: fern log export --run <run>')
  const res = await fetch(`${GARDEN_URL}/export?run=${encodeURIComponent(run)}`).catch(() => {
    throw new Error('fern: the log needs the garden daemon. Run fern daemon first.')
  })
  if (!res.ok) throw new Error(`fern: ${await res.text()}`)
  process.stdout.write(await res.text())
}

// The engine limits HTTP streams to ten minutes. Keep one request open for the life of the mod instead.
async function workers(p: Parsed) {
  const run = flag(p, 'run')
  if (!run) throw new Error('fern: fern workers --run <run>')
  const init = { headers: { 'x-fern-run': run }, redirect: 'error', timeout: false } as const
  const res = await fetch(`${GARDEN_URL}/workers`, init)
  if (!res.ok) throw new Error(`fern: worker stream failed (${res.status}): ${await res.text()}`)
  for await (const chunk of res.body!) process.stdout.write(chunk)
  throw new Error('fern: the garden closed the worker stream.')
}

// Codex and agy start MCP servers over stdio: each line in is posted to the garden, each answer written back. Codex
// names the run in its arguments. agy has one entry for every session, so the run comes from the environment Fern
// launched it with.
function mcpShim(p: Parsed) {
  const run = flag(p, 'run') ?? process.env.FERN_RUN
  if (run === undefined) throw new Error('fern: fern mcp needs --run <run> or FERN_RUN. Launch the harness with fern start.')
  const agent = flag(p, 'agent') ?? process.env.FERN_AGENT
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
  if (command === undefined || p.flags.help === true || command === 'help') return console.log(USAGE)
  if (command === 'garden') return garden({ attach: flag(p, 'attach'), replay: flag(p, 'replay') })
  if (command === 'daemon') {
    if (p.positional.length === 1) return runDaemon()
    if (p.positional.length === 2 && p.positional[1] === 'stop') return stopDaemon()
    throw new Error('fern: fern daemon [stop]')
  }
  if (command === 'start' || command === 'agy') {
    const session: Session | undefined = p.flags.continue ? 'continue' : p.flags.resume ? 'resume' : p.flags.new ? 'new' : undefined
    const opts = { session, noGarden: p.flags['no-garden'] === true, args: p.rest }
    if (command === 'agy') {
      if (p.positional.length > 1) throw new Error('fern: fern agy takes no profile. Use fern start <profile> for another one.')
      return agy(opts)
    }
    return start({ profile: p.positional[1], ...opts })
  }
  if (command === 'profiles') {
    const [, action, name] = p.positional
    if (action === undefined) return listProfiles()
    if (action === 'add' && name !== undefined) return addProfile(name, { harness: flag(p, 'harness'), dir: flag(p, 'dir'), isolated: p.flags.isolated === true, label: flag(p, 'label'), permissions: flag(p, 'permissions') })
    if (action === 'remove' && name !== undefined) return removeProfile(name)
    throw new Error('fern: fern profiles [add|remove] <name>')
  }
  if (command === 'login') return login(p.positional[1])
  if (command === 'logout') return logout()
  if (command === 'roles') return roles(p)
  if (command === 'log') return logExport(p)
  if (command === 'workers') return workers(p)
  if (command === 'mcp') return mcpShim(p)
  throw new Error(`fern: no command ${command}. Run fern help.`)
}

main().catch(error => {
  console.error((error as Error).message)
  process.exit(1)
})
