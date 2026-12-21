import { colors, props, themes } from "./palette.js"

const { ink, navy, steel, white, shine, gold, brown, red, orange, leaf, stem, light, cyan } = props
const roles = Object.keys(themes)
const paths = new Map()

// A 330 by 190 drawing, with the origin between the eyes.
function brushes(c) {
  function paint(fill, edge, width, path) {
    if (fill) {
      c.fillStyle = fill
      path ? c.fill(path) : c.fill()
    }
    if (edge) {
      c.strokeStyle = edge
      c.lineWidth = width
      path ? c.stroke(path) : c.stroke()
    }
  }

  function shape(d, fill, edge = ink, width = 2.5) {
    if (!paths.has(d)) paths.set(d, new Path2D(d))
    paint(fill, edge, width, paths.get(d))
  }

  function oval(x, y, rx, ry, fill, edge, width = 2.5) {
    c.beginPath()
    c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2)
    paint(fill, edge, width)
  }

  function box(x, y, w, h, r, fill, edge = ink, width = 2.5) {
    c.beginPath()
    c.roundRect(x, y, w, h, r)
    paint(fill, edge, width)
  }

  function line(x, y, u, v, color, width) {
    c.beginPath()
    c.moveTo(x, y)
    c.lineTo(u, v)
    paint(null, color, width)
  }

  function at(x, y, angle, draw, sx = 1, sy = sx) {
    c.save()
    c.translate(x, y)
    if (angle) c.rotate(angle)
    c.scale(sx, sy)
    draw()
    c.restore()
  }

  function shade(y, end, ...stops) {
    const g = c.createLinearGradient(0, y, 0, end)
    stops.forEach((color, i) => g.addColorStop(i / (stops.length - 1), color))
    return g
  }

  function star(x, y, size, color = white) {
    at(x, y, 0, () => shape("M0 -8Q1 -1 6 0Q1 1 0 8Q-1 1 -6 0Q-1 -1 0 -8", color, null), size)
  }

  return { shape, oval, box, line, at, shade, star }
}

function island(p, index, glow) {
  const { shape, at, line, oval, shade, star, theme } = p
  const [, tint, , soil, grass, tip] = theme
  at(0, 65, 0, () => {
    shape("M-144 0C-133 32 124 41 144 0Z", shade(0, 28, grass, soil, ink))
    shape("M-146 0C-145 -21 141 -24 146 -2Q146 7 123 7Q109 18 89 12Q75 25 56 15Q28 22 2 17Q-14 24 -35 16Q-65 24 -83 13Q-111 18 -120 9Q-143 10 -146 0Z",
      shade(-15, 20, tip, grass, soil))
    shape("M-142 -1Q-130 6 -109 4M-102 7L-95 7M65 10Q79 12 90 6M94 7L101 7", null, tip, 2)
    oval(0, 0, 68, 8, soil)
    for (const side of [-1, 1]) {
      at(105 * side, 0, 0, () => {
        for (const [x, y, angle, size] of [[6, -3, .38, 1.25], [17, -2, 1, .96], [-3, 0, -.83, .9], [4, 2, .95, .76]]) {
          at(x, y, angle, () => {
            shape("M0 0Q-18 -13 1 -33Q17 -11 0 0Z", shade(-33, 0, tip, grass, soil), ink, 1.8)
            line(0, -4, 1, -23, tip, 1.6)
          }, size)
        }
        const kind = (index + (side < 0 ? 0 : 2)) % 4
        at(-9, 0, -.15, () => {
          if (kind === 0) {
            shape("M-6 0Q-2 -14 -5 -23H6Q4 -14 8 0Z", props.gills)
            shape("M-17 -18C-23 -23 -9 -39 0 -39S23 -22 17 -18Q0 -13 -17 -18Z", shade(-38, -17, tint, grass))
            oval(-7, -29, 4, 3.5, shine)
            oval(5, -24, 3, 3, white)
          } else if (kind === 1) {
            shape("M-12 0L-23 -22L-14 -30L-5 -23L-2 -42L8 -50L17 -35L7 0Z", grass)
            shape("M1 -40L8 -47L11 -34L1 -7ZM-20 -22L-14 -27L-10 -6Z", tint, null)
          } else {
            shape("M0 0Q6 -22 -4 -35M1 -11Q-15 -11 -16 -22", null, grass, 4)
            for (const [x, y, size] of [[-4, -35, 1], [-16, -22, .62]]) {
              at(x, y, 0, () => {
                if (kind === 2) flower(p, tint)
                else {
                  oval(0, -1, 6, 10, tip, ink, 2)
                  oval(-1, -5, 2, 3, white)
                }
              }, size)
            }
          }
        })
        for (const [x, y, r] of [[-31, 0, 4], [-24, 3, 2], [8, -3, 4], [15, -1, 2], [23, -4, 3]]) {
          oval(x, y, r, r * .7, tip)
        }
      }, side, 1)
      const rise = side * (index % 3 * 9 - 5)
      star(side * 117, -81 + rise - glow * 7, 1 + glow * .4, tint)
      star(side * 79, -119 - rise - glow * 4, .72 + glow * .32)
      oval(side * 138, -62 + rise - glow * 9, 2.8, 2.8, colors.cream)
      oval(side * 105, -111 - rise - glow * 6, 1.9, 1.9, tip)
    }
  })
}

function flower({ at, oval }, tint) {
  for (let i = 0; i < 5; i++) at(0, 0, Math.PI * 2 * i / 5, () => oval(0, -6, 4.5, 6, tint))
  oval(0, 0, 4.5, 4.5, gold, brown, 1.5)
}

// Two short gestures, staggered across the crew. Tick zero is always at rest.
function ease(t) {
  t = Math.max(0, Math.min(1, t))
  return t * t * (3 - 2 * t)
}

function motion(tick, index) {
  const t = tick % 48
  const beat = t < 23 ? t - 2 - index * 7 % 10 : t - 24 - index * 5 % 11
  const pulse = (start, peak, end) => ease((beat - start) / (peak - start)) * ease((end - beat) / (end - peak))
  const work = ease(beat / 3) * ease((10 - beat) / 3)
  const tap = t < 23 ? pulse(2, 3.5, 5) + pulse(5, 6.5, 8) : pulse(3, 5, 7)
  const nod = 2 * pulse(0, 1, 2) - 3 * work + 2 * tap + pulse(9, 10, 11)
  const tilt = .12 * pulse(1, 4, 8) - .07 * pulse(7, 10, 11.5)
  return { work, tap, nod, tilt, blink: pulse(9.7, 10.3, 11), turn: ease((beat - 1) / 8) }
}

function crown({ at, shape, line, shade, tilt }, index) {
  at(-3, -37, tilt, () => {
    line(0, 2, 1, -19, ink, 8)
    line(0, 2, 1, -19, leaf, 4)
    for (const s of [-1, 1]) {
      const big = (index % 2 ? -1 : 1) === s
      at(0, -18, s * tilt, () => {
        shape("M0 1C0 -17 16 -25 35 -24C34 -5 22 6 0 1Z", shade(-24, 3, light, leaf, stem))
        shape("M2 0Q13 -11 25 -16", null, stem, 2)
        shape("M11 -13Q16 -19 26 -20", null, colors.sprout, 2.5)
      }, s * (big ? 1 : .75), big ? 1 : .72)
    }
  })
}

function face(p, name) {
  const { at, shape, oval, shade, line, work, blink, theme } = p
  const [body, tint, shadow] = theme
  const look = ["Debugger", "Tester", "Designer", "Profiler"].includes(name) ? 1 : 0
  shape("M-52 2C-52 -22 -35 -40 -3 -40C27 -41 50 -28 52 1C55 25 34 36 1 36C-32 36 -54 27 -52 2Z",
    shade(-38, 36, tint, body, body, shadow), ink, 3)
  shape("M-44 -11Q-40 -21 -28 -26", null, tint, 5)
  oval(-45, -4, 2, 2.5, tint)
  for (const s of [-1, 1]) {
    at(32 * s, 11, -.15 * s, () => {
      oval(0, 0, 8, 4.5, props.eraser)
      for (const x of [-2, 2]) line(x - 1, 1, x, -1, red, 1.3)
    })
    at(19 * s + 2 * work * look, work * (look ? -1 : 1), 0, () => {
      if (blink > .85) return shape("M-6 1Q0 -3 6 1", null, ink, 3)
      at(0, 0, 0, () => {
        oval(0, 0, 7.5, 10, ink)
        oval(.5, 5, 4.4, 2.8, shadow)
        oval(-2, -4, 3.2, 3.2, shine)
        oval(2, 2.2, 1.5, 1.5, shine)
      }, 1, 1 - blink)
    })
  }
  if (name === "Profiler" || name === "Operator") oval(0, 10, 3, 3 + work * 2, ink)
  else shape("M-5 8Q0 15 5 8", null, ink, 2.7)
}

function headgear(p, name) {
  const { shape, oval, line, box, at, shade, theme, tap, tilt } = p
  const [, tint] = theme
  switch (name) {
    case "Researcher":
    case "Librarian":
    case "Analyst":
    case "Tester": {
      const frame = name === "Librarian" ? props.beret : navy
      const goggles = name === "Tester"
      shape("M-6 0Q0 -5 6 0M-35 -3L-49 -6M35 -3L49 -6", null, frame, goggles ? 9 : 3)
      for (const s of [-1, 1]) {
        at(s * 19, -1, 0, () => {
          if (goggles || name === "Analyst") box(-17, -14, 34, 28, 9, null, frame, goggles ? 5 : 3)
          else oval(0, 0, 15, 15, null, frame, 3.2)
          shape("M-11 -3Q-10 -8 -6 -10", null, shine, 2.2)
          if (goggles) box(-14, -11, 28, 22, 6, null, cyan, 2)
        })
      }
      if (name === "Librarian") at(-35, -30, -.5, () => {
        shape("M0 0Q-22 -23 -17 3Q-14 17 0 0Q23 17 18 -6Q17 -18 0 0Z", red)
        oval(0, 0, 5, 6, gold, brown, 2)
      })
      break
    }
    case "Coder":
    case "Operator":
      shape("M-51 -2C-52 -63 48 -63 51 -2", null, ink, 10)
      shape("M-51 -2C-52 -63 48 -63 51 -2", null, props.band, 4)
      for (const s of [-1, 1]) {
        if (name === "Operator" && s === 1) continue
        at(s * 50, 0, -.14 * s, () => {
          box(-11, -18, 22, 36, 10, navy)
          box(-9, -14, 18, 28, 8, steel, props.band, 2)
          line(0, -6, 0, 6, tint, 5)
        })
      }
      if (name === "Operator") {
        shape("M-52 7Q-48 24 -19 20", null, navy, 4)
        box(-24, 15, 15, 10, 5, steel)
      }
      break
    case "Reviewer":
      shape("M-47 -14L-42 -29Q-9 -44 42 -29L48 -15Q0 -26 -47 -14Z", props.visor)
      shape("M-29 -22Q6 -30 59 -21Q60 -7 22 -14Q-6 -19 -29 -22Z", props.brim)
      shape("M-23 -22Q18 -27 55 -20", null, props.rim, 3)
      break
    case "Debugger":
    case "Explorer":
    case "Architect": {
      const hard = name === "Architect", wide = name === "Explorer"
      const base = hard ? orange : wide ? props.hat : props.cap
      shape("M-44 -20Q-40 -52 -9 -49Q34 -53 44 -20Z", shade(-49, -19, gold, base, base))
      if (hard) {
        box(-7, -52, 14, 31, 5, gold, brown, 2)
        shape("M-26 -26L-21 -39M26 -26L21 -39", null, gold, 5)
      } else if (wide) {
        shape("M-38 -32Q0 -36 39 -32L43 -21H-42Z", brown)
        box(13, -33, 14, 10, 2, null, gold, 3)
      } else {
        shape("M-38 -32L35 -32M-21 -42L-25 -23M0 -46V-24M19 -42L24 -23", null, brown, 3)
        shape("M-34 -28Q-63 -13 -51 3Q-33 3 -34 -28Z", brown)
      }
      at(0, -20, 0, () => {
        shape("M-50 5C-63 -10 53 -13 54 2Q53 9 32 6Q-2 0 -41 6Z", wide ? gold : base)
        shape("M-39 -1Q-19 -6 13 -5", null, wide ? white : gold, 2.5)
      }, wide ? 1.26 : 1, 1)
      break
    }
    case "Designer":
      at(-10, -32, -.19 + tilt * .4, () => {
        line(-7, -9, -11, -19, ink, 7)
        shape("M-39 5C-63 -11 -15 -23 14 -14Q53 -2 36 7Q-3 2 -39 5Z", shade(-16, 7, red, props.beret))
        shape("M-34 -6Q-29 -10 -20 -10", null, props.eraser, 3)
        line(-35, 6, 33, 6, props.binding, 5)
      })
      break
    case "Profiler":
      at(-43, -23, tilt, () => shape("M0 0Q-12 -20 -27 -10L-6 3L-22 11Q-8 17 0 0Z", red))
      shape("M-48 -13L-43 -27Q0 -36 43 -27L48 -13Q0 -21 -48 -13Z", white)
      shape("M-43 -20Q0 -28 43 -20", null, red, 5)
      break
    case "Planner":
      at(35, -27, .25 + tilt, () => flower(p, shine), 1.5)
      break
    case "Writer":
      shape("M-44 -15Q-54 -40 -41 -52L-35 -43L-36 -54Q-13 -48 -24 -28Z", shade(-54, -24, white, cyan))
      line(-42, -17, -34, -40, props.blueprint, 2)
      break
    case "Animator":
      at(0, 0, tap * .035, () => {
        shape("M-28 28Q-50 17 -70 32L-58 34L-65 45Q-49 38 -28 38Z", props.beret)
        shape("M-35 30Q0 39 35 30L31 39Q6 49 -33 39Z", red)
        oval(-32, 34, 8, 7, red, ink)
      })
      break
    default:
      at(-35, -28, 0, () => flower(p, tint))
  }
}

function sprout(p, name, index) {
  const { at, oval, shape, shade, line, theme, nod, tilt, work } = p
  const [body, , shadow] = theme
  for (const s of [-1, 1]) {
    at(s * 21, 59, s * (.16 + work * .14), () => {
      oval(0, 0, 14, 8.5, shadow, ink)
      oval(2 * s, -2, 9, 4, body)
    })
  }
  at(0, nod, 0, () => {
    const coat = [navy, shadow, props.visor, brown, white][index % 5]
    shape("M-28 17Q-45 43 -30 52Q0 64 30 52Q45 43 28 17Z", shade(20, 58, shadow, coat, coat))
    line(0, 34, 0, 53, ink, 2)
    oval(5, 47, 2, 2, gold)
    for (const s of [-1, 1]) {
      at(0, 0, 0, () => shape("M0 35Q9 50 27 33L26 31Q16 35 0 35Z", white, ink, 2), s, 1)
    }
    at(0, 0, tilt * .45, () => {
      crown(p, index)
      face(p, name)
      headgear(p, name)
    })
    tools(p, name)
  })
}

function tools(p, name) {
  const { at, oval, line, shape, box, shade, star, theme, work, tap, tilt } = p
  const [body, tint, shadow] = theme

  function hand(x, y) {
    oval(x, y, 10, 9, body, ink)
    oval(x - 2, y - 4, 4, 2.4, tint)
  }

  function arm(x, y, u, v) {
    line(x, y, u, v, ink, 17)
    line(x, y, u, v, shadow, 12)
  }

  function hold(x, y, angle = 0, draw) {
    arm(Math.sign(x) * 31, 35, x, y)
    if (draw) at(x, y, angle, draw)
    hand(x, y)
  }

  function pencil() {
    box(-6, -39, 12, 51, 3, props.pencil)
    box(-6, -44, 12, 11, 3, props.eraser)
    line(-5, -32, 5, -32, props.band, 5)
    line(-2, -27, -2, 8, gold, 3)
    shape("M-6 12L0 25L6 12Z", props.page)
    line(0, 22, 0, 25, ink, 4)
  }

  switch (name) {
    case "Researcher":
      at(-25, 41 - work * 3, .1, () => {
        shape("M-33 -15Q-18 -19 0 -11Q17 -18 33 -15V16Q14 12 0 19Q-15 13 -33 16Z", props.binding)
        shape("M-29 -19Q-13 -20 0 -13Q12 -20 29 -19V10Q16 9 0 15Q-16 8 -29 10Z", white, brown, 2)
        line(0, -12, 0, 14, props.print, 2)
        for (const s of [-1, 1]) {
          for (const y of [-10, -3, 4]) line(6 * s, y + 3, 22 * s, y, props.print, 2.5)
        }
        hand(-29, 2)
      })
      hold(48 - 10 * work, 37 - 11 * work + tap, .45 - work * 1.07, () => {
        box(-5, -23, 10, 14, 3, gold)
        box(-6, -13, 12, 26, 5, props.handle)
        oval(0, -32, 21, 21, gold, ink, 3)
        oval(0, -32, 16, 16, shade(-47, -18, props.lens, props.glass), navy)
        at(0, -32, .6 * work, () => {
          const focus = ease((work - .58) / .39)
          oval(-11 * (1 - focus), 0, 10 * focus, 12 * focus, ink)
          oval(3, 5, 4 * focus, 3 * focus, shadow)
          oval(-4, -5, 4, 4, shine)
          oval(4, 1, 2, 2, shine)
        })
      })
      break
    case "Coder":
      for (const s of [-1, 1]) hold(43 * s, 41 - 9 * (s < 0 ? tap : work - tap))
      at(0, 43, 0, () => {
        box(-42, -20, 84, 42, 6, shade(-20, 22, props.band, steel))
        box(-37, -15, 74, 31, 3, navy, null)
        shape("M-26 -7L-17 0L-26 7", null, props.cursor, 4)
        line(-9, 7, 1 + 13 * work, 7, props.cursor, 3)
        line(10 + 13 * work, -6 + tap * 5, 10 + 13 * work, 6, props.cursor, 5)
        box(-49, 18, 98, 8, 4, props.caseEdge)
      })
      break
    case "Reviewer":
      at(-33, 37, .1 - tilt, () => {
        box(-26, -27, 52, 56, 5, props.board)
        box(-21, -22, 42, 46, 2, white, null)
        box(-10, -31, 20, 13, 3, props.clip)
        for (const y of [-8, 4, 16]) {
          at(-12, y, 0, () => shape("M-4 0L-1 3L5 -4", null, stem, 3))
          line(-1, y, y === 16 ? 4 + 10 * work : 14, y, steel, 2.8)
        }
        hand(-24, 6)
      })
      hold(34 - 29 * work + 3 * tap, 31 + 6 * work + 3 * tap, .64 + work * .28, pencil)
      break
    case "Debugger":
      hold(-43, 36 - 9 * work)
      hold(49, 39 - 10 * work, .6 - .55 * work + .12 * tap, () => {
        box(-4, -25, 8, 41, 4, gold)
        oval(0, -42, 20, 24, props.glass, navy, 4)
        for (const x of [-10, 0, 10]) {
          line(x, -59, x, -25, props.band, 2)
          line(-15, x - 42, 15, x - 42, props.band, 2)
        }
      })
      at(80 - 19 * work + 6 * tap, -34 - 21 * work + 5 * tap, .6 - work, () => {
        shape("M-5 -6L-9 -14M5 -6L9 -14M-12 3H12", null, props.band, 2)
        oval(0, -6, 7, 6, ink)
        oval(0, 3, 10, 10, red, ink)
        line(0, -6, 0, 11, ink, 2)
        for (const s of [-1, 1]) oval(5 * s, 3, 2, 2, ink)
      })
      break
    case "Tester":
      hold(-48, 34 - work * 6, -.4 + .52 * work - .18 * tap, () => {
        box(-8, -34, 16, 48, 8, props.glass)
        box(-5, -21, 10, 32, 5, orange, null)
        box(-11, -37, 22, 7, 3, white)
      })
      hold(36, 30 - work * 6 - 3 * tap)
      at(54, 38 - work * 6 - 3 * tap, .11 - .21 * tap, () => {
        shape("M-9 -30H9V-12L23 13Q27 23 15 23H-15Q-27 23 -23 13L-9 -12Z", props.glass)
        shape("M-12 0Q-6 -4 0 0T12 0L20 15Q22 20 14 20H-14Q-22 20 -20 15Z", themes.Profiler[0], null)
        box(-12, -35, 24, 7, 3, cyan)
        oval(-8, 8, 3, 3, shine)
        oval(4, 12, 2, 2, shine)
        for (let i = 0; i < 3; i++) {
          oval(i % 2 ? -4 : 5, -44 - i * 10 - (i + 1) * work * 5, 4 - i, 4 - i, cyan, shine, 1.5)
        }
      })
      break
    case "Profiler":
      hold(-42 - 6 * work, 39 - 12 * work + 7 * tap)
      at(41, 34 - 7 * work, .12 - tilt, () => {
        box(-7, -37 + 4 * tap, 14, 11, 3, red)
        oval(0, 0, 28, 28, steel, ink)
        oval(0, 0, 23, 23, white, navy, 2)
        for (let i = 0; i < 12; i++) at(0, 0, i * Math.PI / 6, () => line(0, -20, 0, -17, steel, 2))
        line(0, 0, -9, -5, navy, 4)
        at(0, 0, .6 + Math.PI * 2 * p.turn, () => line(0, 2, 0, -17, red, 3))
        oval(0, 0, 3, 3, red)
        hand(24, 9)
      })
      break
    case "Designer":
      at(-35, 38 - tap * 4, -.23 + tilt, () => {
        shape("M-35 -1C-34 -36 36 -32 33 -8C31 5 12 -5 16 11C19 30 -37 25 -35 -1Z", gold)
        for (const [x, y, color] of [[-22, -7, red], [-7, -15, white], [9, -13, props.book], [-8, 5, stem]]) {
          oval(x, y, 6, 5, color, brown, 1.5)
          oval(x - 2, y - 1, 2, 1, shine)
        }
        hand(-25, 8)
      })
      hold(42 + 9 * work, 38 - 20 * work + 5 * tap, .35 + .39 * tap - .23 * work, () => {
        box(-4, -29, 8, 46, 4, props.handle)
        shape("M-6 -36Q-16 -47 4 -65Q2 -55 8 -49Q12 -43 6 -36Z", red)
        shape("M-6 -45Q-2 -50 2 -45L7 -48L6 -36H-6Z", white, null)
        box(-7, -37, 14, 13, 2, props.band)
        oval(12, -58 - tap * 6, 3, 4, red)
      })
      break
    case "Writer":
      at(-17, 41 - work * 2, .04, () => {
        box(-37, -17, 74, 35, 2, white)
        for (const y of [-18, 19]) box(-42, y - 4, 84, 8, 4, props.page, brown, 2)
        shape("M-25 -7Q-21 -11 -16 -7T-6 -7T4 -7T14 -7T24 -7", null, brown, 2.5)
        line(-25, 6, 10 + 16 * work, 6, brown, 2.5)
        hand(-37, 0)
      })
      hold(16 + 17 * work, 31 - 3 * tap, .88 - tilt, () => {
        shape("M0 25L-5 9V-30H5V9Z", navy)
        shape("M0 -10Q-22 -27 -9 -52L-4 -46L-5 -57Q0 -69 9 -74Q16 -49 9 -39L4 -36L10 -36Q9 -21 0 -10Z", shade(-70, -12, shine, cyan))
        line(0, -10, 5, -56, props.book, 2)
        shape("M-5 7H5L0 26Z", gold, ink, 1.6)
      })
      break
    case "Animator": {
      const hinge = -.08 - .29 * work + .37 * tap
      function stripe(s) {
        box(-5, -5, 82, 11, 2, navy)
        for (let i = 7; i < 76; i += 16) {
          line(i - 3 * s, -3, i + 3 * s, 4, white, 5)
        }
      }
      at(24, 47, -.02, () => {
        arm(9, -10, -35 + 69 * Math.cos(hinge), -22 + 69 * Math.sin(hinge))
        box(-40, -13, 82, 34, 4, steel)
        line(-24, 3, 23, 3, white, 2)
        line(-24, 12, -3, 12, white, 2)
        at(-35, -11, 0, () => stripe(-1))
        at(-35, -22, hinge, () => {
          stripe(1)
          oval(0, 0, 3, 3, gold)
          hand(69, -2)
        })
        hand(-36, 5)
        if (tap) star(56, -25, 1.6 * tap)
      })
      break
    }
    case "Planner":
      at(-14, 40, -.07, () => {
        box(-37, -21, 74, 47, 6, white)
        box(-37, -22, 74, 13, 4, red)
        for (let x = -24; x <= 24; x += 16) {
          line(x, -26, x, -17, navy, 5)
          for (const y of [0, 15]) box(x - 4, y - 4, 8, 8, 2, steel, null)
        }
        oval(8 + 16 * work, 15 - 15 * work, 7 + tap, 7 + tap, null, red, 3)
        hand(-36, 8)
      })
      hold(23 + 9 * work, 37 - 14 * work + 3 * tap, .87 + tilt, pencil)
      break
    case "Explorer":
      for (const s of [-1, 1]) arm(s * 29, 36, s * 42, 47 - 39 * work)
      at(0, 39 - 39 * work, tilt * .6, () => {
        box(-26, -7, 52, 15, 5, steel)
        for (const s of [-1, 1]) {
          const x = s * 21
          box(x - 14, -20, 28, 23, 7, navy)
          oval(x, 3, 19, 19, steel, ink, 3)
          oval(x, 3, 14, 14, shade(-11, 17, props.blueprint, cyan), navy)
          oval(x + tap * 3, 4, 6 * work, 8 * work, ink)
          oval(x - 5, -3, 4, 4, shine)
          oval(x + 3, 5, 2, 2, shine)
          hand(42 * s, 8)
        }
      })
      break
    case "Architect":
      at(0, 43 - 4 * work, -.06 + tilt, () => {
        const width = 38 + 16 * work
        box(-width, -19, width * 2, 40, 1, props.blueprint)
        shape("M-24 12V-10H-4V-14H23V12ZM-4 -10V2H-12M-4 9V12M5 -2H23M14 6V12", null, props.glass, 2)
        for (const s of [-1, 1]) {
          const x = s * width
          box(x - 6, -23, 12, 47, 4, props.book)
          oval(x, -21, 5, 3, cyan, navy, 1.5)
          line(x - 2, -14, x - 2, 15, cyan, 2)
          hand(x + s * 4, 3)
        }
      })
      break
    case "Analyst":
      at(-22, 41, 0, () => {
        box(-36, -23, 72, 48, 4, white, navy, 3)
        for (const [i, color] of [props.book, orange, stem].entries()) {
          const h = 9 + 8 * i + work * (5 + 2 * i)
          box(-24 + i * 17, 15 - h, 12, h, 2, color, null)
        }
        line(-28, 15, 26, 15, navy, 2)
        hand(-35, 7)
      })
      hold(25 + 6 * work, 50 - 12 * work, tilt * .4, () => {
        line(9, 5, -42, -13, ink, 6)
        line(9, 5, -42, -13, gold, 3)
        oval(-42, -13, 5, 5, red, ink, 1.7)
      })
      break
    case "Operator":
      hold(-44 - 6 * work, 38 - 25 * work)
      at(47 + 5 * work, 34 - 10 * work, .14 + tilt, () => {
        box(7, -54, 6, 38, 3, props.band)
        oval(10, -53, 5, 5, red, navy)
        for (let i = 0; i < 2; i++) {
          at(10, -53, 0, () => shape("M7 -7Q14 0 7 7", null, cyan, 2.5), 1 + i * .72 + tap * .45)
        }
        box(-19, -23, 38, 51, 6, navy)
        box(-14, -17, 28, 16, 3, stem)
        for (let j = 0; j < 5; j++) {
          line(j * 5 - 10, -6, j * 5 - 10, -8 - (j % 2 ? tap : work - tap) * 6, light, 2.5)
        }
        for (const y of [6, 12, 18]) line(-10, y, 10, y, steel, 3)
        hand(17, 10)
      })
      break
    case "Librarian":
      at(23, 56, -.04 + tilt, () => {
        for (const [i, cover] of [props.binding, stem, props.book].entries()) {
          at(i === 1 ? -7 : i === 2 ? 8 - 13 * work + 4 * tap : 0, -15 * i, 0, () => {
            box(-34, -7, 68, 15, 5, cover)
            box(-20, -4, 52, 9, 1, white, null)
            line(-27, -4, -27, 4, gold, 3)
            line(-18, 0, 30, 0, props.page, 1.5)
            if (i === 2) {
              shape("M10 -4H19V12L14 9L10 12Z", red, brown, 1.5)
              hand(34, 1)
            }
          })
        }
        hand(-40, -11 - 5 * work)
      })
      break
    default:
      hold(-39, 40)
      hold(42 + 8 * tap, 33 - 26 * work)
  }
}

// A speech, progress or usage update can lay out the same pose several times.
const poses = new WeakMap()
export function portrait(canvas, name, tick = 0, paint = name) {
  const size = Math.min(canvas.clientWidth/330, canvas.clientHeight/190)
  const scale = Math.min(2,Math.max(1,Math.ceil(size * devicePixelRatio)))
  const prior = poses.get(canvas)
  if (prior && prior.name===name && prior.paint===paint && prior.tick===tick && prior.scale===scale) return
  if (canvas.width !== 330*scale) canvas.width = 330*scale
  if (canvas.height !== 190*scale) canvas.height = 190*scale
  const c = canvas.getContext("2d")
  c.save()
  c.setTransform(scale, 0, 0, scale, 165*scale, 94*scale)
  c.clearRect(-165, -94, 330, 190)
  c.lineCap = c.lineJoin = "round"
  const index = roles.indexOf(name)
  const theme = index < 0
    ? [colors.frond, colors.sprout, stem, colors.grove, colors.green, colors.bud]
    : themes[paint] || themes[name]
  const id = index < 0 ? roles.length : index
  const p = { ...brushes(c), theme, ...motion(tick, id) }
  island(p, id, p.work)
  sprout(p, name, id)
  c.restore()
  poses.set(canvas,{name,paint,tick,scale})
}
