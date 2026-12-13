import { startGoRuntime, type GoEndpoint } from "./go-runtime"
import { createGo } from "./go-shim.mjs"
import { errorPayload } from "./wire"
import type { WorkerMessage, WorkerRequest } from "./adapter"
import { checkProtocol } from "./protobuf"

type Incoming =
  | { type: "init"; module: WebAssembly.Module; protocol?: number; json?: boolean }
  | WorkerRequest
  | Uint8Array
let endpoint: GoEndpoint | undefined
let interruptWord: Int32Array | undefined
let initialized = false
let send: (message: WorkerMessage | Uint8Array<ArrayBuffer>) => void
let listen: (callback: (message: Incoming) => void) => void

if (typeof process !== "undefined" && process.versions?.node) {
  // Node's worker ports do not exist in browser module workers.
  const { parentPort } = await import("node:worker_threads")
  if (!parentPort) throw new Error("MoeJS worker must run inside a worker thread")
  send = (message) =>
    parentPort.postMessage(message, message instanceof Uint8Array ? [message.buffer] : [])
  listen = (callback) => {
    parentPort.on("message", callback)
  }
} else {
  send = (message) =>
    globalThis.postMessage(message, {
      transfer: message instanceof Uint8Array ? [message.buffer] : []
    })
  listen = (callback) => {
    globalThis.addEventListener("message", (event: MessageEvent<Incoming>) => callback(event.data))
  }
}

listen((message) => {
  if (message instanceof Uint8Array) {
    try {
      if (!endpoint) throw new Error("MoeJS worker has not initialized")
      endpoint.postFrame(message)
    } catch (error) {
      send({ type: "fatal", error: errorPayload(error, "bridge") })
    }
  } else if (message.type === "init") {
    if (initialized) return
    initialized = true
    // Direct users of the exported worker may still send and receive objects.
    // Only the built-in, versioned transport forwards encoded frames unchanged.
    if (message.protocol !== undefined || message.json) {
      try {
        checkProtocol(message.protocol)
      } catch (error) {
        send({ type: "fatal", error: errorPayload(error, "bridge") })
        return
      }
    }
    void startGoRuntime(message.module, createGo, {
      message: (event) => send(event),
      frame: message.protocol === undefined ? undefined : send,
      error: (error) => send({ type: "fatal", error: errorPayload(error, "internal") })
    })
      .then((value) => {
        endpoint = value
        if (interruptWord) value.setInterruptWord(interruptWord)
      })
      .catch((error: unknown) => {
        send({ type: "fatal", error: errorPayload(error, "internal") })
      })
  } else if (message.type === "request" && message.op === "interruptWord") {
    const { buffer } = message.payload as { buffer?: unknown }
    if (typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer) {
      interruptWord = new Int32Array(buffer, 0, 1)
      endpoint?.setInterruptWord(interruptWord)
    }
  } else {
    try {
      if (!endpoint) throw new Error("MoeJS worker has not initialized")
      endpoint.postMessage(message)
    } catch (error) {
      send({ type: "fatal", error: errorPayload(error, "bridge") })
    }
  }
})
