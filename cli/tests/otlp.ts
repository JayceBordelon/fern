// Builds OTLP requests for the tests, as JSON and as protobuf, from plain attribute maps.
type V = string | number | boolean

const json = (v: V) => (typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v })

export function logsJson(resource: Record<string, V>, records: Array<Record<string, V>>) {
  const attrs = (o: Record<string, V>) => Object.entries(o).map(([key, v]) => ({ key, value: json(v) }))
  return JSON.stringify({ resourceLogs: [{ resource: { attributes: attrs(resource) }, scopeLogs: [{ logRecords: records.map(r => ({ attributes: attrs(r), body: { stringValue: 'a prompt the decoder must drop' } })) }] }] })
}

function varint(n: number) {
  const out: number[] = []
  let v = BigInt(n)
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return out
}

const field = (n: number, bytes: number[]) => [...varint((n << 3) | 2), ...varint(bytes.length), ...bytes]
const text = (s: string) => [...new TextEncoder().encode(s)]

function anyValue(v: V) {
  if (typeof v === 'string') return field(1, text(v))
  if (typeof v === 'boolean') return [...varint((2 << 3) | 0), v ? 1 : 0]
  if (Number.isInteger(v)) return [...varint((3 << 3) | 0), ...varint(v)]
  const buf = new DataView(new ArrayBuffer(8))
  buf.setFloat64(0, v, true)
  return [...varint((4 << 3) | 1), ...new Uint8Array(buf.buffer)]
}

const kvs = (n: number, o: Record<string, V>) => Object.entries(o).flatMap(([k, v]) => field(n, [...field(1, text(k)), ...field(2, anyValue(v))]))

export function logsProto(resource: Record<string, V>, records: Array<Record<string, V>>) {
  const logRecords = records.flatMap(r => field(2, [...field(5, field(1, text('a prompt the decoder must drop'))), ...kvs(6, r)]))
  return new Uint8Array(field(1, [...field(1, kvs(1, resource)), ...field(2, logRecords)]))
}
