import assert from "node:assert/strict"
import {readFileSync,readdirSync} from "node:fs"
import {test} from "node:test"

const ui = new URL("../ui/",import.meta.url)
const read = file => readFileSync(new URL(file,ui),"utf8")
const files = readdirSync(ui)
const {tones,desktop} = JSON.parse(read("../../cli/assets/palette.json"))
const sheets = files.filter(file => file.endsWith(".css")).map(file => [file,read(file).replace(/\/\*[^]*?\*\//g,"")])
const scripts = files.filter(file => /\.(js|html)$/.test(file)).map(read)
// Lengths, times and aliases that a rule or a script sets.
const own = [...sheets.flatMap(([,css]) => [...css.matchAll(/--([\w-]+)\s*:/g)]),
  ...scripts.flatMap(text => [...text.matchAll(/["'`]--([\w-]+)["'`]\s*[,:]/g)])].map(([,name]) => name)
const known = new Set([...Object.keys(tones),...Object.keys(desktop.colors),...own])

// Transparent, currentColor and inherit name no color of their own, so they are not listed.
const names = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
  cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen
  darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue
  darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite
  forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory
  khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen
  lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive
  olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum
  powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
  slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke
  yellow yellowgreen`.split(/\s+/)
const written = /#[\da-f]{3,8}\b|(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)/gi
// Not a part of a longer name, such as --red, and not a function, such as tan().
const named = new RegExp(`(?<![\\w-])(?:${names.join("|")})(?![\\w(-])`,"gi")
const quoted = /"[^"]*"|'[^']*'|url\([^)]*\)/g

test("Every stylesheet takes its colors from the palette",() => {
  const wrong = []
  for (const [file,css] of sheets) {
    for (const [,name] of css.matchAll(/var\(--([\w-]+)/g)) if (!known.has(name)) wrong.push(`${file}: --${name} is not in the palette`)
    // Only the value of a declaration. A selector ends with a brace instead.
    const plain = css.replace(quoted,text => text.replace(/[;{}]/g," "))
    for (const [,value] of plain.matchAll(/(?<=[{};]\s*)[\w-]+\s*:([^;{}]*)(?=[;}])/g)) {
      for (const [raw] of [...value.matchAll(written),...value.replace(quoted,"").matchAll(named)]) wrong.push(`${file}: ${raw} is written out`)
    }
  }
  assert.deepEqual(wrong,[])
})
