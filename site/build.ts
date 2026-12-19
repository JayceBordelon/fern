// Builds site/index.html and site/404.html for fern-agent.com from the same garden as the sign-in pages: bun site/build.ts
import { CSS, SCRIPT, WORDMARK, consentShots, notFoundShots, packScene, safeJson } from '../cli/pages'
import { DIM, FROND, LINE, SECONDARY, TEXT } from '../cli/draw/tokens'

const REPO = 'https://github.com/JayceBordelon/fern'
const SEED = 20261218
const NOT_FOUND_TRIM = 8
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

const NOT_FOUND_CSS = `.garden{min-height:calc(${20 - NOT_FOUND_TRIM} * 1.32em)}
.code{font-size:12px;color:${DIM.hex};letter-spacing:0.06em}
.nav-actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.nav-actions a{display:inline-flex;align-items:center;justify-content:center;text-decoration:none}
.btn-ghost{border:1px solid ${LINE.hex};border-radius:7px;padding:9px 18px;font-family:inherit;font-size:13px;font-weight:600;line-height:1.2;color:${TEXT.hex};background:none;transition:border-color 120ms ease,color 120ms ease}
.btn-ghost:hover,.btn-ghost:focus-visible{border-color:${FROND.hex};color:${FROND.hex};outline:none}
@media (prefers-reduced-motion:reduce){.btn-ghost{transition:none}}
@media (max-width:480px){.nav-actions a{width:100%}}`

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

export function notFoundPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>404, Fern</title>
<meta name="description" content="This page is not here.">
<link rel="icon" href="/fern-mark.svg" type="image/svg+xml">
<style>${CSS}
${SITE_CSS}
${NOT_FOUND_CSS}</style>
</head>
<body>
<main class="shell">
${header()}
<section class="pane" aria-label="Empty garden patch">
<div class="stage"><pre id="garden" class="garden" role="img" aria-label="Animated braille garden where a little green gardener searches an empty patch"></pre></div>
</section>
<section class="panel">
<div class="intro">
<span class="code">404</span>
<h1>This page is not here.</h1>
</div>
<nav class="nav-actions" aria-label="Where to go">
<a class="btn" href="/">Home</a>
<a class="btn-ghost" href="/docs">Docs</a>
</nav>
</section>
</main>
<script id="scene" type="application/json">${safeJson(packScene(notFoundShots(), undefined, NOT_FOUND_TRIM))}</script>
<script>${SCRIPT}</script>
</body>
</html>
`
}

if (import.meta.main) {
  await Bun.write(new URL('./index.html', import.meta.url), sitePage())
  await Bun.write(new URL('./404.html', import.meta.url), notFoundPage())
}
