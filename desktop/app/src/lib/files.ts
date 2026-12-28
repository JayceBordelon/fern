// What a path most likely holds, and how it opens. The host reads the bytes and has the last word.
import type { ViewRequest } from "../bridge/data"
import { languageOf } from "./languages"

const families = new Map(Object.entries({
  markdown: "md markdown", html: "html htm", svg: "svg", table: "csv tsv", notebook: "ipynb", json: "json geojson webmanifest",
  image: "png apng jpg jpeg jfif gif webp avif bmp ico cur heic heif tif tiff", pdf: "pdf",
  audio: "mp3 m4a aac wav flac ogg oga opus aif aiff", video: "mp4 m4v mov webm ogv", font: "ttf otf woff woff2",
  archive: "zip jar war ear apk ipa aar whl egg nupkg vsix xpi crx epub sketch usdz mcpb skill tar tgz",
  office: "docx docm pptx pptm xlsx xlsm odt ods odp",
}).flatMap(([family, names]) => names.split(" ").map((name) => [name, family] as const)))

export const fileName = (path: string) => path.split("/").at(-1)!
const extension = (path: string) => fileName(path).split(".").slice(1).at(-1)?.toLowerCase() ?? ""
export const fileFamily = (path: string) => (/\.tar\.gz$/i.test(path) ? "archive" : families.get(extension(path)) ?? "text")
// These have a source worth reading next to their result.
export const rendered = (path: string) => ["markdown", "html", "svg", "table", "notebook", "json"].includes(fileFamily(path))
// These have no text at all, so neither a source nor a diff.
export const pictured = (path: string) => fileFamily(path) !== "text" && !rendered(path)

const titles: Record<string, string> = {
  js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JavaScript", ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript",
  rs: "Rust", rust: "Rust", py: "Python", python: "Python", rb: "Ruby", ruby: "Ruby", go: "Go", md: "Markdown", markdown: "Markdown",
  sh: "Shell", bash: "Shell", zsh: "Shell", fish: "Shell", htm: "HTML", cpp: "C++", cc: "C++", hpp: "C++", h: "C header", cs: "C#",
  kt: "Kotlin", kts: "Kotlin", swift: "Swift", java: "Java", scala: "Scala", dart: "Dart", lua: "Lua", pl: "Perl", perl: "Perl",
  ex: "Elixir", exs: "Elixir", erl: "Erlang", hs: "Haskell", ml: "OCaml", fs: "F#", clj: "Clojure", jl: "Julia", zig: "Zig", nim: "Nim",
  nix: "Nix", vue: "Vue", svelte: "Svelte", astro: "Astro", scss: "SCSS", less: "Less", graphql: "GraphQL", proto: "Protobuf",
  tf: "Terraform", ps1: "PowerShell", tex: "LaTeX", yml: "YAML", dockerfile: "Dockerfile", makefile: "Makefile", mk: "Makefile",
  cmake: "CMake", nginx: "nginx", groovy: "Groovy", gradle: "Gradle", vim: "Vim script", conf: "Config", cfg: "Config",
  gitignore: "Patterns", diff: "Diff", patch: "Diff", log: "Log", txt: "Text", jpg: "JPEG", webp: "WebP", ipynb: "Notebook",
  docx: "Word", pptx: "PowerPoint", xlsx: "Excel", gz: "Gzip",
}
export function describeFile(path = "", text = "") {
  const known = languageOf(path, text) ?? "", ext = extension(path)
  return titles[known] ?? titles[ext] ?? ((known || ext).toUpperCase() || "Text")
}

export function bytes(size: number) {
  if (size < 1000) return size + (size === 1 ? " byte" : " bytes")
  const step = Math.min(4, Math.floor(Math.log10(size) / 3)), value = size / 1000 ** step
  return (value < 10 && value % 1 ? value.toFixed(1) : Math.round(value)) + " " + ["KB", "MB", "GB", "TB"][step - 1]
}

// One long line is hard to read, so it opens indented.
export const minified = (text: string) => text.split("\n", 20).some((line) => line.length > 400)

export type Mode = NonNullable<ViewRequest["view"]>

export function initialMode({ path, view, line }: Pick<ViewRequest, "path" | "line" | "view">): Mode {
  if (!path || view === "diff") return "diff"
  if (pictured(path)) return "render"
  if (view === "file" || line) return "file"
  return rendered(path) ? "render" : "file"
}
