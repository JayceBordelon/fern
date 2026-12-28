// What a token looks like in each language. The scanner in highlight.js runs these rules.
export const comment = "tok-comment", keyword = "tok-keyword", name = "tok-name", type = "tok-type"
export const key = "tok-key", string = "tok-string", number = "tok-number"
export const error = "tok-error", warn = "tok-warn", good = "tok-good"

// A rule is a class, a pattern and sometimes what follows. The class can be a function of the match.
// - A sticky pattern closes a token that may run over several lines.
// - A function builds the end of a body that starts on the next line.
// - push enters another grammar, swap replaces the current one and pop returns.
// Patterns never capture and never match an empty string.
export type Kind = string | undefined
type Naming = (token: string, line: string, from: number) => Kind
export type Enter = (token: string) => Grammar
type Next = { push?: Enter, swap?: Enter, pop?: true }
export type Rule = [kind: Kind | Naming, pattern: RegExp, then?: RegExp | ((token: string) => RegExp) | Next]
export interface Grammar {
  rules: Rule[]
  pattern: RegExp
  // The kind of everything between the tokens, and whether the grammar ends with its line.
  fill?: Kind
  line?: boolean
}
type Lazy = () => Grammar

export function grammar(...rules: Rule[]): Grammar {
  const sources = rules.map(([, { source }]) => "(" + source + ")")
  // No token starts inside a word. WebKit tries every rule at every character without this check.
  return { rules, pattern: new RegExp("(?:(?<![\\w$])|(?=[^\\w\\s]))(?:" + sources.join("|") + ")", "g") }
}
const lazy = (make: Lazy): Lazy => {
  let made: Grammar | undefined
  return () => made ??= make()
}
const push = (to: Enter): Next => ({ push: to }), swap = (to: Enter): Next => ({ swap: to }), pop: Next = { pop: true }

const set = (text: string) => new Set(text.split(" "))
const none = new Set<string>()
const declared = /\b(?:def|fn|fun|func|function)\s+$/
const literals = set("true false null nil None True False undefined nullptr NaN Infinity NULL TRUE FALSE Nothing nothing missing YES NO")
const called = /(?:(?:::)?<[\w\s,.:<>[\]]{1,60}>)?\(|![([{]/y, labelled = /\??:(?![:=])/y
const label = /(?:^|[{(,|;]|\b(?:const|let|mut|override|private|protected|pub|public|readonly|static|val|var))\s*$/
// Capitals are types and calls are names. A word after a dot is a member, even when it matches a keyword.
interface WordOptions { fold?: boolean, calls?: boolean, typed?: RegExp }
const word = (keywords: Set<string>, types = none, { fold, calls, typed }: WordOptions = {}): Naming => (token, line, start) => {
  const before = line[start - 1], end = start + token.length, plain = fold ? token.toLowerCase() : token
  const near = () => line.slice(Math.max(0, start - 16), start)
  if (before !== ".") {
    if (keywords.has(plain)) return literals.has(token) || literals.has(plain) ? number : keyword
    if (types.has(plain) && (!typed || typed.test(near()))) return type
  }
  called.lastIndex = labelled.lastIndex = end
  if (called.test(line)) return /^[A-Z]/.test(token) && before !== "." && !calls && !declared.test(near()) ? type : name
  if (/^[A-Z][A-Z\d]*_[A-Z\d_]*$/.test(token)) return number
  if (/^[A-Z]/.test(token) && !fold) return type
  return before !== "." && labelled.test(line) && label.test(near()) ? key : undefined
}

const identifier = /[A-Za-z_$][\w$]*/
const digits: Rule = [number, /(?<![\w$])\d\w*(?:\.\d\w*)?/]
const double: Rule = [string, /"[^"\\]*(?:\\.[^"\\]*)*"?/], single: Rule = [string, /'[^'\\]*(?:\\.[^'\\]*)*'?/]
const char: Rule = [string, /'(?:[^'\\]|\\(?:u\{\w*\}|[xu]\w+|.))'/]
const spanning: Rule = [string, /"/, /[^"\\]*(?:\\.[^"\\]*)*"/y]
const triple: Rule = [string, /"""/, /[^]*?"""/y], tripleSingle: Rule = [string, /'''/, /[^]*?'''/y]
// Three backticks in a row are a stray fence, not a template.
const raw: Rule = [string, /(?<!`)`(?!``)/, /[^`]*`/y]
const slashes: Rule = [comment, /\/\/.*/], block: Rule = [comment, /\/\*/, /[^]*?\*\//y]
const hash: Rule = [comment, /(?<!\S)#.*/], dashes: Rule = [comment, /--.*/], semicolon: Rule = [comment, /;.*/], percent: Rule = [comment, /(?<!\\)%.*/]
const markupNote: Rule = [comment, /<!--/, /[^]*?-->/y]
const annotation: Rule = [name, /@[A-Za-z_][\w.]*/]
const directive: Rule = [keyword, /^\s*#\s*[a-z]+/], header: Rule = [string, /(?<=^\s*#\s*(?:include|import)\s*)<[^>]*>/]
const words = (keywords: string, types = "", options?: WordOptions): Rule => [word(set(keywords), types ? set(types) : none, options), identifier]

// Code inside a string, up to the bracket that closes it. Inner brackets of the same kind nest.
function inside(rules: () => Rule[], open = "{", close = "}", last = close) {
  const start = new RegExp("\\" + open), end = new RegExp("\\" + close)
  const nested: Lazy = lazy(() => grammar([undefined, start, push(nested)], [undefined, end, pop], ...rules()))
  return lazy(() => grammar([undefined, start, push(nested)], [key, new RegExp(last.replace(/\W/g, "\\$&")), pop], ...rules()))
}
// The body of a string that can hold code. A string that cannot wrap ends with its line.
const body = (close: RegExp, holes: () => Rule[], { line = true } = {}) => lazy(() => ({
  ...grammar(...holes(), [string, /\\./], [string, close, pop]), fill: string, line,
}))

const jsWords = "async await break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null return static super switch this throw true try typeof undefined var void while yield NaN Infinity"
const tsTypes = "any bigint boolean never number object string symbol unknown void"
const typed = /(?:[:|<&,=]|=>|\b(?:as|extends|is|satisfies))\s*$/
function script(types: string, markup = false) {
  const code = inside(() => rules), template = body(/`/, () => [[key, /\$\{/, push(code)]], { line: false })
  // Tags open only where a value can start, so a comparison or a generic stays code.
  const attributes: Lazy = lazy(() => grammar([undefined, /\/>/, pop], [undefined, />/, swap(children)],
    [key, /\{/, push(code)], double, single, [key, /[A-Za-z_][\w:.-]*/]))
  const closing: Rule = [keyword, /<\/[\w.:-]*/]
  const children: Lazy = lazy(() => grammar([keyword, /<\/[\w.:-]*>?/, pop], [keyword, /<[A-Za-z][\w.:-]*/, push(attributes)],
    [undefined, /<>/, push(children)], [key, /\{/, push(code)], [number, /&#?\w+;/]))
  const rules: Rule[] = [[string, /(?<!`)`(?!``)/, push(template)], slashes, block,
    [string, /(?=\/[^*\/])(?<=(?:^|[=(,:;!&|?{[]|\breturn)\s*)\/(?:[^\\\/[]|\\.|\[(?:[^\\\]]|\\.){0,99}\]){1,199}\/\w*/],
    ...(markup ? [
      [keyword, /(?=<[A-Za-z])(?<=(?:^|[=(,:;!&|?{[>]|\breturn)\s*)<[A-Za-z][\w.:-]*(?=[\s/>]|$)(?!\s+extends\b|>\s*\()/, push(attributes)],
      [undefined, /(?=<>)(?<=(?:^|[=(,:;!&|?{[>]|\breturn)\s*)<>/, push(children)], closing] : []) as Rule[],
    double, single, digits, annotation,
    // These are ordinary names unless something follows them.
    [keyword, /(?<![.\w$])(?:abstract|as|asserts|declare|enum|from|get|implements|infer|interface|is|keyof|namespace|of|override|private|protected|public|readonly|satisfies|set|type)(?=\s+["'\w$[{*])/],
    words(jsWords, types, { typed })]
  return lazy(() => grammar(...rules))
}
const js = script("", true), ts = script(tsTypes), tsx = script(tsTypes, true)

const rust = lazy(() => grammar(slashes, block, [string, /\bb?r#"/, /[^]*?"#/y], [string, /\bb?r"[^"]*"?/], char, [key, /'[a-z_]\w*/],
  [comment, /#!?\[[^\]]*\]?/], spanning, digits,
  words("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe union use where while",
    "bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize")))

const pyRules: Rule[] = [hash, ...["\"\"\"", "'''", "\"", "'"].map((quote): Rule => [string, new RegExp("(?<!\\w)(?:[fFtT][rR]?|[rR][fFtT])" + quote),
  push(body(new RegExp(quote), () => [[string, /\{\{/], [key, /\{/, push(pyCode)]], { line: quote.length === 1 }))]),
  ...[triple, tripleSingle, double, single].map(([kind, { source }, end]): Rule => [kind, new RegExp("(?:(?<!\\w)[rRbBuU]{1,2})?(?:" + source + ")"), end]), digits, annotation,
  words("and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self cls True try while with yield",
    "bool bytes complex dict float frozenset int list object set str tuple", {})]
const pyCode = inside(() => pyRules), python = lazy(() => grammar(...pyRules))

const go = lazy(() => grammar(raw, slashes, block, double, char, digits,
  words("break case chan const continue default defer else fallthrough false for func go goto if import interface iota map nil package range return select struct switch true type var",
    "any bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr", { calls: true })))

// Strings with #{code} are the same in Ruby, Elixir and Crystal.
function hashed(keywords: string, ...extra: Rule[]) {
  const code = inside(() => rules)
  const text = body(/"/, () => [[key, /#\{/, push(code)]], { line: false })
  const rules: Rule[] = [hash, ...extra, [string, /"/, push(text)], single, digits, [string, /(?<![\w:]):[A-Za-z_]\w*[?!]?/],
    [key, /@@?[a-z_]\w*|\$[a-z_]\w*|(?<!\w)[a-z_]\w*[?!]?:(?=\s)/],
    [name, /(?<=\bdef(?:p|macro)?\s+(?:self\.)?)[a-z_]\w*[?!=]?/], [word(set(keywords)), /[A-Za-z_]\w*[?!]?/]]
  return lazy(() => grammar(...rules))
}
const ruby = hashed("alias and attr_accessor attr_reader attr_writer begin break case class def defined? do else elsif end ensure extend false for if in include module next nil not or private protected public raise redo require require_relative rescue retry return self super then true undef unless until when while yield",
  [comment, /^=begin\b/, /^=end\b.*/y], [name, /<<[~-]?["']?[A-Z]\w*["']?/, token => new RegExp("^\\s*" + /\w+/.exec(token) + "$", "y")])
const elixir = hashed("after alias and case catch cond def defdelegate defexception defguard defimpl defmacro defmodule defp defprotocol defstruct do else end false fn for if import in nil not or quote raise receive require rescue super throw true try unless unquote use when with", triple)
const crystal = hashed("abstract alias as begin break case class def do else elsif end ensure enum extend false for fun if in include lib macro module next nil of out private protected require rescue return select self struct super then true type union unless until when while with yield")

// Languages with braces share their comments, numbers and quotes and differ in words and strings.
const brace = (keywords: string, types?: string, options?: WordOptions, ...extra: Rule[]) => lazy(() => grammar(...extra, slashes, block, double, single, digits, annotation,
  words(keywords, types, options)))
// "$name and ${code}" in Kotlin, Dart, Groovy, Scala and PHP.
function dollar(keywords: string, types?: string,
  { quotes = ["\"\"\"", "\""], prefix = "", sigil = false }: { quotes?: string[], prefix?: string, sigil?: boolean } = {}, ...extra: Rule[]) {
  const code = inside(() => rules)
  const holes = (): Rule[] => [[key, /\{?\$\{?(?=\$)|\{(?=\$)/, push(code)], [key, /\$\{/, push(code)], [key, /\$[A-Za-z_]\w*/]]
  const rules: Rule[] = [...extra, ...(sigil ? [[key, /\$+[A-Za-z_]\w*/]] : []) as Rule[], slashes, block,
    ...quotes.map((quote): Rule => [string, new RegExp(prefix + quote),
      push(body(new RegExp(quote), sigil ? holes : () => holes().slice(1), { line: quote.length === 1 && !sigil }))]),
    triple, double, single, digits, annotation, words(keywords, types)]
  return lazy(() => grammar(...rules))
}
const cTypes = "bool char double float int int8_t int16_t int32_t int64_t long short signed size_t ssize_t uint8_t uint16_t uint32_t uint64_t uintptr_t unsigned void wchar_t"
const c = brace("alignas alignof asm auto break case const constexpr continue default do else enum extern false for goto if inline NULL nullptr register restrict return sizeof static static_assert struct switch thread_local true typedef typeof union volatile while _Atomic _Bool _Noreturn",
  cTypes, { calls: true }, directive, header)
const cpp = brace("alignas alignof and asm auto break case catch class co_await co_return co_yield concept const consteval constexpr constinit const_cast continue decltype default delete do dynamic_cast else enum explicit export extern false final for friend goto if import inline module mutable namespace new noexcept not NULL nullptr operator or override private protected public register reinterpret_cast requires return sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union using virtual volatile while",
  cTypes + " char8_t char16_t char32_t string string_view vector", { calls: true }, directive, header, [string, /\bR"\(/, /[^]*?\)"/y])
const objc = brace("auto break case const continue default do else enum extern for goto if in inline NULL nil Nil NO YES register return self sizeof static struct super switch typedef union volatile while",
  cTypes + " BOOL id instancetype", { calls: true }, directive, header, [keyword, /@[a-z]+/], [string, /@"[^"\\]*(?:\\.[^"\\]*)*"?/])
const java = brace("abstract assert break case catch class const continue default do else enum exports extends false final finally for goto if implements import instanceof interface module native new non-sealed null package permits private protected public record return sealed static strictfp super switch synchronized this throw throws transient true try var volatile while yield",
  "boolean byte char double float int long short void", {}, triple)
const csCode = inside(() => csRules)
const csRules: Rule[] = [directive, [string, /\$@?"/, push(body(/"/, () => [[string, /\{\{/], [key, /\{/, push(csCode)]]))],
  [string, /@"/, /(?:[^"]|"")*"/y], triple, slashes, block, double, single, digits,
  words("abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern false finally fixed for foreach get global goto if implicit in init interface internal is lock nameof namespace new null operator out override params partial private protected public readonly record ref required return sealed set sizeof stackalloc static struct switch this throw true try typeof unchecked unsafe using virtual volatile when where while with yield",
    "bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort var void", { calls: true })]
const csharp = lazy(() => grammar(...csRules))
const kotlin = dollar("abstract actual as break by catch class companion const constructor continue crossinline data do else enum expect external false final finally for fun get if import in infix init inline inner interface internal is it lateinit noinline null object open operator out override package private protected public reified return sealed set super suspend tailrec this throw true try typealias val value var vararg when where while")
const scala = dollar("abstract case catch class def do else enum export extends extension false final finally for given if implicit import inline lazy match new null object opaque override package private protected return sealed super then this throw trait true try type using val var while with yield", "", { prefix: "\\b[a-z]+" })
const groovy = dollar("abstract as assert break case catch class const continue def default do else enum extends false final finally for if implements import in instanceof interface native new null package private protected public return static super switch synchronized this throw throws trait transient true try var void while", "boolean byte char double float int long short")
const dart = dollar("abstract as assert async await base break case catch class const continue covariant default deferred do else enum export extends extension external factory false final finally for get hide if implements import in interface is late library mixin new null of on operator part required rethrow return sealed set show static super switch sync this throw true try typedef var when while with yield",
  "bool double dynamic int num void", { quotes: ["\"\"\"", "'''", "\"", "'"] })
const php = dollar("abstract and array as break callable case catch class clone const continue declare default do echo else elseif enum extends false final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new null or print private protected public readonly require require_once return self static switch throw trait true try unset use var while xor yield",
  "bool float int iterable mixed never object string void", { quotes: ["\""], sigil: true }, [keyword, /<\?(?:php\b|=)?|\?>/], [comment, /(?<!\S)#(?!\[).*/])
const swiftCode = inside(() => swiftRules, "(", ")")
const swiftText = (quote: string): Rule => [string, new RegExp(quote), push(body(new RegExp(quote), () => [[key, /\\\(/, push(swiftCode)]], { line: quote.length === 1 }))]
const swiftRules: Rule[] = [swiftText("\"\"\""), swiftText("\""), slashes, block, [keyword, /#[a-z]\w*/], digits, annotation,
  words("actor any as associatedtype async await break case catch class continue convenience default defer deinit didSet do dynamic else enum extension fallthrough false fileprivate final for func get guard if import in indirect init inout internal is isolated lazy let mutating nil nonisolated nonmutating open operator optional override package precedencegroup private protocol public repeat required rethrows return self Self set some static struct subscript super switch throw throws true try typealias unowned var weak where while willSet yield")]
const swift = lazy(() => grammar(...swiftRules))
const zig = brace("addrspace align allowzero and anyframe anytype asm async await break callconv catch comptime const continue defer else enum errdefer error export extern false fn for if inline linksection noalias null opaque or orelse packed pub resume return struct suspend switch test threadlocal true try undefined union unreachable usingnamespace var volatile while",
  "anyerror bool f16 f32 f64 f128 i8 i16 i32 i64 i128 isize noreturn type u8 u16 u32 u64 u128 usize void", {}, [string, /\\\\.*/])
const solidity = brace("abstract anonymous as assembly break calldata case catch constant constructor continue contract default delete do else emit enum error event external fallback false for from function if immutable import indexed interface internal is let library mapping memory modifier new override payable pragma private public pure receive return returns revert storage struct super this throw true try type unchecked using view virtual while",
  "address bool byte bytes bytes4 bytes32 int int256 string uint uint8 uint16 uint32 uint64 uint128 uint256")
const shader = brace("attribute binding break buffer case cbuffer const constant continue default device discard do else enable enum false flat fn for fragment group highp if in inout kernel layout let lowp mediump out override precision readonly return sampler shared smooth storage struct switch texture thread threadgroup true type uniform using var varying vertex while workgroup",
  "array atomic bool f16 f32 float float2 float3 float4 float4x4 half i32 int ivec2 ivec3 ivec4 mat2 mat3 mat4 mat4x4 mat4x4f sampler2D samplerCube texture_2d u32 uint vec2 vec2f vec3 vec3f vec4 vec4f void", {}, directive)
const proto = brace("enum extend extensions false group import map max message oneof option optional package public repeated required reserved returns rpc service stream syntax to true weak",
  "bool bytes double fixed32 fixed64 float int32 int64 sfixed32 sfixed64 sint32 sint64 string uint32 uint64")
const dlang = brace("abstract alias align asm assert auto body break case cast catch class const continue debug default delegate delete deprecated do else enum export extern false final finally for foreach function goto if immutable import in inout interface invariant is lazy mixin module new nothrow null out override package pragma private protected public pure ref return scope shared static struct super switch synchronized template this throw true try typeof union unittest version void while with",
  "bool byte char dchar double float int long real short string ubyte uint ulong ushort wchar")
const verilog = brace("always always_comb always_ff always_latch assign automatic begin case casex casez class default else end endcase endclass endfunction endgenerate endmodule endpackage endtask enum for forever function generate genvar if import initial inout input interface localparam module negedge output package packed parameter posedge repeat return struct task typedef while",
  "bit byte int integer logic real reg shortint signed string supply0 supply1 time tri unsigned wire", {}, [keyword, /`[a-z]\w*/], [number, /\d*'[sS]?[bodhBODH][\da-fA-FxXzZ_?]+/], [name, /\$[a-z]\w*/])
const graphql = lazy(() => grammar(hash, triple, double, digits, annotation, [key, /\$\w+/],
  [name, /(?<=\b(?:query|mutation|subscription|fragment)\s+)\w+/],
  [key, /[a-z_]\w*(?=\s*(?:\([^()]*\))?:)/], words("directive enum extend false fragment implements input interface mutation null on query repeatable scalar schema subscription true type union", "Boolean Float ID Int String")))
const prisma = lazy(() => grammar(slashes, double, [name, /@@?[\w.]+/], [key, /^\s+[a-z]\w*(?=\s)/], digits,
  words("datasource enum false generator model null true type view", "BigInt Boolean Bytes DateTime Decimal Float Int Json String")))

const sql = lazy(() => grammar(dashes, block, [string, /'[^']*(?:''[^']*)*'?|"[^"]*"?|`[^`]*`?/], digits, [key, /[$:@]\w+/],
  words("add all alter analyze and any as asc begin between by cascade case check column commit conflict constraint create cross database declare default delete desc distinct do drop else end except execute exists explain false fetch filter first following for foreign from full function grant group having if ilike in index inner insert intersect into is join key last lateral left like limit materialized merge natural not nothing null nulls of offset on only or order outer over partition policy preceding primary procedure range recursive references replace returning returns revoke right role rollback row rows schema select sequence set table temp temporary then to transaction trigger true truncate unbounded union unique update using values view when where window with",
    "bigint bigserial blob bool boolean bytea char date datetime decimal double float int integer interval json jsonb numeric real serial smallint text time timestamp timestamptz tinyint uuid varchar", { fold: true })))
const css = lazy(() => grammar(...cssRules))
const cssRules: Rule[] = [block, [comment, /(?<!:)\/\/.*/], double, single, [keyword, /@[\w-]+|![a-z]+/],
  [number, /#[\da-fA-F]{3,8}\b|(?<![\w-])-?(?:\d+\.?\d*|\.\d+)[a-z%]*/],
  // A selector such as a:hover reaches a brace before its line or declaration ends.
  [key, /(?=[a-z-])(?<=(?:^|[{;])\s*)[a-z-][\w-]*(?=\s*:[^{};]*(?:[;}]|$))|--[\w-]+|\$[\w-]+/],
  [type, /[.#][A-Za-z_][\w-]*/], [name, /(?<![\w-])[a-z-][\w-]*(?=\()/]]

// Script and style elements hold their own language until their closing tag.
function embed(close: RegExp, rules: Lazy) {
  return lazy(() => grammar([keyword, close, pop], ...rules().rules))
}
const attribute: Rule = [key, /(?<![\w:@.#-])[\w:@.#-]+(?==["'{])/], quoted: Rule = [string, /(?<==)(?:"[^"]*"?|'[^']*'?)/]
const opening = (to: Enter) => lazy(() => grammar([keyword, /\/>/, pop], [undefined, />/, swap(to)], attribute, quoted, [key, /[a-z][\w-]*/]))
const markupRules: Rule[] = [markupNote, [comment, /<!\[CDATA\[/, /[^]*?\]\]>/y],
  [keyword, /<script(?=[\s>])/, push(opening(embed(/<\/script/, ts)))], [keyword, /<style(?=[\s>])/, push(opening(embed(/<\/style/, css)))],
  [keyword, /<[\/!?]?[A-Za-z][\w:.-]*/], attribute, quoted, [number, /&#?\w+;/]]
const markup = lazy(() => grammar(...markupRules))
// Vue, Angular and Handlebars put code in two braces. Svelte and Astro use one.
const mustache = lazy(() => grammar([key, /\{\{[{#/^>!&-]?/, push(inside(() => ts().rules, "{", "}", "}}"))], ...markupRules))
const curly = lazy(() => grammar([string, /^---$/, push(embed(/^---$/, ts))], [key, /\{[#:/@]?/, push(inside(() => ts().rules))], ...markupRules))
// Server templates keep their tags visible against the page around them.
const template = lazy(() => grammar([comment, /\{#/, /[^]*?#\}/y], [number, /<%[=#-]?|-?%>|\{%-?|-?%\}|\{\{-?|-?\}\}/], ...markupRules))

// Fenced code keeps the colors of its own language. An unknown one stays plain.
const fences = new Map<string, Lazy>()
function fenced(token: string) {
  const [, mark, language] = /([`~])\1{2,}\s*([\w+#-]*)/.exec(token)!, id = mark + language.toLowerCase()
  if (!fences.has(id)) fences.set(id, lazy(() => grammar([string, new RegExp("^\\s*" + mark + "{3,}\\s*$"), pop],
    ...languages.get(language.toLowerCase())?.().rules ?? [])))
  return fences.get(id)!()
}
const markdown = lazy(() => grammar(
  [string, /^\s*(?:`{3,}[^`]*|~{3,}.*)$/, { push: fenced }], markupNote,
  [keyword, /^ {0,3}#{1,6}\s.*/], [comment, /^\s*>[>\s]*/],
  [key, /^\s*(?:[-*+]|\d+[.)])(?=\s)(?:\s+\[[ xX]\](?=\s))?/],
  [string, /`[^`]+`/], [name, /\*\*[^*]+\*\*|__[^_]+__/], [key, /!?\[[^[\]]*\]\([^()\s]*\)/], [comment, /^(?=\s{0,9}\|?\s{0,9}:?---)[\s|:-]+$/]))
const config = lazy(() => grammar(hash, [comment, /^\s*;.*/], [type, /^\s*\[[^\]]*\]+(?=\s*(?:#|$))/],
  [key, /^\s*(?:- +)*(?:export +)?[\w.\/"'@*-]+(?=\s*(?:=|:(?:\s|$)))/], triple, tripleSingle,
  [string, /(?<!\w)(?:"[^"\\]*(?:\\.[^"\\]*)*"?|'[^']*'?)/], [key, /\$(?:\{\{[^}]*\}\}|\{[^}]*\}|\w+)/],
  [name, /(?<=(?:^|\s))[&*][\w-]+|![\w!/]+(?=\s)/],
  [number, /(?<![\w.\/-])(?:-?\d[\d.:_-]*|true|false|null|yes|no|on|off)(?![\w.\/-])/]))
const dockerfile = lazy(() => grammar(hash,
  [keyword, /^\s*(?:ADD|ARG|CMD|COPY|ENTRYPOINT|ENV|EXPOSE|FROM|HEALTHCHECK|LABEL|ONBUILD|RUN|SHELL|STOPSIGNAL|USER|VOLUME|WORKDIR)\b|\bAS\b/i],
  double, single, [key, /\$(?:\{[^}]*\}|\w+)|(?<!\S)--?[A-Za-z][\w-]*|(?<!\S)[A-Za-z_]\w*(?==)/], digits))
const makefile = lazy(() => grammar(hash, [keyword, /^-?(?:include|ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|export|override|unexport|vpath)\b/],
  [name, /^[\w.%/$(){} -]+(?=::?(?!=))/], [key, /^\s*[\w.-]+(?=\s*[:+?!]?=)|\$(?:\([^()]*\)|\{[^{}]*\}|\$?[\w@<^+?*%])/], double, single))
const hcl = lazy(() => grammar(hash, slashes, block, [key, /[\w-]+(?=\s*=(?!=))/], [string, /"/, push(body(/"/, () => [[key, /[$%]\{/, push(hclCode)]]))],
  digits, words("check data dynamic else endfor endif false for if in import locals module moved null output provider resource terraform true variable", "any bool list map number object set string")))
const hclCode = inside(() => hcl().rules)
const cmake = lazy(() => grammar(hash, double, [key, /\$(?:ENV)?\{[^}]*\}/], [keyword, /\b(?:if|elseif|else|endif|foreach|endforeach|while|endwhile|function|endfunction|macro|endmacro|return|include)\b(?=\s*\()/i],
  [name, /[A-Za-z_]\w*(?=\s*\()/], [number, /\b(?:ON|OFF|TRUE|FALSE|\d[\d.]*)\b/], [type, /\b[A-Z][A-Z_]+\b/]))
const nginx = lazy(() => grammar(hash, double, single, [key, /\$\w+/], [keyword, /(?=[a-z])(?<=(?:^|[;{}])\s*)[a-z_]\w*/], [number, /(?<![\w.\/-])\d[\w.]*/]))
const json = lazy(() => grammar(
  [(token, line, start) => /^\s*:/.test(line.slice(start + token.length)) ? key : string, double[1]],
  [number, /-?\d[\d.eE+-]*|\b(?:true|false|null)\b/], slashes, block,
  // Any other word means this is not JSON after all. Leave the rest of the line alone.
  [undefined, /[A-Za-z_$<(].*/]))

const variable = /\$(?:\{[^}]*\}|\w+|[@*#?$!-])/
const shellCode = inside(() => shellRules, "(", ")")
export const prompt = /^(?:\([\w.-]+\) )?(?:[\w.-]+@[\w.-]+[^$#%]{0,64}[$#%]|[$❯➜]) /
const quotedShell = body(/"/, () => [[key, variable], [key, /\$\((?!\()/, push(shellCode)]], { line: false })
const shellRules: Rule[] = [[comment, prompt], hash, [undefined, /\\./], [string, /"/, push(quotedShell)], [string, /\$?'/, /[^']*'/y],
  [name, /(?<!<)<<(?!<)[-~]?\s*["']?[A-Za-z_]\w*["']?/, token => new RegExp("^\\s*" + /\w+/.exec(token) + "$", "y")],
  [keyword, /(?=[a-z[!{}])(?<=(?:^|[|;`&]|(?<!\()\(|\b(?:do|elif|else|if|then|until|while))\s*)(?:case|do|done|elif|else|esac|export|fi|for|function|if|in|local|readonly|return|select|set|then|until|while)(?=[\s;)]|$)/],
  [key, new RegExp(variable.source + /|(?<!\S)(?:--?[A-Za-z][\w-]*|[A-Za-z_]\w*(?=\+?=))/.source)],
  // The first word of a command, after any assignments. Two parentheses open arithmetic instead.
  [name, /(?=[\w.\/~])(?<=(?:^|[|;`]|(?<![(=])\(|(?<!>)&|\{ |[$❯➜#%] |\b(?:do|elif|else|env|exec|if|sudo|then|time|until|while|xargs) )\s*(?:\w+=[^\s(]* +)*)[\w.\/~+:@%-]+/]]
export const shell = lazy(() => grammar(...shellRules))
const powershell = lazy(() => grammar([comment, /<#/, /[^]*?#>/y], hash, [key, /\$(?:\{[^}]*\}|[\w:]+)|(?<!\S)-[A-Za-z]\w*/], double, single, digits,
  [type, /\[[A-Za-z][\w.[\]]*\]/], [name, /[A-Za-z]+-[A-Za-z]\w*/],
  words("begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using var while", "", { fold: true })))
const batch = lazy(() => grammar([comment, /^\s*(?:@?rem\b|::).*/i], double, [key, /%[^%\s]+%|%%?~?\w+|![^!\s]+!/], [name, /^\s*:\w+/],
  words("call cd cls copy defined del do echo else endlocal errorlevel exist exit for goto if in md mkdir move not off on pause popd pushd rd ren rmdir set setlocal shift start title type xcopy", "", { fold: true })))
const lua = lazy(() => grammar([comment, /--\[\[/, /[^]*?\]\]/y], dashes, [string, /\[\[/, /[^]*?\]\]/y], double, single, digits,
  words("and break do else elseif end false for function goto if in local nil not or repeat return self then true until while continue export type")))
const r = lazy(() => grammar(hash, double, single, digits, [keyword, /%[^%\s]*%|<-|\|>/],
  [word(set("break else FALSE for function if in Inf library NA NaN next NULL repeat require return TRUE while")), /[A-Za-z][\w.]*/]))
const julia = lazy(() => grammar([comment, /#=/, /[^]*?=#/y], hash, triple, double, char, digits, [name, /@\w+/], [string, /(?<![\w:)\]]):[A-Za-z_]\w*/],
  words("abstract baremodule begin break catch const continue do else elseif end export false finally for function global if import in isa let local macro missing module mutable nothing primitive quote return struct true try type using where while")))
const perl = lazy(() => grammar([comment, /^=[a-z]\w*/, /^=cut\b.*/y], hash, double, single, [key, /[$@%]\{?\^?\w+\}?/], digits, [string, /\b(?:qw|qr|q|m|s|tr|y)\/[^/]*\/(?:[^/]*\/)?\w*/],
  words("and cmp do else elsif eq for foreach ge given gt if last le local lt my ne next no not or our package print redo require return say sub undef unless until use when while")))
const awk = brace("BEGIN END break continue delete do else exit for function getline if in next print printf return while", "", {}, hash, [key, /\$\w+/])
const lisp = (keywords: Set<string>, ...extra: Rule[]) => lazy(() => grammar(semicolon, ...extra, spanning, [string, /#?\\[\w-]+|'[^\s()[\]{}]+/], [key, /(?<![\w:]):[\w./?!*+<>=-]+/],
  [number, /(?<![\w-])-?\d[\w./]*|(?<!\S)#[tf]\b|\b(?:nil|true|false)\b/],
  [token => keywords.has(token) ? keyword : name, /(?<=\()[^\s()[\]{}"';]+/]))
const clojure = lisp(set("and binding case catch comment cond cond-> cond->> condp def defmacro defmethod defmulti defn defn- defprotocol defrecord deftest deftype do doseq dosync dotimes finally fn for if if-let if-not if-some import in-ns let letfn loop ns or quote recur reify require throw try use when when-let when-not while with-open"))
const scheme = lisp(set("and begin case catch cond condition-case cons defclass defconst defcustom define define-record-type define-syntax defgeneric defmacro defmethod defn defpackage defparameter defstruct defun defvar delay do dolist dotimes else error eval-when-compile flet if ignore-errors in-package interactive lambda let let* let-values letrec loop match module or progn provide quote require save-excursion set! setf setq struct unless unwind-protect use-package when while with-current-buffer"), [comment, /#\|/, /[^]*?\|#/y])
const haskell = lazy(() => grammar([keyword, /\{-#/, /[^]*?#-\}/y], [comment, /\{-/, /[^]*?-\}/y], [comment, /--(?![!#$%&*+./<=>?@\\^|~:-]*[!#$%&*+./<=>?@\\^|~:]).*/], double, char, digits,
  [name, /^[a-z_][\w']*(?=\s*(?:::|:\s))/], words("alias as case class data default deriving do else exposing family forall foreign hiding if import in infix infixl infixr instance let mdo module newtype of port proc qualified rec then type where")))
const ocaml = lazy(() => grammar([comment, /\(\*(?!\))/, /[^]*?\*\)/y], slashes, triple, spanning, char, [key, /'[a-z]\w*|~\w+/], digits, [name, /\[[@%<][^\]]*\]?/],
  words("abstract and as assert async begin class constraint default do done downto elif else end exception external false finally for fun function functor if in include inherit inline interface lazy let match member method module mutable namespace new null object of open or override private rec return sig static struct then to true try type use val virtual when while with yield", "bool byte char exn float int list option seq string unit")))
const erlang = lazy(() => grammar(percent, double, [string, /'[^'\\]*(?:\\.[^'\\]*)*'?/], [keyword, /^-[a-z_]+/], [name, /[?#][A-Za-z_]\w*/], digits,
  words("after and andalso begin bnot bor band case catch cond div else end false fun if let not of or orelse receive rem true try when xor")))
const nim = lazy(() => grammar([comment, /#\[/, /[^]*?\]#/y], hash, triple, double, char, [name, /\{\.[^}]*\.?\}?/], digits,
  words("addr and as asm assert block break case cast concept const continue converter defer discard distinct div do elif else end enum except export false finally for from func if import in include interface is isnot iterator let macro method mixin mod nil not notin object of or out proc ptr raise ref result return shl shr static template true try tuple type using var when while xor yield", "bool byte char cstring float float32 float64 int int8 int16 int32 int64 seq string uint uint8 uint16 uint32 uint64 void")))
const nix = lazy(() => grammar(hash, block, [string, /''/, /[^]*?''(?!['$\\])/y], [string, /"/, push(body(/"/, () => [[key, /\$\{/, push(nixCode)]], { line: false }))],
  [string, /(?<![\w)])\.{0,2}\/[\w.+-][\w./+-]*|<[\w./-]+>/], [key, /[\w'-]+(?:\.[\w'-]+)*(?=\s*=(?!=))/], digits, words("assert builtins else false if import in inherit let null or rec then throw true with")))
const nixCode = inside(() => nix().rules)
const tex = lazy(() => grammar(percent, [keyword, /\\(?:begin|end|documentclass|usepackage|(?:sub)*section|chapter|part|input|include|newcommand|def)\b\*?/],
  [name, /\\(?:[A-Za-z@]+\*?|.)/], [type, /(?<=\\(?:begin|end)\{)[^}]*/], [string, /\$[^$]+\$?/], [number, /(?<![\w.])\d[\d.]*(?:pt|em|ex|cm|mm|in)?\b/]))
const asm = lazy(() => grammar(semicolon, slashes, block, [comment, /(?<!\S)[#@](?=\s).*/], double, single, [type, /^\s*[\w.$@]+:/], [keyword, /(?<!\S)\.[a-z]\w*/],
  [number, /[#$]?-?(?:0x[\da-fA-F]+|\d+)\b/], [key, /%\w+|\b(?:[re]?[abcd]x|[re]?[sd]i|[re]?[sb]p|r\d+[dwb]?|x\d+|w\d+|v\d+|sp|lr|pc|xmm\d+|ymm\d+)\b/], [name, /(?<=^\s+)[a-z][\w.]*/]))
const fortran = lazy(() => grammar([comment, /!.*/], [string, /"[^"]*"?|'[^']*'?/], digits,
  words("allocatable allocate associate block call case class close contains continue cycle deallocate dimension do else elseif end enddo endif exit false forall format function if implicit in inout intent interface kind len module none only open optional out parameter pointer print private procedure program public pure read recursive result return save select stop subroutine target then true type use where while write",
    "character complex double integer logical precision real", { fold: true })))
const pascal = lazy(() => grammar(slashes, [comment, /\{/, /[^]*?\}/y], [comment, /\(\*/, /[^]*?\*\)/y], [string, /'[^']*'?/], digits,
  words("and array as asm begin case class const constructor destructor div do downto else end except exports false file finalization finally for forward function goto if implementation in inherited initialization inline interface is label library mod nil not object of on operator or out override packed private procedure program property protected public published raise read record repeat result self set shl shr then threadvar to true try type unit until uses var virtual while with write xor",
    "boolean byte cardinal char double extended int64 integer longint pchar real shortint single string word", { fold: true })))
const basic = lazy(() => grammar([comment, /(?:'|\brem\b).*/i], double, [keyword, /^\s*#[a-z]+/i], digits,
  words("addhandler and andalso as async attribute await byref byval call case catch class const continue declare default dim do each else elseif end enum event exit explicit false finally for friend function get gosub goto handles if implements imports in inherits interface is isnot let lib loop me mod module mustinherit mybase namespace new next not nothing of on operator option optional or orelse overloads overridable overrides paramarray partial preserve private property protected public raiseevent readonly redim resume return select set shared static step stop structure sub then throw to true try until using wend when while with withevents xor",
    "boolean byte char date decimal double integer long object short single string variant", { fold: true })))
const applescript = lazy(() => grammar([comment, /\(\*/, /[^]*?\*\)/y], dashes, hash, double, digits,
  words("and as at back before begins but by considering contain contains continue copy count delay display div does each else end error every exit false first from get given global if ignoring in into is it its last local me mod my not of on or prop property put repeat return returning run script second set some tell the then through thru timeout times to true try until where while whose with without", "", { fold: true })))
const matlab = lazy(() => grammar([comment, /^\s*%\{\s*$/, /^\s*%\}.*/y], percent, double, [string, /(?<![\w)\].'])'[^']*'?/], digits,
  words("break case catch classdef continue else elseif end enumeration events false for function global if methods otherwise parfor persistent properties return spmd switch true try while")))
const vhdl = lazy(() => grammar(dashes, double, char, digits,
  words("after alias all and architecture array assert attribute begin block body bus case component configuration constant downto else elsif end entity exit file for function generate generic group if impure in inout is label library loop map mod nand next nor not null of on open or others out package port postponed procedure process pure range record register report return select severity signal sla sll sra srl subtype then to type unaffected units until use variable wait when while with xnor xor",
    "bit bit_vector boolean integer natural positive real signed std_logic std_logic_vector string time unsigned", { fold: true })))
const vim = lazy(() => grammar([comment, /^\s*".*|(?<=\s)"[^"]*$/], double, [string, /'[^']*'?/], [key, /&\w+|\b[abglstvw]:\w+/], digits,
  words("augroup au autocmd break call catch colorscheme command continue echo echom else elseif end endfor endfunction endif endtry endwhile execute exe filetype finally for func function hi highlight if in inoremap let map nmap nnoremap noremap normal on off plugin return runtime set setlocal silent source syntax throw try unlet vmap vnoremap while", "", {})))
const tcl = lazy(() => grammar(hash, double, [key, /\$(?:\{[^}]*\}|[\w:]+)|(?<!\S)-[a-z]\w*/], digits,
  [keyword, /(?=[a-z])(?<=(?:^|[;[{])\s*)(?:after|break|catch|continue|else|elseif|eval|exit|expr|for|foreach|global|if|namespace|package|proc|return|set|source|switch|upvar|variable|while)\b/], [name, /(?=[a-z])(?<=(?:^|[;[])\s*)[a-z][\w:]*/]))
const diagram = lazy(() => grammar([comment, /%%.*|(?<!\S)#.*/], slashes, block, double, digits, [number, /[-=.~<>ox|*]*[-=.~]{2,}[->xo|*.]*|->/], [string, /\[[^\]]*\]|\|[^|]*\|/],
  words("activate actor alt and class classDef deactivate digraph edge else end erDiagram flowchart gantt graph loop mindmap node note opt over par participant pie section sequenceDiagram state stateDiagram strict style subgraph timeline title", "BT LR RL TB TD")))
const gherkin = lazy(() => grammar(hash, triple, double, single, [name, /@[\w-]+/], [key, /<[^>\s]+>/], digits,
  [keyword, /^\s*(?:Feature|Background|Scenario(?: Outline)?|Rule|Examples?):|^\s*(?:Given|When|Then|And|But|\*)\b/]))
const http = lazy(() => grammar([keyword, /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|HTTP\/[\d.]+)\b/], [key, /^[\w-]+(?=:)/], [string, /(?<=^\w+ )\S+/], [number, /(?<=^HTTP\S* )\d+/]))
const patterns = lazy(() => grammar(hash, [keyword, /^!/], [key, /\*+|\?/], [string, /\[[^\]]*\]/]))
const cells = lazy(() => grammar([string, /"(?:[^"]|"")*"?/], [number, /(?<=^|[,;\t])\s*-?\d[\d.eE+-]*%?(?=\s*(?:$|[,;\t]))/]))

const levels: Record<string, Kind> = {
  error, err: error, fatal: error, critical: error, panic: error, severe: error, fail: error, failed: error,
  failure: error, warn, warning: warn, info: key, notice: key, note: key, help: key, hint: key,
  debug: comment, trace: comment, ok: good, pass: good, passed: good, success: good,
}
const level = Object.keys(levels).join("|"), titled = level.replace(/\b\w/g, letter => letter.toUpperCase())
// Logs, stack traces, test results and command output, in any mix. Unlabelled code lands here
// too, so an error needs the punctuation of a report. A call such as new Error() has none.
export const output = lazy(() => grammar(
  [comment, /(?<![\w.-])\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)?(?!\w)|(?<![\w:.])\d\d:\d\d:\d\d(?:[.,]\d+)?(?![\w:])/],
  [error, /(?<![\w$.])[\w$.]*(?:Error|Exception|Interrupt)(?=$|[:)]| \[| in )|\bERR!|\bpanicked\b|\bTraceback\b[^:]*|[✗✘✖❌]|(?<!\S)[1-9]\d* (?:failed|failures?|errors?)\b/],
  [warn, /(?<!\S)[1-9]\d* warnings?\b|⚠/], [good, /[✓✔✅]|(?<!\S)\d+ pass(?:ed|ing)\b|\bok(?=$|\. )/],
  [token => levels[token.toLowerCase()],
    new RegExp(`\\b(?:${level.toUpperCase()})\\b|\\b(?:${level}|${titled})(?=[\\]:[!])|(?<=\\blevel=)(?:${level})\\b`)],
  [key, /\bFile "[^"]*", line \d+|(?<![\w@.~\/\\+:-])(?:file:\/\/)?[\w@.~\/\\+-]+\.\w+(?::\d+){1,2}(?!\w)/],
  [name, /(?<=^\s*at (?:async |new )?)[^\s(]+(?=\s?\()|(?=[^\s:])(?<=^\s*\d+: +)\S+::\S+/],
  [string, /(?<!\\)"[^"\\]*(?:\\.[^"\\]*)*"/], [key, /(?<![\w.-])[\w.-]+(?==\S)|^\s*(?:- )?[A-Za-z_][\w.-]*(?=: )/]))
export const diff = lazy(() => grammar(["hunk", /^(?:@@|(?:---|\+\+\+) (?:[ab]\/|\S+(?:\t.*)?$)).*/],
  [comment, /^(?:diff |index |Index: |={3}|(?:old|new) mode |(?:new|deleted) file |similarity |rename |copy |Binary |\\ ).*/],
  ["added", /^\+.*/], ["removed", /^-.*/]))
export const lines = { json, markup }

// A name is an extension or a fence label. They share one table, so a file and a reply agree.
const languages: Map<string, Lazy> = new Map(([
  ["js jsx mjs cjs es6 javascript javascriptreact json5 node", js], ["ts mts cts typescript", ts], ["tsx typescriptreact", tsx],
  ["json jsonc jsonl ndjson geojson webmanifest map har avsc ipynb jsonnet libsonnet", json],
  ["rust rs ron", rust], ["python python3 py pyi pyw pyx gyp bzl bazel starlark star", python], ["go golang", go],
  ["ruby rb rake gemspec podspec ru jbuilder", ruby], ["elixir ex exs heex", elixir], ["crystal cr", crystal],
  ["c", c], ["cpp c++ h cc cxx hpp hh hxx ipp inl ino cu cuda cppm", cpp], ["objc objective-c objectivec objective-c++ m mm", objc], ["java jav", java], ["cs csharp c# csx", csharp],
  ["kotlin kt kts", kotlin], ["scala sc sbt", scala], ["groovy gradle gvy jenkinsfile", groovy], ["dart", dart], ["php phtml php8", php],
  ["swift", swift], ["zig zon", zig], ["solidity sol", solidity], ["d", dlang], ["verilog v sv svh vh systemverilog", verilog],
  ["glsl hlsl wgsl metal vert frag comp geom shader fx", shader], ["proto protobuf thrift", proto], ["graphql gql graphqls", graphql], ["prisma", prisma],
  ["sql mysql pgsql plsql tsql ddl dml postgres postgresql psql sqlite duckdb", sql], ["css less scss sass pcss postcss styl stylus", css],
  ["html htm xhtml xml svg rss atom xsd xsl xslt plist wsdl xaml csproj fsproj vbproj props targets storyboard xib resx kml gpx pom iml", markup],
  ["vue hbs handlebars mustache angular", mustache], ["svelte astro", curly], ["erb ejs jinja jinja2 j2 njk twig liquid django tmpl gotmpl eex leex", template],
  ["markdown md mdx mdc rmd qmd mkd", markdown],
  ["conf cfg cnf dotenv env ini editorconfig gitconfig gitmodules properties desktop service socket timer toml lock yaml yml cff reg npmrc", config],
  ["dockerfile containerfile docker", dockerfile], ["makefile make mk mak justfile just", makefile], ["hcl terraform tf tfvars nomad", hcl],
  ["cmake", cmake], ["nginx nginxconf", nginx],
  ["bash fish sh shell zsh ksh dash bats csh tcsh ebuild pkgbuild command envrc", shell], ["powershell ps1 psm1 psd1 pwsh", powershell], ["bat batch cmd", batch],
  ["lua luau rockspec", lua], ["r", r], ["julia jl", julia], ["perl pl pm t pod", perl], ["awk gawk", awk],
  ["clojure clj cljs cljc edn", clojure], ["lisp scheme racket elisp emacs-lisp el cl lsp scm rkt ss fnl", scheme],
  ["haskell hs lhs elm purescript purs idris idr agda", haskell], ["ocaml ml mli fsharp f# fs fsi fsx sml rescript res", ocaml], ["erlang erl hrl", erlang],
  ["nim nims nimble", nim], ["nix", nix], ["tex latex sty cls bib", tex], ["asm nasm s assembly arm x86asm", asm], ["fortran f f77 f90 f95 f03 for", fortran],
  ["pascal delphi pas dpr lpr", pascal], ["vb vbnet vbs basic bas vba", basic], ["applescript scpt", applescript], ["matlab octave", matlab], ["vhdl vhd", vhdl],
  ["vim vimscript viml vimrc", vim], ["tcl tk", tcl], ["mermaid mmd dot graphviz gv", diagram], ["gherkin feature cucumber", gherkin], ["http rest", http],
  ["gitignore ignore dockerignore gitattributes codeowners", patterns], ["csv tsv psv", cells], ["diff patch rej", diff],
  ["console log logs out output plaintext shell-session shellsession stacktrace terminal text traceback txt", output],
] as [string, Lazy][]).flatMap(([names, rules]) => names.split(" ").map((alias): [string, Lazy] => [alias, rules])))

// Files that go by name alone. The first match wins.
const names: [RegExp, string][] = [
  [/^(?:dockerfile|containerfile)(?:\.|$)/, "dockerfile"], [/^(?:gnu)?makefile(?:\.|$)|^justfile$/, "makefile"], [/^cmakelists\.txt$/, "cmake"],
  [/^(?:gemfile|rakefile|podfile|brewfile|vagrantfile|guardfile|fastfile|appfile|dangerfile|capfile)$/, "ruby"], [/^jenkinsfile/, "groovy"],
  [/^(?:build|workspace|module)(?:\.bazel)?$|^(?:sconstruct|sconscript|tiltfile|snakefile)$/, "python"], [/^(?:go\.(?:mod|sum|work))$/, "go"],
  [/^nginx.*\.conf$/, "nginx"], [/^(?:package-lock\.json|\.(?:babelrc|eslintrc|prettierrc|swcrc|jshintrc|watchmanconfig))$/, "json"], [/^(?:composer|flake|deno)\.lock$/, "json"],
  [/^\.(?:bashrc|bash_profile|bash_aliases|bash_logout|zshrc|zshenv|zprofile|zlogin|profile|kshrc|envrc|xinitrc)$|^(?:pkgbuild|apkbuild)$/, "bash"],
  [/^\.?(?:vimrc|gvimrc|exrc)$/, "vim"], [/^\.(?:\w+ignore)$|^codeowners$|^\.gitattributes$/, "gitignore"], [/^\.env(?:\.|$)|^\.(?:editorconfig|gitconfig|gitmodules|npmrc|yarnrc|curlrc|wgetrc|inputrc|condarc|flake8|pylintrc|coveragerc)$|^(?:config|pipfile|poetry\.lock|procfile|hosts|crontab|sshd?_config)$/, "conf"],
  [/^(?:readme|changelog|authors|notice|contributing|todo)$/, "markdown"], [/^\.?emacs$/, "lisp"], [/^requirements.*\.txt$/, "conf"],
]
const interpreters: Record<string, string> = { node: "js", deno: "ts", bun: "ts", "ts-node": "ts", tsx: "ts", python: "python", ruby: "ruby", perl: "perl", php: "php", lua: "lua", rscript: "r",
  julia: "julia", awk: "awk", gawk: "awk", elixir: "elixir", escript: "erlang", osascript: "applescript", pwsh: "powershell", tclsh: "tcl", make: "makefile", groovy: "groovy",
  swift: "swift", nix: "nix", "cargo": "rust", "rust-script": "rust" }

export const rulesFor = (language: string) => languages.get(/^[\w+#-]*/.exec(language.toLowerCase())![0])?.()

// The label for a file, from its name or else from its first line.
export function languageOf(path = "", text = "") {
  const file = path.split("/").at(-1)!.toLowerCase(), named = names.find(([pattern]) => pattern.test(file))
  if (named) return named[1]
  const extension = file.replace(/\.(?:bak|dist|gz|example|in|orig|sample|template|tpl)$/, "").split(".").slice(1).at(-1) ?? ""
  if (languages.has(extension)) return extension
  const first = text.slice(0, 200).split("\n", 1)[0]
  const [, program] = /^#!\s*\S*?([\w-]+?)[\d.]*(?:\s|$)/.exec(first.replace(/^#!\s*\S*\/env\s+(?:-\S+\s+|\w+=\S*\s+)*/, "#!")) ?? []
  if (program) return interpreters[program] ?? (/^(?:ba|z|k|da|a|fi|c|tc)?sh$/.test(program) ? "bash" : "")
  if (/^<\?xml|^<!doctype|^<html/i.test(first)) return "html"
  if (/^<\?php/.test(first)) return "php"
  if (/^(?:diff --git |--- a\/)/.test(first)) return "diff"
  return ""
}
