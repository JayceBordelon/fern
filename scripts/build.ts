// One self-contained fern per platform in dist, with SHA256SUMS beside them. Name targets to build only those.
import { writeFileSync } from 'node:fs'

const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'windows-x64']
const targets = process.argv.slice(2)
let sums = ''
for (const target of targets.length ? targets : TARGETS) {
  if (!TARGETS.includes(target)) throw new Error(`no target ${target}. Choose from ${TARGETS.join(', ')}.`)
  const name = `fern-${target}${target.startsWith('windows') ? '.exe' : ''}`
  const build = Bun.spawnSync([process.execPath, 'build', 'cli/fern.ts', '--compile', `--target=bun-${target}`, '--outfile', `dist/${name}`], { stdio: ['inherit', 'inherit', 'inherit'] })
  if (build.exitCode !== 0) process.exit(build.exitCode)
  sums += `${new Bun.CryptoHasher('sha256').update(await Bun.file(`dist/${name}`).bytes()).digest('hex')}  ${name}\n`
}
writeFileSync('dist/SHA256SUMS', sums)
