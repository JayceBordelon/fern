// Export Fern's own braille poses, tokens, consent page and public tool schemas at build time.
// Each reel is independently compressed. A viewer only inflates the current size and fill.
import { join } from 'node:path'
import { GARDEN, act, drawGarden, grownTo, pruneTo, regrounded, seeded } from '../cli/draw/garden'
import { CREW, TOKENS, type Tone } from '../cli/draw/tokens'
import { consentPage, errorPage } from '../cli/pages'
import { WORKER_NOTE } from '../cli/workers'
import { handle } from '../cli/mcp'
import { ORCHESTRATOR_PROMPT } from '../cli/orchestrator'
import { DRIVERS, modelsFor } from '../cli/launch'
import { NOTICE_VERSION, SUPABASE } from '../cli/account'
import { help } from '../cli/fern'

const dir = process.argv[2]!
await Bun.write(join(dir, 'worker.txt'), WORKER_NOTE('FERN_AGENT_ID'))
const tools = async (agent: string | null) => {
  const list = await handle({ id: 1, method: 'tools/list' }, 'run', agent, {} as never, () => {}, '')
  return (list as { result: { tools: {name:string}[] } }).result.tools
}
await Bun.write(join(dir, 'tools.json'), JSON.stringify({ driver: await tools(null), worker: await tools('w1') }))
await Bun.write(join(dir, 'consent.html'), consentPage('FERN_CALLBACK_STATE', { seed: 37 }))
await Bun.write(join(dir, 'error.html'), errorPage('Sign-in did not finish', 'Run fern login in your terminal to try again.'))

const palette: Tone[] = [TOKENS.frond, TOKENS.secondary, TOKENS.dim, TOKENS.ember, TOKENS.sprout, ...CREW, ...Object.values(TOKENS)]
await Bun.write(join(dir,'colors.json'),JSON.stringify(palette.map(t => {
  const rgb = t.hex.slice(1).match(/../g)!.map(s => parseInt(s,16)).join(';')
  return ['\x1b[38;5;'+t.ansi+'m','\x1b[38;2;'+rgb+'m']
})))
const archive: Uint8Array[] = []
const index: string[] = []
let offset = 0
for (const cells of [16, 18, 22, 26]) {
  const size = {cells, rows: cells === 16 ? 7 : 8}
  for (let step=0;step<=20;step++) {
    const base = regrounded(grownTo(GARDEN,step*5),size)
    const home = act(base,size,seeded(812),'water').at(-1)!.garden
    const prune = act(pruneTo(home,0),size,seeded(25),'prune')
    const animation = [{garden:home,ms:3500}, ...act(home,size,seeded(384),'water')]
    // Use the shears leading up to the first cut. The incoming reading determines regrowth.
    const cutting = prune.slice(0,Math.min(16,prune.findIndex(s=>s.garden.me.tool==='shut')+3))
    for (const shots of [animation,cutting.length ? cutting : prune.slice(0,4)]) {
      const bytes = Bun.gzipSync(JSON.stringify(shots.map(({garden,ms}) => [ms,drawGarden(garden,size).map(row =>
        row.map(([s,t]) => [t ? palette.indexOf(t) : 2,s]))])))
      archive.push(bytes)
      index.push('('+offset+','+(offset+bytes.length)+')')
      offset += bytes.length
    }
  }
}
await Bun.write(join(dir,'sprites.bin'),Buffer.concat(archive))
await Bun.write(join(dir,'offsets.rs'),'&['+index.join(',')+']')
await Bun.write(join(dir,'help.txt'),help().replace(/\x1b\[[0-9;]*m/g,'').replace('--full, ',''))
await Bun.write(join(dir,'driver.txt'),ORCHESTRATOR_PROMPT)

// Keep the driver picker, server configuration and CLI colors tied to the same sources as the site.
const modelPairs = DRIVERS.flatMap(driver => modelsFor(driver.id).map(model =>
  '(' + JSON.stringify(driver.id) + ',' + JSON.stringify(model.id) + ',' + model.recommended + ')'))
await Bun.write(join(dir,'models.rs'), '&[' + modelPairs.join(',') + ']')
const tones = ['frond','secondary','dim','ember','crozier','moss'] as const
await Bun.write(join(dir,'tones.rs'), 'match tone {' + tones.map(name => {
  const { hex, ansi } = TOKENS[name]
  const rgb = hex.slice(1).match(/../g)!.map(s => parseInt(s,16))
  return 'Tone::' + name[0]!.toUpperCase() + name.slice(1) + ' => (' + [...rgb,ansi].join(',') + ')'
}).join(',') + '}')
await Bun.write(join(dir, 'account.rs'), [
  'pub const NOTICE_VERSION:i64=' + NOTICE_VERSION,
  '#[cfg(not(test))] pub const SUPABASE_URL:&str=' + JSON.stringify(SUPABASE.url),
  'const SUPABASE_PUBLISHABLE_KEY:&str=' + JSON.stringify(SUPABASE.key),
].join(';\n') + ';')
