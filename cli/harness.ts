// How Fern launches a harness: on the profile's account, sending telemetry to the garden with every content flag
// off, and with the garden's MCP server attached.
import type { Harness, Profile } from './config'
import { GARDEN_URL, HOST, OTLP_PORT } from './paths'

const OTLP = `http://${HOST}:${OTLP_PORT}`
// Credentials from the environment would override the profile's own login.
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

export function accountEnv(profile: Profile | null) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) if (CREDENTIAL_VARS.includes(name) || name.startsWith('CLAUDE_CODE_USE_')) delete env[name]
  delete env.CLAUDE_CONFIG_DIR
  delete env.CODEX_HOME
  if (profile?.config_dir) env[profile.harness === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = profile.config_dir
  return env
}

export function harnessEnv(harness: Harness, profile: Profile | null, run: string, agent?: string): NodeJS.ProcessEnv {
  const env = accountEnv(profile)
  const resource = [`fern.run=${run}`, ...(profile === null ? [] : [`fern.profile=${profile.label}`])].join(',')
  Object.assign(env, { FERN_RUN: run, FERN_GARDEN: '1', OTEL_RESOURCE_ATTRIBUTES: resource })
  if (agent !== undefined) env.FERN_AGENT = agent
  else delete env.FERN_AGENT
  if (harness === 'claude') {
    env.FERN_SHARE_USAGE = profile?.config_dir ? '0' : '1'
    if (agent === undefined) env.FERN_CLI = JSON.stringify(self())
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
    Object.assign(env, {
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

// Codex: telemetry and the garden's MCP server through config overrides, the server as Fern's own stdio shim, its
// tools approved so a worker with no one to ask can still report milestones.
export function codexConfig(run: string, agent?: string): string[] {
  const shim = self()
  const args = [...shim.slice(1), 'mcp', '--run', run, ...(agent === undefined ? [] : ['--agent', agent])]
  return [
    '-c', `otel.exporter={otlp-http={endpoint=${JSON.stringify(`${OTLP}/v1/logs`)},protocol="binary"}}`,
    '-c', 'otel.log_user_prompt=false',
    '-c', `mcp_servers.garden.command=${JSON.stringify(shim[0])}`,
    '-c', `mcp_servers.garden.args=${JSON.stringify(args)}`,
    '-c', 'mcp_servers.garden.default_tools_approval_mode="approve"',
  ]
}

// Antigravity reads MCP servers only from its user-level mcp_config.json, so `agy mcp add` registers the stdio shim
// there once for every session. The shim takes its run and agent from FERN_RUN and FERN_AGENT, which agy passes on.
export function agyMcp(): string[] {
  return [need('agy'), 'mcp', 'add', 'garden', '--', ...self(), 'mcp']
}

export function claudePermissions(permissions: Profile['permissions']): string[] {
  if (permissions === 'default') return []
  if (permissions === 'dangerously-skip-permissions') return ['--dangerously-skip-permissions']
  return ['--permission-mode', permissions]
}
