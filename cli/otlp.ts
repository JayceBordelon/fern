// OTLP/HTTP logs and traces, protobuf or JSON, decoded into flat records. Only attributes named in `keep` survive
// the decoder, and a log body survives only when it is a bare event name, so no prompt, response or tool content
// ever leaves this file.
import { gunzipSync } from 'node:zlib'

export type Value = string | number | boolean
export type Attrs = Record<string, Value>
export type Record_ = { name: string; resource: Attrs; attrs: Attrs }

const utf8 = new TextDecoder()
const EVENT_NAME = /^[a-z0-9_.]{1,64}$/

type Field = { n: number; wire: number; v: bigint | Uint8Array }

function fields(buf: Uint8Array): Field[] {
  const out: Field[] = []
  let i = 0
  const varint = () => {
    let r = 0n
    let shift = 0n
    for (;;) {
      if (i >= buf.length) throw new Error('truncated varint')
      const b = buf[i++]!
      r |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return r
      if (shift >= 63n) throw new Error('invalid varint')
      shift += 7n
    }
  }
  const uint32 = () => {
    let value = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = buf[i++]
      if (byte === undefined) throw new Error('truncated varint')
      value += (byte & 127) * 2 ** shift
      if (byte < 128 && value <= 0xffffffff) return value
    }
    throw new Error('invalid protobuf tag or length')
  }
  while (i < buf.length) {
    const key = uint32()
    const n = key >>> 3
    const wire = key & 7
    if (wire === 0) out.push({ n, wire, v: varint() })
    else if (wire === 1) {
      out.push({ n, wire, v: buf.subarray(i, i + 8) })
      i += 8
    } else if (wire === 2) {
      const len = uint32()
      out.push({ n, wire, v: buf.subarray(i, i + len) })
      i += len
    } else if (wire === 5) {
      out.push({ n, wire, v: buf.subarray(i, i + 4) })
      i += 4
    } else throw new Error(`unsupported protobuf wire type ${wire}`)
  }
  return out
}

const text = (v: Field['v']) => utf8.decode(v as Uint8Array)
const sub = (all: Field[], n: number) => all.filter(f => f.n === n).map(f => fields(f.v as Uint8Array))
const str = (all: Field[], n: number) => {
  const f = all.find(one => one.n === n)
  return f === undefined ? undefined : text(f.v)
}

function anyValue(all: Field[]): Value | undefined {
  for (const f of all) {
    if (f.n === 1) return text(f.v)
    if (f.n === 2) return f.v !== 0n
    if (f.n === 3) return Number(BigInt.asIntN(64, f.v as bigint))
    if (f.n === 4) {
      const bytes = f.v as Uint8Array
      return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(0, true)
    }
  }
  return undefined
}

function protoAttrs(all: Field[], n: number, keep: ReadonlySet<string>): Attrs {
  const out: Attrs = {}
  for (const kv of sub(all, n)) {
    const key = str(kv, 1)
    if (key === undefined || !keep.has(key)) continue
    const value = sub(kv, 2)[0]
    const v = value === undefined ? undefined : anyValue(value)
    if (v !== undefined) out[key] = v
  }
  return out
}

function protoRecords(buf: Uint8Array, kind: 'logs' | 'traces', keep: ReadonlySet<string>): Record_[] {
  const out: Record_[] = []
  for (const rs of sub(fields(buf), 1)) {
    const resource = protoAttrs(sub(rs, 1)[0] ?? [], 1, keep)
    for (const scope of sub(rs, 2)) {
      for (const item of sub(scope, 2)) {
        if (kind === 'logs') {
          let name = str(item, 12) ?? ''
          if (!name) {
            const value = sub(item, 5)[0]?.find(field => field.n === 1)?.v
            const body = value instanceof Uint8Array && value.length <= 64 ? text(value) : ''
            if (EVENT_NAME.test(body)) name = body
          }
          const attrs = protoAttrs(item, 6, keep)
          out.push({ name, resource, attrs })
        } else {
          out.push({ name: str(item, 5) ?? '', resource, attrs: protoAttrs(item, 9, keep) })
          for (const event of sub(item, 11)) out.push({ name: str(event, 2) ?? '', resource, attrs: protoAttrs(event, 3, keep) })
        }
      }
    }
  }
  return out
}

type JsonAny = { stringValue?: string; boolValue?: boolean; intValue?: string | number; doubleValue?: number }
type JsonKV = { key: string; value?: JsonAny }

function jsonValue(v: JsonAny | undefined): Value | undefined {
  if (v === undefined) return undefined
  if (v.stringValue !== undefined) return v.stringValue
  if (v.boolValue !== undefined) return v.boolValue
  if (v.intValue !== undefined) return Number(v.intValue)
  if (v.doubleValue !== undefined) return v.doubleValue
  return undefined
}

function jsonAttrs(list: JsonKV[] | undefined, keep: ReadonlySet<string>): Attrs {
  const out: Attrs = {}
  for (const kv of list ?? []) {
    if (!keep.has(kv.key)) continue
    const v = jsonValue(kv.value)
    if (v !== undefined) out[kv.key] = v
  }
  return out
}

function jsonRecords(doc: any, kind: 'logs' | 'traces', keep: ReadonlySet<string>): Record_[] {
  const out: Record_[] = []
  for (const rs of doc[kind === 'logs' ? 'resourceLogs' : 'resourceSpans'] ?? []) {
    const resource = jsonAttrs(rs.resource?.attributes, keep)
    for (const scope of rs[kind === 'logs' ? 'scopeLogs' : 'scopeSpans'] ?? []) {
      for (const item of scope[kind === 'logs' ? 'logRecords' : 'spans'] ?? []) {
        if (kind === 'logs') {
          const body = jsonValue(item.body)
          const name = item.eventName || (typeof body === 'string' && EVENT_NAME.test(body) ? body : '')
          out.push({ name, resource, attrs: jsonAttrs(item.attributes, keep) })
        } else {
          out.push({ name: item.name ?? '', resource, attrs: jsonAttrs(item.attributes, keep) })
          for (const event of item.events ?? []) out.push({ name: event.name ?? '', resource, attrs: jsonAttrs(event.attributes, keep) })
        }
      }
    }
  }
  return out
}

export function decode(body: Uint8Array, contentType: string, encoding: string, kind: 'logs' | 'traces', keep: ReadonlySet<string>): Record_[] {
  const raw = encoding === 'gzip' ? gunzipSync(body, { maxOutputLength: 64 * 1024 * 1024 }) : body
  if (contentType.includes('json')) return jsonRecords(JSON.parse(utf8.decode(raw)), kind, keep)
  return protoRecords(raw, kind, keep)
}
