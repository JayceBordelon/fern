// Draws the diagrams in docs/diagrams as the plant of docs-site/architecture, in light and dark.
// After editing one, run `node docs-site/src/diagrams/build.mjs` and commit the SVG files.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { BLADE, GLYPHS, LEAF, MARK, SEED, curl, draw, esc, heart, n, pt } from '../../architecture/plant.mjs'

const root = new URL('../../../', import.meta.url)
const read = (path) => readFileSync(new URL(path, root), 'utf8')
const palette = JSON.parse(read('cli/assets/palette.json'))
const tone = (name) => palette.tones[name].hex
const desktop = (name) => palette.desktop.colors[name]
// Same as color-mix(in srgb) in the animation.
const mix = (a, percent, b) => {
  const [x, y] = [a, b].map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)))
  return '#' + x.map((v, i) => Math.round((v * percent + y[i] * (100 - percent)) / 100).toString(16).padStart(2, '0')).join('')
}
const [ink, paper, mist] = [tone('background'), desktop('title'), desktop('detail')]
const [leaf, moss, shoot, tan, ember] = ['frond', 'moss', 'sprout', 'crozier', 'ember'].map(tone)
const [opus, gpt, gemini] = ['violet', 'fuchsia', 'cornflower'].map(tone)
// A drawing has the color of the docs page behind it, so it shows no box there and stays readable anywhere else.
const [night, day] = [...read('docs-site/src/styles/fern.css').matchAll(/--fern-bg: (#\w{6})/g)].map(([, hex]) => hex)

const [pale, slate] = [mix(mist, 30, tone('secondary')), mix(mist, 39, ink)]

const themes = {
  dark: {
    page: night, title: paper, soft: pale, edge: mix(pale, 58, night), line: mix(desktop('track'), 50, desktop('sky')),
    track: desktop('track'), box: desktop('dusk'), part: desktop('hills'), cream: desktop('cream'), seed: tan,
    frond: leaf, stem: mix(leaf, 80, ink), root: mix(leaf, 36, ink), soil: mix(tan, 8, night), ground: mix(tan, 48, night),
    ember, opus, gpt, gemini,
  },
  light: {
    page: day, title: ink, soft: slate, edge: mix(slate, 70, day), line: mix(paper, 62, mist),
    track: mix(mist, 78, tone('dim')), box: mix(paper, 96, shoot), part: mix(paper, 74, shoot), cream: mix(tan, 49, ink), seed: mix(tan, 76, ink),
    frond: moss, stem: mix(moss, 84, paper), root: mix(mix(leaf, 66, moss), 52, paper), soil: mix(tan, 15, day), ground: mix(tan, 48, day),
    ember: mix(ember, 60, ink), opus: mix(opus, 58, ink), gpt: mix(gpt, 56, ink), gemini: mix(gemini, 54, ink),
  },
}

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"
// The last leaf of a vine points at what the vine leads to.
const TIP = 'M0 0Q5.4 4.6 5 13Q0 8.6-5 13Q-5.4 4.6 0 0Z'
// In a garden the root runs below the ground and the names stand below the root.
const GROUND = 128, ROOT = GROUND + 24, NAMES = GROUND + 50

function pen(t) {
  const out = []
  const put = (s) => void out.push(s)
  const line = (d, stroke = t.stem, w = 3.4) => put(`<path d="${d}" stroke="${stroke}" stroke-width="${w}"/>`)
  const shape = (d, fill, x, y, turn = 0, size = 1, way = 1) =>
    put(`<path d="${d}" fill="${fill}" transform="translate(${n(x)} ${n(y)})${turn ? ` rotate(${n(turn)})` : ''} scale(${n(size * way)} ${n(size)})"/>`)
  const rect = (x, y, w, h, r, fill, stroke) =>
    put(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="1.2"` : ''}/>`)
  // Backticks mark the parts set in the monospace face, as in Markdown.
  const text = (x, y, s, { size = 12.5, fill = t.soft, end = 'middle', weight } = {}) => {
    const body = s.split('`').map((part, i) => (i % 2 ? `<tspan font-family="${MONO}" font-size="${n(size * 0.94)}">${esc(part)}</tspan>` : esc(part))).join('')
    put(`<text x="${n(x)}" y="${n(y)}" fill="${fill}" font-size="${size}"${end === 'start' ? '' : ` text-anchor="${end}"`}${weight ? ` font-weight="${weight}"` : ''}>${body}</text>`)
  }
  const title = (x, y, s, end) => text(x, y, s, { size: 13.5, fill: t.title, weight: 600, end })
  const names = (columns, y = NAMES) => {
    for (const [x, name, ...notes] of columns) {
      title(x, y, name)
      notes.forEach((note, i) => text(x, y + 16 + i * 15, note))
    }
  }
  const ground = (y, height) => {
    const top = `M0 ${y + 1}Q50 ${y - 4} 100 ${y - 1}T200 ${y - 1}T300 ${y - 1}T400 ${y - 1}`
    put(`<path d="${top}V${height - 14}a14 14 0 0 1-14 14H14a14 14 0 0 1-14-14Z" fill="${t.soil}"/>`)
    line(top, t.ground, 1.4)
  }
  const rhizome = (from, to, ...hairs) => {
    const step = (to - from) / 3
    line(hairs.map((x, i) => `M${x} ${ROOT + 5}q${i % 2 ? 4 : -4} 6 ${i % 2 ? 2 : -2} 12`).join(''), t.root, 1.7)
    line(`M${from} ${ROOT}Q${n(from + step / 2)} ${ROOT - 4} ${n(from + step)} ${ROOT - 1}T${n(from + step * 2)} ${ROOT}T${to} ${ROOT}`, t.root, 13)
  }
  // The root splits into one strand for each way things can end.
  const strand = (from, to, y, hue) => line(`M${from} ${ROOT}C${from + 22} ${ROOT} ${from + 22} ${y} ${from + 44} ${y}H${to - 10}a10 10 0 0 0 10-10`, hue)

  const disc = (x, y, hue, id = '', r = id === 'orch' ? 16 : 15) => {
    put(`<circle cx="${n(x)}" cy="${n(y)}" r="${r}" fill="${mix(t[hue], 16, t.box)}" stroke="${t[hue]}" stroke-width="2"/>`)
    if (id === 'orch') put(`<g color="${t.frond}" transform="translate(${n(x - r * 0.69)} ${n(y - r * 0.76)}) scale(${n(r * 0.0244)})">${MARK}</g>`)
    else if (id) text(x, y + 4.2, id, { size: id.length > 2 ? 11.4 : 12, fill: t[hue], weight: 700 })
  }
  const badge = (x, y, sign) => {
    put(`<circle cx="${x}" cy="${y}" r="7.2" fill="${sign === '?' ? t.cream : t.ember}" stroke="${t.page}" stroke-width="2"/>`)
    text(x, y + 3.9, sign, { size: 11, fill: t.page, weight: 800 })
  }
  // A growing fern with the head of its agent. `x` is its stem and `y` where the stem starts to curl.
  const fern = (x, y, hue, id, base = ROOT) => {
    const head = heart(x, y)
    line(draw([pt(x, base), ...curl(x, y)]))
    for (let i = 0; GROUND - 13 - i * 18 > y + 12; i++) shape(LEAF, t.stem, x, GROUND - 13 - i * 18, 0, 1.08 - i * 0.17)
    disc(head.x, head.y, hue, id)
  }
  // A full frond has pairs of leaves along a stem that leans a little at the top.
  const frond = (x, base) => {
    const top = 26, along = (s) => [x + 5 * s * s, base + (top - base) * s], lean = (s) => (Math.atan2(10 * s, base - top) * 180) / Math.PI
    line(`M${x} ${base}Q${x} ${(base + top) / 2} ${x + 5} ${top}`, t.frond)
    for (let i = 0; i < 5; i++) for (const way of [1, -1]) shape(LEAF, t.frond, ...along(0.36 + i * 0.1425), lean(0.36 + i * 0.1425) + 6 * way, 1.5 - i * 0.195, way)
    shape('M0 3Q-4.6-4.4 0-13Q4.6-4.4 0 3Z', t.frond, x + 5, top, lean(1))
  }
  // `to` is where the leaf points, in degrees clockwise from the right.
  const limp = (x, y, to, size, hue) => shape(LEAF, hue, x, y, to - (to > 90 ? 205 : 335), size, to > 90 ? 1 : -1)
  // A wilted fern bends over and hangs its head.
  const wilt = (x, hue, id, base = ROOT) => {
    line(`M${x} ${base}C${x - 1} ${(base + 44) / 2} ${x} 44 ${x + 18} 44S${x + 36} 66 ${x + 35} 82`, t.ember)
    for (const [dx, y, to, size] of [[0, 106, 128, 0.95], [0.4, 96, 52, 0.95], [2, 78, 122, 0.85], [7, 53, 60, 0.8], [14, 45, 112, 0.7]]) limp(x + dx, y, to, size, t.ember)
    disc(x + 33, 86, hue, id)
    badge(x + 45.6, 73.4, '!')
  }
  // A cut stem, with the piece that fell.
  const stump = (x, base) => {
    line(`M${x} ${base}V${GROUND - 26}M${x + 13} ${GROUND - 5}l23-12`, t.soft)
    line(`M${x - 5} ${GROUND - 29}l10-5`, t.soft, 2)
    limp(x, GROUND - 12, 200, 0.85, t.soft)
    for (const [dx, dy, to, size] of [[21, -9, 288, 0.6], [22, -10, 12, 0.6], [30, -14, 292, 0.5], [31, -14, 8, 0.5]]) shape(LEAF, t.soft, x + dx, GROUND + dy, to - 205, size)
  }
  // A vine through the soil from one name to another. Its leaves point where it goes.
  const vine = (from, to, top, low, hue, words) => {
    // The words stand in a gap, which leaves some room for wider fonts.
    const way = Math.sign(to - from), middle = (from + to) / 2, half = words.length * 3.05 + 7, side = Math.abs(to - from) / 2 - half - 22
    let odd = 0
    const leaves = (x, y, dx, dy, room) => {
      for (let i = 0, count = Math.floor(room / 21) + 1; i < count; i++) {
        const s = (room - (count - 1) * 21) / 2 + i * 21
        shape(BLADE, hue, x + dx * s, y + dy * s, (Math.atan2(dx, -dy) * 180) / Math.PI, 1.25, odd++ % 2 ? 1 : -1)
      }
    }
    line(draw([pt(from, top), pt(from, low), pt(middle - way * half, low)], 10) + draw([pt(middle + way * half, low), pt(to, low), pt(to, top + 9)], 10), hue, 2.6)
    text(middle, low + 4.2, words)
    leaves(from, top + 12, 0, 1, low - top - 26)
    leaves(from + way * 13, low, way, 0, side)
    leaves(middle + way * (half + 9), low, way, 0, side)
    leaves(to, low - 13, 0, -1, low - top - 42)
    shape(TIP, hue, to, top)
  }
  // What someone says. The tail points down at `to`.
  const bubble = (x, y, w, h, hue, to) =>
    put(`<path d="M${x + 11} ${y}h${w - 22}a11 11 0 0 1 11 11v${h - 22}a11 11 0 0 1-11 11H${to + 6}l-6 6-6-6H${x + 11}a11 11 0 0 1-11-11v-${h - 22}a11 11 0 0 1 11-11Z" fill="${t.box}" stroke="${mix(t[hue], 72, t.box)}" stroke-width="1.5"/>`)
  return { t, out, put, line, shape, rect, text, title, names, ground, rhizome, strand, disc, badge, fern, frond, wilt, stump, vine, bubble }
}

const diagrams = {
  // The three areas of the app window, at work on the job of the animation.
  'app-window': {
    height: 266,
    title: 'The Fern Desktop window: agent tree, chat and viewer',
    alt: 'The app window. On the left, the agent tree: the Orchestrator, an agent in progress, an agent waiting for an answer from it, and a queued task with two open dependencies. In the middle, the chat with the Orchestrator. On the right, the viewer with a diff.',
    draw({ t, put, line, shape, rect, text, title, names, ground, disc }) {
      ground(214, 266)
      rect(8, 8, 384, 206, 12, t.box, t.track)
      put(`<path d="M156 8.6V213.4H20a11.4 11.4 0 0 1-11.4-11.4V20a11.4 11.4 0 0 1 11.4-11.4Z" fill="${mix(t.part, 70, t.box)}"/>`)
      line('M18 40H146M292 40H391.4M292 8.6V213.4', t.line, 1.2)

      // A closed branch shows a curled fern and an open one a frond, as in the app.
      const icon = (glyph, y) => put(`<g transform="translate(139 ${y}) scale(.54)" stroke="${t.frond}" stroke-width="2.2">${GLYPHS[glyph].replace('class="leaf-shape"', `fill="${t.frond}" stroke="none"`)}</g>`)
      const row = (x, y, name, state, id) => {
        text(x, y - 1.5, name, { fill: t.title, weight: 600, end: 'start' })
        text(x, y + 13.5, state, { size: 12, end: 'start' })
        if (id) text(136.5, y - 1.5, '`' + id + '`', { size: 12, end: 'end' })
      }
      put(`<g color="${t.frond}" transform="translate(16 14) scale(.32)">${MARK}</g>`)
      title(38, 29.5, 'Agents', 'start')
      text(92, 29.5, '4', { end: 'start' })
      line('M25.5 66V175q0 7 7 7M25.5 88q0 7 7 7M25.5 132q0 7 7 7', t.track, 1.6)
      disc(25.5, 59, 'frond', 'orch', 10.5)
      row(41, 59, 'Orchestrator', 'Working')
      icon('done', 48)
      disc(39, 95, 'opus', '', 8)
      row(52.5, 95, 'Migration', 'In progress', 'w4')
      icon('work', 84)
      disc(39, 139, 'gpt', '', 8)
      row(52.5, 139, 'Search', 'Asked w4', 'w6')
      put(`<circle cx="39" cy="182" r="8" fill="${t.box}" stroke="${t.soft}" stroke-width="1.8" stroke-dasharray="3 3.28"/>`)
      row(52.5, 182, 'E2E test', 'After t4, t6', 't9')
      // The frond of an open question grows from the agent that asks.
      line('M37.6 130.4C32.6 124 32.2 117 35 111', t.gpt, 1.7)
      put(`<circle cx="37.6" cy="130.6" r="2.3" fill="${t.gpt}"/>`)
      shape(BLADE, t.gpt, 34, 124, -20, 0.75, -1)
      shape(BLADE, t.gpt, 33.2, 118.4, 4, 0.75)
      shape(TIP, t.gpt, 38.2, 104, 25, 0.62)

      text(166, 29.5, 'orchid', { fill: t.title, end: 'start' })
      rect(165, 48, 118, 26, 11, mix(t.frond, 22, t.box))
      text(224, 65.3, 'Take issue #2318', { fill: t.title })
      line('M168 92H280M168 104H262', t.track, 4)
      line('M169.5 124.5l2.6 2.8 4.6-5.6', t.frond, 1.8)
      put(`<circle cx="173" cy="140" r="3" fill="${t.frond}"/><circle cx="173" cy="155" r="2.8" stroke="${t.soft}" stroke-width="1.4"/>`)
      line('M184 125H236M184 140H252M184 155H226', t.track, 4)
      rect(166, 177, 117, 26, 13, 'none', t.edge)
      text(177, 194.2, 'How can I help?', { size: 12, end: 'start' })

      text(304, 29.5, '`cutover.ts`', { fill: t.title, end: 'start' })
      const code = [['', 46], ['', 60], ['-', 52], ['+', 64], ['+', 44], ['+', 56], ['', 34], ['', 50], ['', 40]]
      code.forEach(([sign, long], i) => {
        const y = 56 + i * 16, hue = { '-': t.ember, '+': t.frond }[sign]
        if (hue) rect(292.6, y - 8, 98.8, 16, 0, mix(hue, 15, t.box))
        if (hue) line(`M300 ${y}h6${sign === '+' ? 'm-3-3v6' : ''}`, hue, 1.7)
        line(`M314 ${y}h${long}`, hue || t.track, 4)
      })
      names([[82, 'Agents', 'agent and task tree'], [224, 'Chat', 'with the Orchestrator'], [342, 'Viewer', 'diffs and files']], 236)
    },
  },

  // How one task moves between states. It grows above the ground, and the ways back run below it.
  'task-lifecycle': {
    height: 252,
    title: 'The states of a task',
    alt: 'The states of a task. It is queued until an agent claims it, then in progress. It ends done, failed or cancelled with task_cancel. A done task is accepted once every criterion passes. A follow-up with worker_send moves a done or failed task back to in progress, and task_retry moves a failed task, or a done one that failed a criterion or was reported with report_failure, back to queued. Both also take a task that a restart interrupted.',
    draw({ t, put, line, shape, text, names, ground, rhizome, strand, fern, frond, wilt, stump, vine }) {
      ground(GROUND, 252)
      strand(138, 224, ROOT - 7, t.frond)
      strand(138, 274, ROOT, t.ember)
      strand(138, 350, ROOT + 7, t.soft)
      rhizome(24, 146, 82)
      shape(SEED, t.seed, 42, GROUND + 8, 0, 1.6)
      text(42, GROUND - 14, 't4', { fill: t.cream, weight: 700 })
      fern(122, 54, 'opus', 'w4')
      frond(224, ROOT - 17)
      // Acceptance is a mark on Done. The state stays done.
      line('M233 20q9-9 21-4', t.frond, 1.7)
      shape(TIP, t.frond, 258, 18, 112, 0.62)
      put(`<circle cx="267" cy="20" r="7" fill="${mix(t.frond, 22, t.box)}" stroke="${t.frond}" stroke-width="1.5"/>`)
      line('M263.8 20.2l2.3 2.4 4.2-4.8', t.frond, 1.7)
      text(278, 24.2, 'accepted', { end: 'start' })
      wilt(274, 'opus', 'w4', ROOT - 10)
      stump(350, ROOT - 3)
      names([[42, 'Queued'], [138, 'In progress'], [226, 'Done'], [288, 'Failed'], [352, 'Cancelled', '`task_cancel`']])
      vine(226, 138, NAMES + 8, NAMES + 32, t.frond, 'follow-up')
      vine(288, 42, NAMES + 8, NAMES + 57, t.seed, '`task_retry`')
    },
  },

  // How a question stays open until its one answer.
  'question-life': {
    height: 222,
    title: 'The states of a question',
    alt: 'The states of a question. While it is open, the asker is waiting. If another agent has not answered after two minutes, it escalates to the Orchestrator. The first answer closes it. If the asker ends first, it closes unanswered.',
    draw({ t, text, names, ground, rhizome, strand, badge, fern, stump, bubble }) {
      ground(GROUND, 222)
      strand(152, 242, ROOT - 4, t.stem)
      strand(152, 342, ROOT + 4, t.soft)
      rhizome(20, 160, 90)
      fern(34, 70, 'gpt', 'w6')
      badge(70.1, 56.4, '?')
      fern(136, 70, 'frond', 'orch')
      fern(242, 70, 'gpt', 'w6', ROOT - 14)
      stump(342, ROOT - 6)
      bubble(8, 8, 166, 26, 'cream', 57)
      text(91, 25.4, 'Backfill before cutover?', { fill: t.title })
      bubble(242, 8, 48, 26, 'frond', 266)
      text(266, 25.4, 'Yes', { fill: t.title })
      names([[54, 'Open', 'asker waiting'], [156, 'After 2 min', 'escalates to the', 'Orchestrator'], [260, 'Answered', 'closed by the', 'first answer'], [350, 'Closed', 'asker ended,', 'no answer']])
    },
  },

  // A failure and a correction feed the root, so the next plant grows differently.
  'learning-loop': {
    height: 262,
    title: 'How Fern uses failures and corrections',
    alt: 'How Fern learns. When a task fails or is retried, Fern records the cause, the model or the prompt. The Orchestrator sees it the next time it picks a model. When you make the same correction on two days, Fern suggests a note. Once saved, Fern recalls it as you type.',
    draw({ t, line, rect, text, title, names, ground, rhizome, fern, wilt, vine, bubble }) {
      ground(GROUND, 262)
      rhizome(24, 378, 96, 197, 299.5)
      title(97, 20, 'This time')
      title(297, 20, 'Next time')
      line(Array.from({ length: 18 }, (_, i) => `M197 ${14 + i * 6}v0`).join(''), t.track, 1.6)
      wilt(28, 'gemini', 'w10')
      line(`M145 ${ROOT}V88M249 ${ROOT}V88`)
      bubble(109, 36, 82, 40, 'cream', 151)
      bubble(103, 44, 82, 42, 'cream', 145)
      text(144, 61.5, '`use pnpm,`', { fill: t.title })
      text(144, 76.5, '`not npm`', { fill: t.title })
      // Saved notes stand above the message box with a check box each.
      rect(203, 42, 92, 46, 11, t.box, t.track)
      rect(211, 49, 12, 12, 3, t.frond)
      line('M214 55.2l2.2 2.3 4-4.6', t.page, 1.7)
      text(228.5, 59.4, '`use pnpm`', { fill: t.title, end: 'start' })
      rect(210, 67.5, 78, 14, 7, 'none', t.edge)
      line('M218 71.5v6', t.frond, 1.5)
      fern(320, 62, 'opus', 'w13')
      names([[52, 'A task fails', 'or is retried'], [145, 'You correct it', 'on two days'], [249, 'Recall note', 'as you type'], [344, 'Next pick', 'by Orchestrator']])
      vine(145, 249, NAMES + 24, NAMES + 45, t.cream, 'saved note')
      vine(52, 344, NAMES + 24, NAMES + 69, t.seed, 'cause: model or prompt')
    },
  },
}

const out = new URL('docs/diagrams/', root)
mkdirSync(out, { recursive: true })
for (const [name, { height, title, alt, draw }] of Object.entries(diagrams)) {
  for (const [mode, t] of Object.entries(themes)) {
    const tools = pen(t)
    draw(tools)
    writeFileSync(
      new URL(`${name}-${mode}.svg`, out),
      `<svg xmlns="http://www.w3.org/2000/svg" width="440" height="${Math.round(height * 1.1)}" viewBox="0 0 400 ${height}" role="img">
<title>${esc(title)}</title>
<desc>${esc(alt)}</desc>
<rect width="400" height="${height}" rx="14" fill="${t.page}"/>
<g fill="none" stroke-linecap="round" stroke-linejoin="round" font-family="${SANS}">
${tools.out.join('\n')}
</g>
</svg>
`
    )
  }
}

// The pages repeat each description as the alt text of the picture.
for (const page of ['README.md', ...readdirSync(new URL('docs/', root)).filter((file) => file.endsWith('.md')).map((file) => 'docs/' + file)]) {
  for (const [, name, alt] of read(page).matchAll(/diagrams\/([\w-]+)-light\.svg" alt="([^"]*)"/g)) {
    if (alt !== diagrams[name].alt) console.warn(`${page}: change the alt text of ${name} to "${diagrams[name].alt}"`)
  }
}
