import { afterEach, expect, it } from "vitest"
import {
  createMoeJS,
  MoeJSError,
  type Engine,
  type NativeHandle,
  type RuntimeOptions
} from "moejs-wasm"

const engines: Engine[] = []
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.close()))
})
async function runtime(options: RuntimeOptions = {}) {
  const engine = await createMoeJS({ timeoutMs: 10_000 })
  engines.push(engine)
  return engine.newRuntime(options)
}

it("uses the guest clock for Date and Intl, but not for timers", async () => {
  const rt = await runtime({ clock: 0, timeZone: "UTC" })
  expect(
    await rt.evalScript(
      "date.js",
      `
    const fmt = new Intl.DateTimeFormat("en-US")
    ;[Date.now(), +new Date(), Date() === new Date(0).toString(), fmt.format() === fmt.format(0),
      JSON.stringify(fmt.formatToParts()) === JSON.stringify(fmt.formatToParts(0))]
  `
    )
  ).toEqual([0, 0, true, true, true])
  await rt.setNow(new Date(-1))
  expect(
    await rt.evalScript(
      "timer.js",
      "new Promise(resolve => setTimeout(() => resolve(Date.now()), 1))"
    )
  ).toBe(-1)
  let next = 123
  await rt.setNow(() => new Date(next++))
  expect(await rt.evalScript("tick.js", "[Date.now(), Date.now()]")).toEqual([123, 124])
  await expect(rt.setNow(new Date(NaN))).rejects.toThrow(RangeError)
  await rt.setNow()
  expect(await rt.evalScript("reset.js", "Date.now()")).toBeGreaterThan(1_000_000_000_000)
}, 30_000)

it("lists and removes pending global bindings without triggering getters", async () => {
  const rt = await runtime({ eventLoop: false })
  expect(await rt.hasGlobal("ArrayBuffer")).toBe(true)
  expect(await rt.globalNames()).toContain("ArrayBuffer")
  await rt.deleteGlobal("ArrayBuffer")
  await rt.deleteGlobal("NaN")
  await rt.deleteGlobal("absent")
  expect(await rt.hasGlobal("ArrayBuffer")).toBe(false)
  expect(
    await rt.evalScript(
      "lazy.js",
      `
    let reads = 0
    Object.defineProperty(globalThis, "trap", {get() { reads++ }})
    ;[new Uint8Array(1).length, "ArrayBuffer" in globalThis, "NaN" in globalThis]
  `
    )
  ).toEqual([1, false, false])
  expect(await rt.hasGlobal("trap")).toBe(true)
  const names = await rt.globalNames()
  expect(names).toContain("trap")
  expect(names).not.toContain("ArrayBuffer")
  expect(await rt.evalScript("read.js", "reads")).toBe(0)
}, 30_000)

it("copies the view and only detaches with the owning host key", async () => {
  const rt = await runtime()
  const key = await rt.newArrayBufferDetachKey()
  const bytes = new Uint8Array([1, 2, 3, 4])
  const pending = rt.newArrayBuffer(bytes.subarray(1, 3), { detachKey: key })
  bytes.fill(0)
  const buffer = await pending
  await rt.setGlobal("buf", buffer)
  await expect(rt.evalScript("transfer.js", "buf.transfer()")).rejects.toMatchObject({
    name: "TypeError"
  })
  await expect(rt.detachArrayBuffer(buffer)).rejects.toThrow(/host detach key/)
  await expect(rt.detachArrayBuffer(buffer, await rt.newArrayBufferDetachKey())).rejects.toThrow(
    /key mismatch/
  )
  expect(await buffer.bufferData()).toEqual(new Uint8Array([2, 3]))
  await rt.detachArrayBuffer(buffer, key)
  expect(await buffer.isDetachedBuffer()).toBe(true)
}, 30_000)

it("counts a slice but not the externally budgeted backing bytes", async () => {
  const rt = await runtime()
  const size = 512 * 1024
  const buffer = await rt.newArrayBuffer(new ArrayBuffer(size), { externallyAccounted: true })
  await rt.setGlobal("buf", buffer)
  const before = await rt.measureLive()
  const copy = await rt.evalScriptValue("copy.js", "buf.slice()")
  expect(await rt.measureLive([copy])).toBeGreaterThanOrEqual(before + size)
  expect(before).toBeLessThan(size)
}, 30_000)

it("waits for onStop only on background runs and preserves the final error", async () => {
  const stops: (MoeJSError | null)[] = []
  const rt = await runtime({
    eventLoop: {
      async onStop(error) {
        await Promise.resolve()
        stops.push(error)
        throw new Error("ignored")
      }
    }
  })
  const loop = rt.eventLoop
  await loop.stop()
  await loop.run()
  expect(stops).toEqual([null])
  const started = Promise.withResolvers<void>()
  await loop.post(() => {
    started.resolve()
    throw new Error("posted failure")
  })
  await loop.start()
  await started.promise
  await expect(loop.stop()).rejects.toMatchObject({ message: "posted failure" })
  expect(stops[1]).toBeInstanceOf(MoeJSError)
  expect(stops[1]?.message).toBe("posted failure")
}, 30_000)

it("exposes one context per timed task, not for the query or run's initial callback", async () => {
  const rt = await runtime({ eventLoop: false })
  await rt.newEventLoop({ taskTimeoutMs: 5000 })
  const loop = rt.eventLoop
  const contexts: (NativeHandle | null)[] = []
  for (let i = 0; i < 2; i++) {
    await loop.post(async () => {
      contexts.push(await loop.taskContext(), await loop.taskContext())
    })
  }
  await loop.run(async () => {
    contexts.push(await loop.taskContext())
  })
  expect(contexts[0]).toBeNull()
  expect(contexts[1]).not.toBeNull()
  expect(contexts[2]).toBe(contexts[1])
  expect(contexts[3]).not.toBe(contexts[1])
  expect(contexts[4]).toBe(contexts[3])
  await expect(contexts[1]!.invoke("Err")).rejects.toThrow(/context canceled/)
  await loop.start()
  expect(await loop.taskContext()).toBeNull()
}, 30_000)

it("interrupts a CPU-bound microtask even with a frozen guest clock, then resumes", async () => {
  const rt = await runtime({ clock: 0, maxSteps: 0, eventLoop: { taskTimeoutMs: 150 } })
  const loop = rt.eventLoop
  await loop.stop()
  await rt.evalScript(
    "queue.js",
    `
    setImmediate(() => Promise.resolve().then(() => { for (;;) {} }))
    setImmediate(() => { globalThis.resumed = true })
    undefined
  `
  )
  await expect(loop.run({ timeoutMs: 5000 })).rejects.toMatchObject({
    code: "ERR_INTERRUPTED",
    cause: { code: "ERR_TASK_TIMEOUT" }
  })
  await rt.clearInterrupt()
  await loop.run()
  expect(await rt.evalScript("read.js", "resumed")).toBe(true)
}, 30_000)

it("unblocks a stalled host callback and cancels its task context", async () => {
  const rt = await runtime({ eventLoop: { taskTimeoutMs: 300 } })
  const loop = rt.eventLoop
  await loop.stop()
  const contexts: (NativeHandle | null)[] = []
  await loop.post(async () => {
    contexts.push(await loop.taskContext())
    await new Promise(() => {})
  })
  await expect(loop.run({ timeoutMs: 5000 })).rejects.toMatchObject({
    cause: { code: "ERR_TASK_TIMEOUT" }
  })
  await rt.clearInterrupt()
  await expect(contexts[0]!.invoke("Err")).rejects.toThrow(/deadline exceeded/)
  await loop.start()
  expect(await rt.evalScript("reuse.js", "6 * 7")).toBe(42)
}, 30_000)
