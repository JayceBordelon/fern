#!/usr/bin/env bun
// fern: the garden for any agent harness, its account profiles and its worker roles.
import { createInterface } from 'node:readline'
import pkg from '../fern/.claude-plugin/plugin.json'
import { PROVIDER_HARNESS, loadRoles, ordered, rolesPath, saveRoles } from './config'
import { runDaemon, stopDaemon } from './daemon'
import type { Session } from './launch'
import { login, start } from './launch'
import { GARDEN_URL } from './paths'
import { addProfile, listProfiles, removeProfile } from './profiles'
import { garden } from './tui'

const USAGE = `fern ${pkg.version}

  fern garden [--attach <run>] [--replay <file>]   the garden, here
  fern daemon [stop]                               run the garden daemon here or stop it
  fern start [profile] [--tmux|--ghostty] [--new|--continue|--resume] [-- harness args]
  fern profiles                                     who each profile is logged in as
  fern profiles add <name> --harness claude|codex [--isolated|--dir <path>] [--label <l>] [--permissions <mode>]
  fern profiles remove <name>
  fern login <profile>
  fern roles [list|edit|add <name> --purpose <p> --provider anthropic|openai --model <m> --effort <e> --when <w>]
  fern log export --run <run>
  fern mcp --run <run> [--agent <id>]               the garden's MCP tools over stdio, for Codex`

type Parsed = { positional: string[]; flags: Record<string, string | true>; rest: string[] }

const BOOLEAN = new Set(['tmux', 'ghostty', 'new', 'continue', 'resume', 'isolated', 'help'])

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
    for (const role of loadRoles()) {
      console.log(`${role.name}: ${role.purpose}`)
      ordered(role).forEach((c, i) => console.log(`  ${i === 0 ? '*' : ' '} ${c.model} · ${c.effort}${c.profile ? ` · ${c.profile}` : ''} (${c.provider}${c.cost ? `, ${c.cost}` : ''}) ${c.when}`))
    }
    console.log(`\n* recommended. Edit ${rolesPath()} or run fern roles edit.`)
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
    const need = (key: string) => flag(p, key) ?? (() => { throw new Error(`fern: --${key} is required`) })()
    const provider = need('provider')
    if (PROVIDER_HARNESS[provider] === undefined) throw new Error(`fern: --provider must be one of ${Object.keys(PROVIDER_HARNESS).join(', ')}`)
    const purpose = need('purpose')
    saveRoles([...all, { name, purpose, preamble: flag(p, 'preamble') ?? `You are a ${name}. ${purpose}`, candidates: [{ provider, model: need('model'), effort: need('effort'), when: need('when'), default: true }] }])
    loadRoles()
    console.log(`Added ${name}. Add more candidate models with fern roles edit.`)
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

// Codex starts MCP servers over stdio: each line in is posted to the garden, each answer written back.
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
  if (command === undefined || p.flags.help === true || command === 'help') return console.log(USAGE)
  if (command === 'garden') return garden({ attach: flag(p, 'attach'), replay: flag(p, 'replay') })
  if (command === 'daemon') {
    if (p.positional.length === 1) return runDaemon()
    if (p.positional.length === 2 && p.positional[1] === 'stop') return stopDaemon()
    throw new Error('fern: fern daemon [stop]')
  }
  if (command === 'start') {
    const session: Session | undefined = p.flags.continue ? 'continue' : p.flags.resume ? 'resume' : p.flags.new ? 'new' : undefined
    return start({ profile: p.positional[1], session, tmux: p.flags.tmux === true, ghostty: p.flags.ghostty === true, args: p.rest })
  }
  if (command === 'profiles') {
    const [, action, name] = p.positional
    if (action === undefined) return listProfiles()
    if (action === 'add' && name !== undefined) return addProfile(name, { harness: flag(p, 'harness'), dir: flag(p, 'dir'), isolated: p.flags.isolated === true, label: flag(p, 'label'), permissions: flag(p, 'permissions') })
    if (action === 'remove' && name !== undefined) return removeProfile(name)
    throw new Error('fern: fern profiles [add|remove] <name>')
  }
  if (command === 'login') return login(p.positional[1])
  if (command === 'roles') return roles(p)
  if (command === 'log') return logExport(p)
  if (command === 'mcp') return mcpShim(p)
  throw new Error(`fern: no command ${command}. Run fern help.`)
}

main().catch(error => {
  console.error((error as Error).message)
  process.exit(1)
})
