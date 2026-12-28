import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { imageType, openImage } from "../src/lib/images"
import { Images } from "../src/state/images"

const limit = 3.75 * 1024 * 1024
const word = (n: number) => String.fromCharCode((n >>> 8) & 255, n & 255)
const size = (n: number) => word(n >>> 16) + word(n)
const pngSize = (w: number, h: number) => "\x89PNG\r\n\x1a\n" + size(13) + "IHDR" + size(w) + size(h)
const jpegSize = (w: number, h: number) => "\xff\xd8\xff\xe0" + word(4) + "JF\xff\xc0" + word(11) + "\x08" + word(h) + word(w)
const box = (name: string, data: string) => size(8 + data.length) + name + data
const ispe = (w: number, h: number) => box("ispe", size(0) + size(w) + size(h))
const heic = (w: number, h: number) => box("ftyp", "heic" + size(0)) + box("meta", size(0) + box("iprp", box("ipco", ispe(512, 512) + ispe(w, h))))
const samples: Record<string, string> = {
  "image/png": pngSize(1000, 1000), "image/jpeg": jpegSize(1000, 1000), "image/gif": "GIF89a\x01\0\x01\0",
  "image/webp": "RIFF\x1a\0\0\0WEBPVP8L" + size(8) + "\x2f" + size(0), "image/heic": heic(4000, 3000),
}
const png = samples["image/png"]!
const bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))
const file = (name: string, type = "image/png", content = samples[type]!) => new File([bytes(content)], name, { type })
const url = (type: string, content = samples[type]!) => "data:" + type + ";base64," + btoa(content)

const draws: number[][] = []
let decodes: unknown[][], closed: number, oversize: number, pictures: number
beforeEach(() => {
  decodes = []
  draws.length = closed = oversize = pictures = 0
  // Words after the signature stand in for the ways a real image can fail.
  vi.stubGlobal("Image", class {
    src = ""
    async decode() {
      pictures++
      if (/broken|torn/.test(atob(this.src.split(",")[1]!))) throw new Error("Decoding error.")
    }
  })
  vi.stubGlobal("FileReader", class {
    result = ""
    onload = () => {}
    async readAsDataURL(blob: Blob) {
      this.result = "data:" + blob.type + ";base64," + Buffer.from(await blob.arrayBuffer()).toString("base64")
      this.onload()
    }
  })
  vi.stubGlobal("createImageBitmap", async ({ name }: File, options: unknown) => {
    decodes.push([name, options])
    const [width, height] = name === "wide.png" ? [7000, 700] : name === "tall.png" ? [700, 7000] : [4000, 3000]
    return { width, height, close: () => void closed++ }
  })
  vi.stubGlobal("document", { createElement: () => ({
    getContext: () => ({ drawImage: (...[, , , w, h]: number[]) => draws.push([w!, h!]) }),
    toDataURL: (type: string) => (oversize-- > 0 ? url(type).padEnd(5 * 1024 * 1024 + 100, "A") : url(type)),
  }) })
})
afterEach(() => vi.unstubAllGlobals())

test("The first bytes decide whether a file is an image", () => {
  for (const [type, content] of Object.entries(samples)) expect(imageType(bytes(content))).toBe(type)
  for (const other of ["", "\x89PNG", " " + png, "\xff\xd8", "GIF88a", "RIFF\x1a\0\0\0WAVE", "<svg onload='x'>", "<!doctype html>", "%PDF-1.7", "BM\0\0"])
    expect(imageType(bytes(other)), JSON.stringify(other)).toBeUndefined()
})

test("A sound image goes out with its exact bytes, and a wrong type is corrected", async () => {
  // Longer than one encoding step, with every byte value.
  const long = png + String.fromCharCode(...Array.from({ length: 20001 }, (_, i) => (i * 7) % 256))
  expect(await openImage(file("a.png", "image/png", long))).toEqual({ url: url("image/png", long) })
  expect(await openImage(file("b.jpg", "image/jpeg", samples["image/webp"]))).toEqual({ url: url("image/webp") })
  const full = await openImage(file("full.png", "image/png", png.padEnd(limit, "x")))
  expect([(full as { url: string }).url.split(",")[1]!.length, decodes]).toEqual([5 * 1024 * 1024, []])
})

const oversized = /8,000 pixels.*24 megapixels/, notImage = /^is not a PNG, JPEG, GIF, WebP or HEIC image$/
test.each<[string, string, string, RegExp]>([
  ["a page", "image/png", "<!doctype html>", notImage], ["nothing", "image/png", "", notImage],
  ["a short header", "image/png", png.slice(0, 19), /dimensions/], ["no HEIC", "image/heic", "ftypheic", /HEIC.*Export it as JPEG or PNG/],
  ["a wide PNG", "image/png", pngSize(8001, 2), oversized], ["a large PNG", "image/png", pngSize(5000, 5000).padEnd(limit + 1, "x"), oversized],
  ["a tall JPEG", "image/jpeg", jpegSize(2, 9000), oversized], ["a wide GIF", "image/gif", "GIF87a\xff\xff\x01\0", oversized],
  ["lossless WebP", "image/webp", samples["image/webp"]!.slice(0, 21) + "\xff\x3f\0\0", oversized],
  ["extended WebP", "image/webp", "RIFFxxxxWEBPVP8X" + size(10) + size(0) + "\0\0\0\xff\xff\0", oversized],
  ["lossy WebP", "image/webp", "RIFFxxxxWEBPVP8 " + size(10) + "xxxxxx\xff\x3f\x01\0", oversized], ["a wide HEIC", "image/heic", heic(8001, 1), oversized],
])("Refused before the web view decodes it: %s", async (_, type, content, problem) => {
  expect(await openImage(file("x", type, content))).toEqual({ problem: expect.stringMatching(problem) })
  expect([decodes, pictures]).toEqual([[], 0])
})

test("Large images shrink until their encoded body fits", async () => {
  oversize = 1
  expect(await openImage(file("large.jpg", "image/jpeg", samples["image/jpeg"]!.padEnd(limit + 1, "x")))).toEqual({ url: url("image/jpeg") })
  expect([draws, decodes, closed]).toEqual([[[1568, 1176], [1176, 882]], [["large.jpg", { imageOrientation: "from-image" }]], 1])
  oversize = Infinity
  expect(await openImage(file("large.png", "image/png", png.padEnd(limit + 1, "x")))).toEqual({ problem: expect.stringMatching(/5 MiB.*after resizing/) })
  expect(closed).toBe(2)
})

test("Long edges are resized in either orientation, and HEIC becomes JPEG", async () => {
  await openImage(file("wide.png", "image/png", pngSize(7000, 700)))
  await openImage(file("tall.png", "image/png", pngSize(700, 7000)))
  expect(draws).toEqual([[1568, 157], [157, 1568]])
  expect(await openImage(file("photo.heic", "image/heic"))).toEqual({ url: url("image/jpeg") })
  vi.stubGlobal("createImageBitmap", async () => {
    throw new Error("Unsupported format")
  })
  expect(await openImage(file("photo.heic", "image/heic"))).toEqual({ problem: expect.stringMatching(/HEIC.*Export it as JPEG or PNG/) })
})

function setup() {
  let locked = false, changes = 0
  const images = new Images(() => locked, () => changes++)
  return {
    images, lock: () => void (locked = true), changes: () => changes, note: images.note.get,
    names: () => images.tiles.get().map(({ name }) => name), settle: () => vi.waitFor(() => expect(images.loading).toBe(false)),
  }
}
const unread = (name: string, type = "image/png") => ({ name, type, size: 8, arrayBuffer: () => expect.fail("read " + name) }) as unknown as File

test("Images keep their order, and type and count are checked before reading", async () => {
  const { images, note, names, settle } = setup()
  images.add([unread("notes.pdf", "application/pdf"), unread("logo.svg", "image/svg+xml"), unread("folder", "")])
  expect(note()).toBe("notes.pdf is not a PNG, JPEG, GIF, WebP or HEIC image. 2 more skipped.")
  images.add([file("1.png"), file("2.gif", "image/gif")])
  expect([note(), images.loading, images.urls]).toEqual(["", true, []])
  // Images still loading count towards the limit.
  images.add([file("3.png"), file("4.png"), file("5.png"), unread("6.png")])
  expect(note()).toBe("6.png is over the limit of 5 images.")
  await settle()
  expect([names(), images.urls[1]]).toEqual([["1.png", "2.gif", "3.png", "4.png", "5.png"], url("image/gif")])
  images.restore([url("image/png")])
  expect([images.urls.length, note()]).toEqual([5, "Reattach the previous images after removing other attachments."])
  images.clear()
  images.restore([url("image/png")])
  expect(images.urls).toEqual([url("image/png")])
})

test("A damaged or unreadable file leaves the tray and says why", async () => {
  const { images, note, names, settle } = setup()
  const gone = { name: "gone.png", type: "image/png", size: 8, arrayBuffer: () => Promise.reject(new Error("NotReadableError")) } as unknown as File
  for (const bad of [file("torn.png", "image/png", png + "torn"), gone]) {
    images.add([bad])
    await settle()
    expect([note(), names()]).toEqual([bad.name + " could not be opened.", []])
  }
})

test("An image removed or cleared while it loads never joins a later message", async () => {
  const { images, names, settle } = setup()
  const slow = (name: string) => {
    const { promise, resolve } = Promise.withResolvers<ArrayBuffer>()
    return { name, type: "image/png", size: 8, arrayBuffer: () => promise, finish: () => resolve(bytes(png).buffer) } as unknown as File & { finish(): void }
  }
  const [a, b] = [slow("a.png"), slow("b.png")]
  images.add([a, b])
  images.remove(images.tiles.get()[0]!.key)
  a.finish()
  await new Promise((resolve) => setTimeout(resolve))
  expect([images.loading, images.urls, names()]).toEqual([true, [], ["b.png"]])
  images.clear()
  expect(images.loading).toBe(false)
  images.add([file("next.gif", "image/gif")])
  b.finish()
  await settle()
  expect([images.urls, names()]).toEqual([[url("image/gif")], ["next.gif"]])
})

test("Images hold still while a message is being sent", async () => {
  const { images, note, names, lock, changes, settle } = setup()
  images.add([file("sent.png")])
  await settle()
  const before = changes()
  lock()
  images.add([file("late.gif", "image/gif")])
  images.remove(images.tiles.get()[0]!.key)
  expect([names(), changes()]).toEqual([["sent.png"], before])
  expect(note()).toMatch(/cannot change while a message is being sent/)
})
