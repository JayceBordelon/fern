import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const tracked = Bun.spawnSync(['git', 'ls-files'], { cwd: ROOT }).stdout.toString().split('\n').filter(f => f !== '' && !f.startsWith('assets/png/'))

// Nothing in the repo may point at one person's machine or name its owner outside the published repo slug and
// the license.
test('no home paths, local usernames or personal identifiers anywhere in the repo', () => {
  const owner = ['Jayce', 'Bordelon']
  const banned = [/\/Users\/[a-z]/, /\/home\/[a-z]/, /[A-Z]:\\Users\\/, new RegExp(owner.join('').toLowerCase()), new RegExp(['8986', '7744'].join('')), /@users\.noreply/]
  const misses: string[] = []
  for (const file of tracked) {
    if (!existsSync(join(ROOT, file))) continue // git ls-files includes unstaged deletions.
    const text = readFileSync(join(ROOT, file), 'utf8')
    for (const pattern of banned) if (pattern.test(text)) misses.push(`${file}: ${pattern}`)
    if (file !== 'LICENSE' && text.includes(owner.join(' '))) misses.push(`${file}: the owner's name`)
  }
  expect(misses).toEqual([])
})

// package.json is the one place the release version lives: fern --version, the release tag and the formula read it.
test('only package.json carries a release version', () => {
  const SEMVER = /^\d+\.\d+\.\d+$/
  const version = (file: string) => (JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as { version?: unknown }).version
  expect(version('package.json')).toMatch(SEMVER)
  const json = tracked.filter(f => f.endsWith('.json') && f !== 'package.json' && existsSync(join(ROOT, f)))
  expect(json.filter(f => SEMVER.test(String(version(f))))).toEqual([])
})

// Every listener binds loopback only.
test('the daemon binds 127.0.0.1 and nothing else', () => {
  const daemon = readFileSync(join(ROOT, 'cli', 'daemon.ts'), 'utf8')
  expect(daemon.match(/hostname: HOST/g)?.length).toBe(2)
  expect(readFileSync(join(ROOT, 'cli', 'paths.ts'), 'utf8')).toContain("export const HOST = '127.0.0.1'")
})
