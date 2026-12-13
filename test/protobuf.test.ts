import { Worker } from "node:worker_threads"
import { expect, it } from "vitest"
import { createMoeJS, nodeAdapter, type Adapter, type WorkerRequest } from "moejs-wasm/node"
import { createGo } from "moejs-wasm/go-shim.mjs"
import { fromWorker, toWorker } from "../src/adapter"
import { startGoRuntime } from "../src/go-runtime"
import { decodeMessage, encodeRequest, frameVersion } from "../src/protobuf"

it("encodes raw bytes in a v1 request and transfers only the frame", () => {
  const bytes = Uint8Array.of(0, 128, 255)
  const request = (v: Uint8Array): WorkerRequest => ({
    type: "request",
    id: -1,
    op: "x",
    payload: { v: { t: "buffer", v } }
  })
  // Frame { version: 1, kind: REQUEST, id: -1, op: "x", fields: [{ key: "v", tag: BUFFER, binary: ... }] }
  expect([...encodeRequest(request(bytes))]).toEqual([
    8, 1, 16, 1, 24, 1, 34, 1, 120, 42, 11, 138, 1, 1, 118, 8, 21, 42, 3, 0, 128, 255
  ])
  const input = new Uint8Array(1 << 20).fill(255)
  const frame = toWorker(request(input))
  if (!(frame instanceof Uint8Array)) throw new Error("Expected a binary frame")
  expect(frame.byteLength - input.byteLength).toBeLessThan(64)
  const received = structuredClone(frame, { transfer: [frame.buffer] })
  expect(frame.byteLength).toBe(0)
  expect(input.byteLength).toBe(1 << 20)
  expect(received.at(-1)).toBe(input.at(-1))
})

it("accepts unknown fields but rejects truncated frames and incompatible versions", () => {
  // RESPONSE, id 1, ok: true, with an extra varint both inside and outside the Value.
  const response = Uint8Array.of(
    8,
    1,
    16,
    2,
    24,
    2,
    42,
    10,
    138,
    1,
    2,
    111,
    107,
    32,
    1,
    152,
    1,
    1,
    48,
    1
  )
  expect(decodeMessage(response)).toEqual({ type: "response", id: 1, ok: true })
  expect(() => decodeMessage(response.subarray(0, 17))).toThrow()
  expect(() => decodeMessage(response.subarray(0, 19))).toThrow()
  response[1] = frameVersion + 1
  expect(() => decodeMessage(response)).toThrow("Invalid MoeJS protobuf frame")
  const errors: unknown[] = []
  const ready: unknown[] = []
  for (const protocol of [undefined, frameVersion + 1, frameVersion]) {
    fromWorker(
      { type: "ready", protocol },
      {
        message: (message) => ready.push(message),
        error: (error) => errors.push(error)
      }
    )
  }
  expect(ready).toEqual([{ type: "ready", protocol: frameVersion }])
  expect(errors).toHaveLength(2)
  for (const error of errors) expect(String(error)).toContain("protocol mismatch")
})

it("keeps object-mode messages for custom adapters using the exported worker directly", async () => {
  const adapter: Adapter = {
    loadModule: (url) => nodeAdapter().loadModule(url),
    async createWorker(module, _options, handlers) {
      const worker = new Worker(new URL("../lib/worker.mjs", import.meta.url))
      worker.on("message", (message) => handlers.message(message))
      worker.on("error", (error) => handlers.error(error))
      worker.postMessage({ type: "init", module })
      return {
        postMessage: (message) => worker.postMessage(message),
        async terminate() {
          await worker.terminate()
        }
      }
    }
  }
  const engine = await createMoeJS({ adapter, timeoutMs: 10000 })
  try {
    const mod = await engine.compile("object.js", "export const echo = x => x")
    const rt = await engine.newRuntime()
    await rt.load(mod)
    const bytes = Uint8Array.of(0, 255)
    expect(await rt.call(mod.hook("echo"), bytes)).toEqual(bytes)
  } finally {
    await engine.close()
  }
}, 30000)

it("rejects a mismatched WASM bridge before announcing readiness", async () => {
  const module = await nodeAdapter().loadModule()
  const messages: unknown[] = []
  let scope: Record<string, unknown> | undefined
  await expect(
    startGoRuntime(
      module,
      (global) => {
        scope = global
        const go = createGo(global)
        const run = go.run.bind(go)
        go.run = (instance) => {
          const lifetime = run(instance)
          global.__moeProtocol = frameVersion + 1
          return lifetime
        }
        return go
      },
      { message: (event) => messages.push(event), error: (error) => messages.push(error) }
    )
  ).rejects.toThrow("protocol mismatch")
  expect(messages).toEqual([])
  expect(scope?.__moeDispatch).toBeUndefined()
})

it("rejects a truncated request in Go without breaking the next binary request", async () => {
  const module = await nodeAdapter().loadModule()
  const responses: unknown[] = []
  const done = Promise.withResolvers<void>()
  const endpoint = await startGoRuntime(module, createGo, {
    binary: true,
    message(message) {
      if (message.type !== "response") return
      responses.push(message)
      if (responses.length === 2) done.resolve()
    },
    error: done.reject
  })
  try {
    const frame = encodeRequest({
      type: "request",
      id: 2 ** 40,
      op: "compileScript",
      payload: { scriptId: 1, name: "ok.js", source: "42" }
    })
    endpoint.postFrame(frame.subarray(0, frame.length - 1))
    // Unknown varint field 6 is ignored by the Go parser.
    endpoint.postFrame(Uint8Array.of(...frame, 48, 1))
    await done.promise
    expect(responses).toMatchObject([
      { id: 2 ** 40, ok: false, error: { message: expect.stringContaining("protobuf frame") } },
      { id: 2 ** 40, ok: true, value: { code: expect.any(Uint8Array) } }
    ])
  } finally {
    await endpoint.terminate()
  }
})

it.each([2 ** 40, -(2 ** 40)])("retains signed ID %s outside the 32-bit range", (id) => {
  const frame = encodeRequest({
    type: "request",
    id,
    op: "test",
    payload: { value: { t: "ref", id } }
  })
  // A response uses the same ID and Value fields. Its decoder skips the request op.
  frame[3] = 2
  expect(decodeMessage(frame)).toEqual({ type: "response", id, value: { t: "ref", id } })
})

it.each([true, false])(
  "preserves queued buffers and reusable bytecode with binary adapter: %s",
  async (binary) => {
    const native = nodeAdapter()
    expect(native.binary).toBe(true)
    const sent: WorkerRequest[] = []
    const adapter: Adapter = {
      ...(binary ? { binary: true } : {}),
      loadModule: (url) => native.loadModule(url),
      async createWorker(module, options, handlers) {
        const endpoint = await native.createWorker(module, options, handlers)
        return {
          terminate: () => endpoint.terminate(),
          postMessage(request) {
            sent.push(request)
            endpoint.postMessage(request)
          }
        }
      }
    }
    const engine = await createMoeJS({ adapter, timeoutMs: 10000 })
    try {
      const mod = await engine.compile("bytes.js", "export const echo = x => x")
      const script = await engine.compileScript("script.js", "42")
      for (let i = 0; i < 2; i++) {
        const rt = await engine.newRuntime()
        await rt.load(mod)
        const input = Uint8Array.of(0, 127, 255)
        const first = rt.runScript(script)
        const queued = rt.call(mod.hook("echo"), input.buffer)
        input.fill(1)
        expect(await first).toBe(42)
        const output = (await queued) as ArrayBuffer
        expect(new Uint8Array(output)).toEqual(Uint8Array.of(0, 127, 255))
        expect(input).toEqual(Uint8Array.of(1, 1, 1))
        expect(output).not.toBe(input.buffer)
        expect(await rt.call(mod.hook("echo"), [-0, NaN, Infinity, -Infinity])).toEqual([
          -0,
          NaN,
          Infinity,
          -Infinity
        ])
      }
      const artifacts = sent.filter(({ op }) => op === "load" || op === "runScript")
      expect(artifacts).toHaveLength(4)
      for (const { payload } of artifacts) {
        const { code } = payload as { code: string | Uint8Array }
        if (binary) expect(code).toBeInstanceOf(Uint8Array)
        else expect(typeof code).toBe("string")
        expect(code.length).toBeGreaterThan(0)
      }
      const call = sent.find(({ op }) => op === "call")!
      const { args } = call.payload as { args: { v: { v: unknown }[] }[] }
      expect(args[0]!.v[0]!.v).toEqual(binary ? Uint8Array.of(0, 127, 255) : "AH//")
    } finally {
      await engine.close()
    }
  },
  30000
)

it("keeps shared views and non-string keys in a cyclic host callback round trip", async () => {
  const engine = await createMoeJS({ timeoutMs: 10000 })
  try {
    const mod = await engine.compile(
      "callback.js",
      "export const relay = async (x, host) => await host(x)"
    )
    const rt = await engine.newRuntime()
    await rt.load(mod)
    const key = Symbol.for("data")
    const bytes = Uint8Array.of(0, 1, 2, 3, 4, 5)
    const input = {
      "": bytes.buffer,
      [key]: bytes.subarray(1, 4),
      "\ud800": "\udfff",
      view: new DataView(bytes.buffer, 2, 2),
      empty: new Uint8Array(0),
      map: new Map<unknown, unknown>()
    }
    input.map.set(input, input[key])
    const check = (value: typeof input) => {
      expect(value.map.get(value)).toBe(value[key])
      expect(value[key].buffer).toBe(value[""])
      expect(value.view.buffer).toBe(value[""])
      expect(value[""].byteLength).toBe(6)
      expect(value[key].byteOffset).toBe(1)
      expect(value.view.byteOffset).toBe(2)
      expect(value.view.byteLength).toBe(2)
      expect(value.empty.buffer.byteLength).toBe(0)
      expect(value["\ud800"]).toBe("\udfff")
    }
    const result = await rt.call<typeof input>(
      mod.hook("relay"),
      input,
      async (arg: typeof input) => {
        check(arg)
        arg.view.setUint8(0, 255)
        return arg
      }
    )
    check(result)
    expect(result[key]).toEqual(Uint8Array.of(1, 255, 3))
    expect(bytes[2]).toBe(2)
  } finally {
    await engine.close()
  }
}, 30000)
