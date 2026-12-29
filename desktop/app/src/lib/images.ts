// Images for a message. The host and the clients take at most 5 MiB of base64 for each, so a larger one is
// drawn again.
export const imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"]
export const maxImages = 5
const maxBase64 = 5 * 1024 * 1024, maxSide = 1568, maxPixels = 24_000_000

export const unsupported = "is not a PNG, JPEG, GIF, WebP or HEIC image"
const heicProblem = "could not be opened as HEIC here. Export it as JPEG or PNG and try again"

export type Opened = { url: string } | { problem: string }

// A file name and its reported type can both be wrong. The content decides.
export function imageType(bytes: Uint8Array) {
  const head = String.fromCharCode(...bytes.subarray(0, 12))
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png"
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg"
  if (/^GIF8[79]a/.test(head)) return "image/gif"
  if (/^RIFF[^]{4}WEBP/.test(head)) return "image/webp"
  if (/^.{4}ftyp(heic|heix|mif1)$/s.test(head)) return "image/heic"
  return
}

type Size = [width: number, height: number]

// Skips the metadata of a JPEG up to its first frame.
function jpegSize(bytes: Uint8Array, u16: (at: number) => number): Size | undefined {
  let at = 2
  while (bytes[at] === 0xff) {
    while (bytes[at] === 0xff) at++
    const marker = bytes[at++]!, size = u16(at)
    if (size < 2 || marker === 0xda || marker === 0xd9) return
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [u16(at + 5), u16(at + 3)]
    at += size
  }
  return
}

// HEIF keeps the sizes of the image and its tiles in the container for item properties.
function heicSize(bytes: Uint8Array, u32: (at: number) => number, tag: (at: number) => string): Size | undefined {
  let start = 0, end = bytes.length, width = 0, height = 0
  for (const box of ["meta", "iprp", "ipco", "ispe"]) {
    let at = start
    while (at + 8 <= end) {
      const size = u32(at)
      if (size < 8 || at + size > end) return
      if (tag(at + 4) === box) {
        if (box !== "ispe") {
          start = at + (box === "meta" ? 12 : 8)
          end = at + size
          break
        }
        if (size < 20) return
        width = Math.max(width, u32(at + 12))
        height = Math.max(height, u32(at + 16))
      }
      at += size
    }
    if (box !== "ispe" && at + 8 > end) return
  }
  return [width, height]
}

// Reads the encoded size before the web view gets a bitmap that can be huge. Throws on a truncated header.
export function dimensions(bytes: Uint8Array, type: string): Size | undefined {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))
  const u16 = (at: number, little = false) => data.getUint16(at, little)
  const u32 = (at: number, little = false) => data.getUint32(at, little)
  if (type === "image/png" && tag(12) === "IHDR") return [u32(16), u32(20)]
  if (type === "image/gif") return [u16(6, true), u16(8, true)]
  if (type === "image/jpeg") return jpegSize(bytes, u16)
  if (type === "image/heic") return heicSize(bytes, u32, tag)
  if (type === "image/webp") {
    if (tag(12) === "VP8 ") return [u16(26, true) & 0x3fff, u16(28, true) & 0x3fff]
    if (tag(12) === "VP8L") return [1 + (u32(21, true) & 0x3fff), 1 + ((u32(21, true) >>> 14) & 0x3fff)]
    if (tag(12) === "VP8X") return [1 + (u32(24, true) & 0xffffff), 1 + (u32(26, true) >>> 8)]
  }
  return
}

function resize(source: ImageBitmap, type: string): Opened {
  const { width, height } = source, canvas = document.createElement("canvas"), context = canvas.getContext("2d")!
  // PNG keeps transparency and fine text. Every smaller pass draws from the original again.
  const format = type === "image/jpeg" || type === "image/heic" ? "image/jpeg" : "image/png"
  const prefix = "data:" + format + ";base64,"
  let scale = Math.min(1, maxSide / Math.max(width, height))
  for (let pass = 0; pass < 5; pass++, scale *= 0.75) {
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    context.imageSmoothingQuality = "high"
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    const url = canvas.toDataURL(format, 0.9 - pass * 0.08)
    if (url.startsWith(prefix) && url.length > prefix.length && url.length - prefix.length <= maxBase64) return { url }
  }
  return { problem: "could not fit the 5 MiB encoded image limit after resizing" }
}

const encode = (blob: Blob, type: string) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob([blob], { type }))
  })

export async function openImage(file: File): Promise<Opened> {
  // An original over the limit never becomes a base64 string.
  const large = 4 * Math.ceil(file.size / 3) > maxBase64
  const bytes = new Uint8Array(await (large ? file.slice(0, 1024 * 1024) : file).arrayBuffer())
  const type = imageType(bytes), heic = type === "image/heic" || ["image/heic", "image/heif"].includes(file.type)
  if (!type) return { problem: heic ? heicProblem : unsupported }
  let size: Size | undefined
  try {
    size = dimensions(bytes, type)
  } catch { /* A truncated header has no size. */ }
  const [width, height] = size ?? [0, 0]
  if (!width || !height) return { problem: heic ? heicProblem : "has unreadable image dimensions" }
  if (Math.max(width, height) > 8000 || width * height > maxPixels)
    return { problem: "exceeds 8,000 pixels on a side or 24 megapixels. Resize it before attaching" }
  if (large || type === "image/heic" || Math.max(width, height) > maxSide) {
    let source
    try {
      source = await createImageBitmap(file, { imageOrientation: "from-image" })
    } catch {
      return { problem: heic ? heicProblem : "could not be opened" }
    }
    try {
      return resize(source, type)
    } finally {
      source.close()
    }
  }
  const url = await encode(file, type), image = new Image()
  image.src = url
  await image.decode()
  return { url }
}
