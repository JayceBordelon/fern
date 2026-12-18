// `fern update`: the latest release binary for this platform, checked against its SHA256SUMS, in place of this one.
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import pkg from '../fern/.claude-plugin/plugin.json'
import { staleDaemon } from './daemon'
import { self } from './harness'
import { GARDEN_URL } from './paths'

const RELEASES = 'https://github.com/JayceBordelon/fern/releases'
const OS: Record<string, string> = { darwin: 'darwin', linux: 'linux', win32: 'windows' }

export function asset(platform: string = process.platform, arch: string = process.arch) {
  const os = OS[platform]
  if (os === undefined || !['x64', 'arm64'].includes(arch) || (os === 'windows' && arch !== 'x64')) throw new Error(`fern: there is no fern release for ${platform} ${arch}.`)
  return `fern-${os}-${arch}${os === 'windows' ? '.exe' : ''}`
}

export function verify(bytes: Uint8Array, sums: string, name: string) {
  const want = sums.split('\n').find(line => line.endsWith(`  ${name}`))?.slice(0, 64)
  if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== want) throw new Error(`fern: ${name} does not match its SHA256SUMS entry. Nothing was changed.`)
}

async function download(url: string) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`fern: could not download ${url} (${res.status}).`)
  return res
}

// Windows lets a running executable be renamed but not replaced, so the old one steps aside first.
export async function update() {
  const [exe, script] = self()
  if (script !== undefined) throw new Error('fern: fern update replaces a release binary. Update a checkout with git pull.')
  const latest = await fetch(`${RELEASES}/latest`, { redirect: 'manual' })
  const tag = latest.headers.get('location')?.split('/tag/')[1]
  if (tag === undefined) throw new Error(`fern: could not find the latest release (${latest.status}).`)
  const version = tag.replace(/^v/, '')
  if (version === pkg.version) return console.log(`fern ${pkg.version} is the latest.`)
  const name = asset()
  const [bytes, sums] = await Promise.all([download(`${RELEASES}/download/${tag}/${name}`).then(res => res.bytes()), download(`${RELEASES}/download/${tag}/SHA256SUMS`).then(res => res.text())])
  verify(bytes, sums, name)
  writeFileSync(`${exe}.new`, bytes, { mode: 0o755 })
  rmSync(`${exe}.old`, { force: true })
  renameSync(exe!, `${exe}.old`)
  renameSync(`${exe}.new`, exe!)
  if (process.platform !== 'win32') rmSync(`${exe}.old`)
  console.log(`Updated fern ${pkg.version} to ${version}.`)
  const health = await fetch(`${GARDEN_URL}/health`).then(res => res.json() as Promise<{ fern: string }>, () => null)
  const stale = health && staleDaemon(health.fern, version)
  if (stale) console.log(stale)
}
