// Builds the release assets in dist/: one self-contained fern per platform, packed as bin/fern, and SHA256SUMS.
// After ./scripts/setup: .tools/bun/bin/bun scripts/release.ts [target...]
import { $ } from 'bun'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// x64 builds for the baseline CPU so older machines without AVX2 run them too.
const TARGETS: Record<string, string> = {
  'darwin-arm64': 'bun-darwin-arm64',
  'darwin-x64': 'bun-darwin-x64-baseline',
  'linux-x64': 'bun-linux-x64-baseline',
  'linux-arm64': 'bun-linux-arm64',
}

const ROOT = join(import.meta.dir, '..')
const DIST = join(ROOT, 'dist')

async function pack(target: string) {
  const stage = join(DIST, 'stage', target)
  // The store worker is a second entrypoint, so new Worker finds it inside the compiled binary.
  await $`${process.execPath} build --compile --target=${TARGETS[target]} cli/fern.ts cli/store-worker.ts --outfile ${join(stage, 'bin', 'fern')}`.cwd(ROOT).quiet()
  await $`tar --no-xattrs -czf ${join(DIST, `fern-${target}.tar.gz`)} -C ${stage} bin`.env({ ...process.env, COPYFILE_DISABLE: '1' })
}

async function sums() {
  const lines = []
  for (const name of readdirSync(DIST).filter(f => f.endsWith('.tar.gz')).sort()) {
    const hash = new Bun.CryptoHasher('sha256').update(await Bun.file(join(DIST, name)).arrayBuffer()).digest('hex')
    lines.push(`${hash}  ${name}\n`)
  }
  await Bun.write(join(DIST, 'SHA256SUMS'), lines.join(''))
}

if (import.meta.main) {
  const targets = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(TARGETS)
  const unknown = targets.filter(t => !(t in TARGETS))
  if (unknown.length > 0) throw new Error(`release: no target ${unknown.join(', ')}. Targets: ${Object.keys(TARGETS).join(', ')}`)
  rmSync(DIST, { recursive: true, force: true })
  mkdirSync(DIST, { recursive: true })
  for (const target of targets) {
    await pack(target)
    console.log(`dist/fern-${target}.tar.gz`)
  }
  rmSync(join(DIST, 'stage'), { recursive: true, force: true })
  await sums()
  console.log('dist/SHA256SUMS')
}
