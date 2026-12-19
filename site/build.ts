// Builds site/index.html for fern-agent.com from the same garden as the sign-in pages: bun site/build.ts
import { CSS, SCRIPT, WORDMARK, consentShots, packScene, safeJson } from '../cli/pages'
import { DIM, FROND, LINE, SECONDARY, TEXT } from '../fern/hooks/tokens'

const REPO = 'https://github.com/JayceBordelon/fern'
const SEED = 20261218

const SITE_CSS = `.shell{max-width:680px}
.top a{color:${SECONDARY.hex};text-decoration:none;font-size:12.5px}
.top a:hover{color:${FROND.hex}}
h1{font-size:22px}
.lead{font-size:14px}
.steps{display:flex;flex-direction:column;gap:18px;margin:0;padding:0;list-style:none}
.step{display:flex;flex-direction:column;gap:7px}
.step-title{font-size:12.5px;color:${DIM.hex}}
.cmd{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border:1px solid ${LINE.hex};border-radius:7px;color:${TEXT.hex};font-size:13px;overflow-x:auto}
.cmd code{white-space:nowrap}
.cmd code.sh::before{content:'$ ';color:${DIM.hex}}
.copy{appearance:none;flex:0 0 auto;border:0;background:none;padding:0;color:${SECONDARY.hex};font:inherit;font-size:12px;cursor:pointer}
.copy:hover,.copy:focus-visible{color:${FROND.hex};outline:none}
.links{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center}
.links a.btn{text-decoration:none}
.links a.plain{color:${SECONDARY.hex};font-size:13px}
.links a.plain:hover{color:${FROND.hex}}
footer{font-size:12px;color:${DIM.hex}}`

const COPY = `document.querySelectorAll('.copy').forEach(function(b){b.addEventListener('click',function(){
navigator.clipboard.writeText(b.dataset.cmd).then(function(){b.textContent='copied';setTimeout(function(){b.textContent='copy'},1400)})})})`

const step = (title: string, cmd: string, shell = true) =>
  `<li class="step"><span class="step-title">${title}</span><div class="cmd"><code${shell ? ' class="sh"' : ''}>${cmd}</code><button type="button" class="copy" data-cmd="${cmd}">copy</button></div></li>`

export function sitePage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fern, a terminal garden for coding agents</title>
<meta name="description" content="One command for Claude Code and Codex, with a braille garden that grows with your context and routes work to the right model.">
<meta property="og:title" content="Fern">
<meta property="og:description" content="A terminal garden for coding agents.">
<link rel="icon" href="/fern-mark.svg" type="image/svg+xml">
<style>${CSS}
${SITE_CSS}</style>
</head>
<body>
<main class="shell">
<header class="top">${WORDMARK}<a href="${REPO}">GitHub</a></header>
<section class="pane" aria-label="Fern garden">
<div class="stage"><pre id="garden" class="garden" role="img" aria-label="Animated braille garden where a little green gardener tends a fern"></pre></div>
</section>
<section class="panel">
<div class="intro">
<h1>A terminal garden for coding agents</h1>
<p class="lead">One command starts Claude Code or Codex with a garden beside it. The fern grows with your context, little gardeners carry work to Claude, GPT and Gemini, and Fern picks the model that does each task well for the least money.</p>
</div>
<ol class="steps">
${step('1. Install the CLI (needs Bun)', 'bun install -g github:JayceBordelon/fern')}
${step('2. Start a session', 'fern')}
${step('3. Optional, inside Claude Code: add the garden mod', '/plugin install fern --marketplace JayceBordelon/fern', false)}
</ol>
<div class="links"><a class="btn" href="${REPO}">View on GitHub</a></div>
</section>
<footer>Open source under the MIT license. The gardener has mittens.</footer>
</main>
<script id="scene" type="application/json">${safeJson(packScene(consentShots(SEED)))}</script>
<script>${SCRIPT}</script>
<script>${COPY}</script>
</body>
</html>
`
}

if (import.meta.main) await Bun.write(new URL('./index.html', import.meta.url), sitePage())
