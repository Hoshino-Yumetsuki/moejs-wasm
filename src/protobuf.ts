import { BinaryReader, BinaryWriter, type WireType } from "@bufbuild/protobuf/wire"
import type { WorkerMessage, WorkerRequest } from "./adapter"
import { fromBase64, toBase64, type WireValue } from "./wire"

// bridge/rpc.proto. Use wire primitives to avoid a second message tree per graph.
export const frameVersion = 1
export function checkProtocol(version: unknown): void {
  if (version !== frameVersion) {
    throw new Error("MoeJS protocol mismatch: update JavaScript, worker and WASM together")
  }
}

const kinds = ["", "request", "response", "hostCall", "event", "moduleRequest"]
const tags = [
  "",
  "record",
  "list",
  "undefined",
  "null",
  "boolean",
  "number",
  "string",
  "string16",
  "bigint",
  "symbol",
  "native",
  "graph",
  "node",
  "array",
  "object",
  "map",
  "set",
  "date",
  "regexp",
  "error",
  "buffer",
  "view",
  "link",
  "ref",
  "rawjson",
  "function",
  "loopError"
]
const tagIds = new Map(tags.map((name, i) => [name, i]))
const collections = new Set(["graph", "array", "object", "map", "set", "regexp", "error"])
const maxDepth = 512

// Most IDs use the cheaper 32-bit path. Both encodings are ZigZag varints.
function writeId(w: BinaryWriter, id: number) {
  return (id | 0) === id ? w.sint32(id) : w.sint64(id)
}

export function encodeRequest(request: WorkerRequest): Uint8Array<ArrayBuffer> {
  const w = new BinaryWriter()
  w.uint32(8).uint32(frameVersion).uint32(16).uint32(1)
  writeId(w.uint32(24), request.id).uint32(34).string(request.op)
  members(w, request.payload, 42, 0)
  return w.finish()
}

function members(w: BinaryWriter, record: object, tag: number, depth: number) {
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue
    w.uint32(tag).fork().uint32(138).string(key)
    // Wrappers which did not opt into binary payloads still see Base64 artifacts.
    if (
      (key === "code" || key === "earlyCode") &&
      ("moduleId" in record || "scriptId" in record) &&
      typeof value === "string"
    ) {
      w.uint32(42).bytes(
        value === "=" ? Uint8Array.of(61) : value ? fromBase64(value) : new Uint8Array()
      )
    } else writeValue(w, value, depth + 1)
    w.join()
  }
}

function items(w: BinaryWriter, values: readonly unknown[], depth: number) {
  for (const value of values) {
    w.uint32(58).fork()
    if (
      Array.isArray(value) &&
      typeof value[0] === "string" &&
      value[0] !== "" &&
      value.length === 2
    ) {
      w.uint32(138).string(value[0])
      writeValue(w, value[1], depth + 1)
    } else writeValue(w, value, depth + 1)
    w.join()
  }
}

function writeValue(w: BinaryWriter, value: unknown, depth: number): void {
  if (depth > maxDepth) throw new RangeError("Protobuf nesting limit exceeded")
  if (value == null) return
  if (typeof value === "string") w.uint32(26).string(value)
  else if (typeof value === "number") w.uint32(17).double(value)
  else if (typeof value === "boolean") w.uint32(32).bool(value)
  else if (value instanceof Uint8Array) w.uint32(42).bytes(value)
  else if (Array.isArray(value)) {
    w.uint32(8).uint32(2)
    items(w, value, depth)
  } else if (typeof value === "object") {
    const wire = value as WireValue
    if (!Object.hasOwn(wire, "t") || typeof wire.t !== "string") {
      w.uint32(8).uint32(1)
      members(w, value, 146, depth)
      return
    }
    const tag = tagIds.get(wire.t)
    if (!tag || tag < 3) throw new Error("Invalid wire tag")
    w.uint32(8).uint32(tag)
    if ("id" in wire && wire.id !== undefined) writeId(w.uint32(64), wire.id)
    if ("kind" in wire && wire.kind !== undefined) w.uint32(74).string(wire.kind)
    if ("name" in wire && wire.name !== undefined) w.uint32(82).string(wire.name)
    if (wire.t === "view") w.uint32(88).uint32(wire.offset)
    if ("length" in wire && wire.length !== undefined) w.uint32(96).uint32(wire.length)
    if (wire.t === "function") {
      if (wire.async !== undefined) w.uint32(104).bool(wire.async)
      if (wire.raw) w.uint32(120).bool(true)
    }
    if ("temporary" in wire && wire.temporary) w.uint32(112).bool(true)
    if (wire.t === "graph") {
      w.uint32(130).fork()
      writeValue(w, wire.root, depth + 1)
      w.join()
    }
    if (!("v" in wire) || wire.v === undefined) return
    const v = wire.v
    if (wire.t === "number") w.uint32(17).double(Number(v))
    else if (wire.t === "buffer")
      w.uint32(42).bytes(typeof wire.v === "string" ? fromBase64(wire.v) : wire.v)
    else if (wire.t === "string16") {
      const bytes = new Uint8Array(wire.v.length * 2)
      const view = new DataView(bytes.buffer)
      for (let i = 0; i < wire.v.length; i++) view.setUint16(i * 2, wire.v[i]!, true)
      w.uint32(42).bytes(bytes)
    } else if (Array.isArray(v)) items(w, v, depth)
    else if (typeof v === "string") w.uint32(26).string(v)
    else if (typeof v === "boolean") w.uint32(32).bool(v)
    else {
      w.uint32(50).fork()
      writeValue(w, v, depth + 1)
      w.join()
    }
  } else throw new TypeError("Unsupported protobuf field")
}

function invalid(): never {
  throw new Error("Invalid MoeJS protobuf frame")
}
function skip(r: BinaryReader, tag: number) {
  if (tag < 8) invalid()
  r.skip((tag & 7) as WireType, tag >>> 3, maxDepth)
}

// Nested messages share a reader. Only public buffers need an exact-size store;
// bytecode can stay in the immutable frame until it is sent to another endpoint.
function readValue(
  r: BinaryReader,
  parentEnd: number,
  depth: number,
  binary: boolean,
  target?: Record<string, unknown>
): unknown {
  const end = r.uint32() + r.pos
  if (end > parentEnd || depth > maxDepth) invalid()
  let tag = 0,
    key = "",
    data: unknown = null
  const wire: Record<string, unknown> = {}
  let list: unknown[] | undefined
  while (r.pos < end) {
    const field = r.uint32()
    switch (field) {
      case 8:
        tag = r.uint32()
        break
      case 17:
        data = r.double()
        break
      case 26:
        data = r.string()
        break
      case 32:
        data = r.bool()
        break
      case 42:
        data = r.bytes()
        break
      case 50:
        data = readValue(r, end, depth + 1, binary)
        break
      case 58:
        ;(list ??= []).push(readValue(r, end, depth + 1, binary))
        break
      case 64:
        wire.id = Number(r.sint64())
        break
      case 74:
        wire.kind = r.string()
        break
      case 82:
        wire.name = r.string()
        break
      case 88:
        wire.offset = r.uint32()
        break
      case 96:
        wire.length = r.uint32()
        break
      case 104:
        wire.async = r.bool()
        break
      case 112:
        wire.temporary = r.bool()
        break
      case 120:
        wire.raw = r.bool()
        break
      case 130:
        wire.root = readValue(r, end, depth + 1, binary)
        break
      case 138:
        key = r.string()
        break
      case 146:
        readValue(r, end, depth + 1, binary, wire)
        break
      default:
        skip(r, field)
    }
  }
  if (r.pos !== end) invalid()
  if (tag === 1) data = wire
  else if (tag === 2) data = list ?? []
  else if (tag) {
    const t = tags[tag] ?? invalid()
    wire.t = t
    if (collections.has(t)) wire.v = list ?? []
    else if (t === "string16") {
      if (!(data instanceof Uint8Array) || data.length % 2) invalid()
      const units = new Array<number>(data.length / 2)
      const view = new DataView(data.buffer, data.byteOffset, data.length)
      for (let i = 0; i < units.length; i++) units[i] = view.getUint16(i * 2, true)
      wire.v = units
    } else if (t === "buffer") {
      if (!(data instanceof Uint8Array)) invalid()
      wire.v = binary ? data : toBase64(data)
    } else if (!binary && t === "number" && typeof data === "number") {
      wire.v = Object.is(data, -0) ? "-0" : Number.isFinite(data) ? data : String(data)
    } else if (data !== null) wire.v = data
    if (t === "node" || t === "symbol") wire.id ??= 0
    if (t === "view") {
      wire.offset ??= 0
      wire.length ??= 0
    }
    data = wire
  } else if (!binary && data instanceof Uint8Array) {
    data = key === "earlyCode" && data.length === 1 && data[0] === 61 ? "=" : toBase64(data)
  }
  if (target) {
    if (key === "__proto__")
      Object.defineProperty(target, key, {
        value: data,
        writable: true,
        enumerable: true,
        configurable: true
      })
    else target[key] = data
  }
  return !target && key !== "" ? [key, data] : data
}

export function decodeMessage(bytes: Uint8Array, binary = true): WorkerMessage {
  const r = new BinaryReader(bytes)
  const result: Record<string, unknown> = {}
  let protocol = 0,
    kind = 0
  while (r.pos < r.len) {
    const tag = r.uint32()
    switch (tag) {
      case 8:
        protocol = r.uint32()
        break
      case 16:
        kind = r.uint32()
        break
      case 24:
        result.id = Number(r.sint64())
        break
      case 42:
        readValue(r, r.len, 0, binary, result)
        break
      default:
        skip(r, tag)
    }
  }
  if (protocol !== frameVersion || kind < 2 || !kinds[kind]) invalid()
  result.type = kinds[kind]
  return result as unknown as WorkerMessage
}
