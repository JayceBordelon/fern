// Where Fern keeps its files, from the person's home: the config dir holds profiles and roles, the state dir holds
// the log. FERN_HOME puts both in one folder.
import { homedir } from 'node:os'
import { join } from 'node:path'

const env = process.env

export function configDir() {
  if (env.FERN_HOME) return env.FERN_HOME
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'fern')
  if (process.platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'fern')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'fern')
  return join(homedir(), '.config', 'fern')
}

export function stateDir() {
  if (env.FERN_HOME) return env.FERN_HOME
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'fern')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'fern')
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'fern')
}

export const OTLP_PORT = 4318
export const MCP_PORT = 4319
export const HOST = '127.0.0.1'
export const GARDEN_URL = `http://${HOST}:${MCP_PORT}`
