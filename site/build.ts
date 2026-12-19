// Builds site/index.html and site/404.html for fern-agent.com from the same garden as the sign-in pages: bun site/build.ts
import { CSS, SCRIPT, WORDMARK, consentShots, packScene, safeJson } from '../cli/pages'
import { GARDEN, drawGarden, type Gardener } from '../cli/draw/garden'
import { BACKGROUND, DIM, FROND, LINE, SECONDARY, SPROUT, TEXT } from '../cli/draw/tokens'

const REPO = 'https://github.com/JayceBordelon/fern'
const SEED = 20261218
// Octicons mark-github.
const GITHUB_MARK = '<svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>'

const SITE_CSS = `.shell{max-width:680px}
.top-links{display:flex;align-items:center;gap:16px}
.top a{display:inline-flex;align-items:center;color:${SECONDARY.hex};text-decoration:none}
.top a.nav-link{font-size:13px}
.top a:hover,.top a:focus-visible{color:${FROND.hex};outline:none}
h1{font-size:22px}
.steps{display:flex;flex-direction:column;gap:18px;margin:0;padding:0;list-style:none}
.step{display:flex;flex-direction:column;gap:7px}
.step-title{font-size:12.5px;color:${DIM.hex}}
.cmd{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border:1px solid ${LINE.hex};border-radius:7px;color:${TEXT.hex};font-size:13px;overflow-x:auto}
.cmd code{white-space:nowrap}
.cmd code.sh::before{content:'$ ';color:${DIM.hex}}
.copy{appearance:none;flex:0 0 auto;border:0;background:none;padding:0;color:${SECONDARY.hex};font:inherit;font-size:12px;cursor:pointer}
.copy:hover,.copy:focus-visible{color:${FROND.hex};outline:none}`

const NOT_FOUND_CSS = `body{margin:0}
body{min-height:100svh}
body{display:grid}
body{place-items:center}
body{background:${BACKGROUND.hex}}
body{color:${TEXT.hex}}
body{font:14px/1.4 ui-monospace,'SFMono-Regular',Menlo,Monaco,Consolas,'Liberation Mono',monospace}
main{width:min(600px,90vw)}
main{text-align:center}
.mark{height:26px}
.garden{display:block}
.garden{width:100%}
.garden{margin:24px 0}
h1{font-size:clamp(18px,5vw,22px)}
h1{margin:0 0 16px}
a{display:inline-block}
a{color:${FROND.hex}}
a{padding:13px 18px}
a{text-underline-offset:4px}
a:hover,a:focus-visible{color:${SPROUT.hex}}
a:focus-visible{outline:2px solid}
@media (prefers-reduced-motion:no-preference){
  .poses{animation:search 4s steps(3)}
  @keyframes search{to{transform:translateY(-300%)}}
}`

const COPY = `document.querySelectorAll('.copy').forEach(function(b){b.addEventListener('click',function(){
navigator.clipboard.writeText(b.dataset.cmd).then(function(){b.textContent='copied';setTimeout(function(){b.textContent='copy'},1400)})})})`

const header = () =>
  `<header class="top"><a href="/" aria-label="Fern home">${WORDMARK}</a><nav class="top-links" aria-label="Primary"><a class="nav-link" href="/docs">Docs</a><a href="${REPO}" aria-label="Fern on GitHub">${GITHUB_MARK}</a></nav></header>`

const step = (title: string, cmd: string) =>
  `<li class="step"><span class="step-title">${title}</span><div class="cmd"><code class="sh">${cmd}</code><button type="button" class="copy" data-cmd="${cmd}">copy</button></div></li>`

export function sitePage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fern, a terminal garden for coding agents</title>
<meta name="description" content="One command for Claude Code, Codex and Antigravity, with a braille garden that grows with your context and routes work to the right model.">
<meta property="og:title" content="Fern">
<meta property="og:description" content="A terminal garden for coding agents.">
<link rel="icon" href="/fern-mark.svg" type="image/svg+xml">
<style>${CSS}
${SITE_CSS}</style>
</head>
<body>
<main class="shell">
${header()}
<section class="pane" aria-label="Fern garden">
<div class="stage"><pre id="garden" class="garden" role="img" aria-label="Animated braille garden where a little green gardener tends a fern"></pre></div>
</section>
<section class="panel">
<div class="intro">
<h1>A terminal garden for coding agents</h1>
</div>
<ol class="steps">
${step('1. Install', 'curl -fsSL https://fern-agent.com/install | sh')}
${step('2. Start a session', 'fern')}
</ol>
</section>
</main>
<script id="scene" type="application/json">${safeJson(packScene(consentShots(SEED)))}</script>
<script>${SCRIPT}</script>
<script>${COPY}</script>
</body>
</html>
`
}

// The missing fern leaves room for a braille 404 over its mound.
const DIGITS = [
  '⠀⠀⢀⡾⣿⡇⠀⠀⢀⣴⠿⠿⢷⣄⠀⠀⠀⠀⢀⡾⣿⡇⠀',
  '⠀⢀⡾⠁⣿⡇⠀⠀⣾⡏⠀⠀⠈⣿⡆⠀⠀⢀⡾⠁⣿⡇⠀',
  '⢀⡾⠁⠀⣿⡇⠀⠀⣿⡇⠀⠀⠀⣿⡇⠀⢀⡾⠁⠀⣿⡇⠀',
  '⠿⠿⠿⠿⣿⡿⠇⠀⢿⣇⠀⠀⢀⣿⠇⠀⠿⠿⠿⠿⣿⡿⠇',
  '⠀⠀⠀⠀⣿⡇⠀⠀⠈⠻⣶⣶⡾⠋⠀⠀⠀⠀⠀⠀⣿⡇⠀',
]

function emptyPatch() {
  const poses: Partial<Gardener>[] = [
    { legs: 'kneel', arms: 'palm', face: 'worried', gx: 1, gy: 1, lean: 1 },
    { facing: -1, gx: 1, lean: -1 },
    { gx: 1, gy: -1 },
  ]
  const fern = { ...GARDEN.fern, bare: true }
  // Stack three frames in one SVG. Each braille cell occupies 10 by 18 units.
  const height = 14 * 18
  const row = (x: number, y: number, cells: number, line: string) =>
    `<text x="${x * 10}" y="${y * 18 + 14}" textLength="${cells * 10}" lengthAdjust="spacingAndGlyphs">${line}</text>`
  const frames = poses.map((pose, index) => {
    const me = { ...GARDEN.me, x: 26, ...pose }
    const size = { cells: 60, rows: 20 }
    const art = drawGarden({ ...GARDEN, fern, me }, size)
    const rows = art.slice(-9).map((runs, y) => {
      // Braille blanks keep the same width as the dots on either side.
      const line = runs.map(([text, tone]) => tone ? `<tspan fill="${tone.hex}">${text}</tspan>` : '\u2800'.repeat(text.length)).join('')
      return row(0, y + 5, size.cells, line)
    })
    return `<g transform="translate(0 ${index * height})">\n${rows.join('\n')}\n</g>`
  })
  return `<svg class="garden" viewBox="0 0 600 ${height}" role="img" aria-label="404. A little green gardener searches an empty patch.">
<g fill="${FROND.hex}">
${DIGITS.map((line, y) => row(25, y + 2, line.length, line)).join('\n')}
</g>
<g class="poses">${frames.join('\n')}</g>
</svg>`
}

export function notFoundPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>404, Fern</title>
<meta name="description" content="This page is not here.">
<link rel="icon" href="/fern-mark.svg" type="image/svg+xml">
<style>${NOT_FOUND_CSS}</style>
</head>
<body>
<main>
${WORDMARK}
${emptyPatch()}
<h1>This page is not here.</h1>
<nav>
<a href="/">Home</a>
<a href="/docs">Docs</a>
</nav>
</main>
</body>
</html>
`
}

if (import.meta.main) {
  await Bun.write(new URL('./index.html', import.meta.url), sitePage())
  await Bun.write(new URL('./404.html', import.meta.url), notFoundPage())
}
