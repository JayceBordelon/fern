// How Fern launches a harness: on the user's own login, sending telemetry to the garden with every content flag
// off, and with the garden's MCP server attached.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Harness } from './config'
import { ORCHESTRATOR_PROMPT } from './orchestrator'
import { GARDEN_URL, HOST, OTLP_PORT } from './paths'

const OTLP = `http://${HOST}:${OTLP_PORT}`
export const MILESTONES_TOOL = 'mcp__garden__milestones'
// Credentials from the environment would override the harness's own login.
const CREDENTIAL_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE']
const CONTENT_OFF = { OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_ASSISTANT_RESPONSES: '0', OTEL_LOG_TOOL_DETAILS: '0', OTEL_LOG_TOOL_CONTENT: '0', OTEL_LOG_RAW_API_BODIES: '0' }

// The harness's own executable on PATH, or null when it is not installed.
export function which(harness: Harness) {
  return Bun.which(harness)
}

export function need(harness: Harness) {
  const path = which(harness)
  if (path === null) throw new Error(`fern: ${harness} is not installed (not found on PATH)`)
  return path
}

// The command that runs this same Fern again, from a checkout or a compiled executable.
export function self(): string[] {
  return Bun.main.includes('$bunfs') || Bun.main.includes('~BUN') ? [process.execPath] : [process.execPath, Bun.main]
}

export function loginEnv() {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) if (CREDENTIAL_VARS.includes(name) || name.startsWith('CLAUDE_CODE_USE_')) delete env[name]
  return env
}

export function harnessEnv(harness: Harness, run: string, agent?: string): NodeJS.ProcessEnv {
  const env = loginEnv()
  const resource = agent === undefined ? `fern.run=${run}` : `fern.run=${run},fern.agent=${agent}`
  Object.assign(env, { FERN_RUN: run, FERN_GARDEN: '1', OTEL_RESOURCE_ATTRIBUTES: resource })
  if (agent !== undefined) env.FERN_AGENT = agent
  else delete env.FERN_AGENT
  if (harness === 'claude') {
    Object.assign(env, CONTENT_OFF, {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_ENDPOINT: OTLP,
      OTEL_LOGS_EXPORT_INTERVAL: '2000',
    })
  }
  // agy reads OTEL_RESOURCE_ATTRIBUTES too. On agy 1.6.0 its logs carried ids, token counts and tool names, no text.
  if (harness === 'agy') {
    Object.assign(env, CONTENT_OFF, {
      ANTIGRAVITY_OTEL_ENABLED: 'true',
      ANTIGRAVITY_OTEL_LOGS_EXPORTER: 'otlp',
      ANTIGRAVITY_OTEL_TRACES_EXPORTER: 'none',
      ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: OTLP,
    })
  }
  return env
}

// Claude Code: the garden's MCP server over HTTP, the run and agent in headers.
export function claudeMcp(run: string, agent?: string) {
  const headers: Record<string, string> = { 'X-Fern-Run': run, ...(agent === undefined ? {} : { 'X-Fern-Agent': agent }) }
  return JSON.stringify({ mcpServers: { garden: { type: 'http', url: `${GARDEN_URL}/mcp`, headers } } })
}

// Driver hooks name subagents and attach their ids to milestones. The status line reports plan windows.
export function claudeSettings(run: string) {
  const [command, ...args] = self()
  const hooks = [{ type: 'command', command, args: [...args, 'hook', '--run', run], timeout: 2 }]
  const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`
  return JSON.stringify({
    statusLine: { type: 'command', command: [...self(), 'statusline'].map(quote).join(' ') },
    hooks: {
      SessionStart: [{ hooks }],
      PreToolUse: [{ matcher: `Agent|Task|${MILESTONES_TOOL}`, hooks }],
      SubagentStart: [{ hooks }],
      SubagentStop: [{ hooks }],
    },
  })
}

// Codex and Antigravity start the same garden server over stdio.
function gardenStdio(run: string, agent?: string) {
  const [command, ...args] = self()
  return { command, args: [...args, 'mcp', '--run', run, ...(agent === undefined ? [] : ['--agent', agent])] }
}

export function codexConfig(run: string, agent?: string): string[] {
  const { command, args } = gardenStdio(run, agent)
  return [
    '-c', `otel.exporter={otlp-http={endpoint=${JSON.stringify(`${OTLP}/v1/logs`)},protocol="binary"}}`,
    '-c', 'otel.log_user_prompt=false',
    '-c', `mcp_servers.garden.command=${JSON.stringify(command)}`,
    '-c', `mcp_servers.garden.args=${JSON.stringify(args)}`,
    '-c', 'mcp_servers.garden.default_tools_approval_mode="approve"',
  ]
}

// agy reads MCP definitions from workspace roots. Give each driver or worker a private root
// so concurrent processes never share a run or agent id or modify the user's configuration.
export function agyWorkspace(run: string, agent?: string, orchestrate = true) {
  const dir = mkdtempSync(join(tmpdir(), 'fern-agy-'))
  const clean = () => rmSync(dir, { recursive: true, force: true })
  try {
    mkdirSync(join(dir, '.agents'))
    if (agent === undefined && orchestrate) writeFileSync(join(dir, 'AGENTS.md'), ORCHESTRATOR_PROMPT, { mode: 0o600 })
    const garden = gardenStdio(run, agent)
    writeFileSync(join(dir, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { garden } }), { mode: 0o600 })
    return { dir, clean }
  } catch (error) {
    clean()
    throw error
  }
}
