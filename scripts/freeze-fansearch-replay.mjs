import { createHash } from "node:crypto"
import { open, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { zstdDecompressSync } from "node:zlib"
import { redactSecrets } from "../src/secret-patterns.js"
import { classifyActionTitle } from "../src/fansearch-delivery.js"

// The installed DSH assistant block carries the outer call name and JSON arguments.
export function projectReplaySteps(events, onProjected) {
  const rows = []
  const pending = new Map()
  const completed = new Set()
  let user = null
  for (const [eventIndex,event] of events.entries()) {
    const { type, data } = event
    if (type === "turn/start" || type === "turn/end") user = null
    if (type === "turn/start" || type === "turn/end" || type === "step/end") pending.clear()
    if (type === "tool/result" && event.surfaceOp === "append") {
      const callId = data?.message?.source?.callId
      const record = pending.get(callId)
      if (record && record.turn === data.turn && record.step === data.step) {
        pending.delete(callId)
        if (data.error?.code !== "PERMISSION_DENIED") completed.add(record.row)
      }
    }
    const text = blocks => (Array.isArray(blocks) ? blocks : [])
      .filter(block => block?.type === "text" && typeof block.text === "string")
      .map(block => block.text).join("\n").trim()
    if (type === "user/message" && data?.source?.kind === "user") {
      user = redactSecrets(text(data.content)) || null
    }
    if (type !== "assistant/message" || user === null || !Array.isArray(data?.message?.content)) continue
    const blocks = data.message.content
    const assistant = redactSecrets(text(blocks))
    for (const block of blocks) {
      if (block?.type !== "tool-call" || block.name !== "run_code" || typeof block.id !== "string" || !block.id) continue
      let title = ""
      try {
        const description = JSON.parse(block.arguments)?.description
        if (typeof description === "string") title = redactSecrets(description)
      } catch { /* malformed arguments cannot provide a title */ }
      const row = { user, assistant, title }
      onProjected?.(row, eventIndex)
      rows.push(row)
      pending.set(block.id, { row, turn: data.turn, step: data.step })
    }
  }
  return rows.filter(row => completed.has(row))
}

export function freezeReplay(rows) {
  if (!Array.isArray(rows)) throw new TypeError("Expected ordered projected steps")
  const groups = [[], []]
  for (const [index, row] of rows.entries()) {
    if (row?.excluded === true) continue
    const { user, assistant, title } = row ?? {}
    if ([user, assistant, title].some(value => typeof value !== "string")) throw new TypeError("Invalid projected text")
    const sample = { id: index + 1, user: redactSecrets(user).slice(0, 800),
      assistant: redactSecrets(assistant).slice(0, 1200), title: redactSecrets(title).slice(0, 160) }
    groups[Number(Boolean(assistant.trim()))].push(sample)
  }
  const [silent, visible] = groups
  if (silent.length < 12 || silent.length + visible.length < 24) throw new Error("Insufficient eligible steps")
  const withProse = Math.min(12, visible.length)
  const samples = [...silent.slice(0, 24 - withProse), ...visible.slice(0, withProse)].sort((a, b) => a.id - b.id)
  return { sha256: createHash("sha256").update(JSON.stringify(samples)).digest("hex"),
    noProse: 24 - withProse, withProse, samples }
}

const MAX_INPUT_BYTES = 64 * 1024 * 1024

export async function readSnapshot(path) {
  const handle = await open(path, "r")
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(MAX_INPUT_BYTES)) throw new Error("Invalid input size")
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new Error("Input shortened during read")
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Input changed during read")
    }
    return bytes
  } finally {
    await handle.close()
  }
}

export function decodeLog(bytes) {
  const chunks = []
  let size = 0
  while (bytes.length) {
    const { buffer, engine } = zstdDecompressSync(bytes, { info: true, maxOutputLength: MAX_INPUT_BYTES - size })
    const used = engine.bytesWritten
    if (!Number.isSafeInteger(used) || used <= 0 || used > bytes.length) throw new Error("Invalid frame boundary")
    size += buffer.length
    if (size >= MAX_INPUT_BYTES) throw new Error("Decoded log too large")
    chunks.push(buffer)
    bytes = bytes.subarray(used)
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))
  if (!text.endsWith("\n")) throw new Error("Incomplete log record")
  return text.trimEnd().split("\n").map(line => JSON.parse(line))
}

async function readEventInput() {
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > MAX_INPUT_BYTES) throw new Error("Input too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const coverage = args[0] === "--coverage"
  if (coverage) args.shift()
  const compressed = args[0] === "--zstd-jsonl"
  const eventInput = compressed || args[0] === "--events"
  if (eventInput) args.shift()
  if (args.length !== (coverage ? 1 : 2) || (compressed && args[0] === "-")) {
    throw new Error("Usage: freeze-fansearch-replay.mjs [--coverage] [--events | --zstd-jsonl] input [output]")
  }
  const [input, output] = args
  try {
    const bytes = input === "-" ? await readEventInput() : await readSnapshot(input)
    const data = compressed ? decodeLog(bytes) : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    const rows = eventInput ? projectReplaySteps(data) : data
    if (coverage) {
      if (!Array.isArray(rows)) throw new TypeError("Expected projected rows")
      const counts = { empty: 0, generic: 0, specific: 0 }
      for (const row of rows) {
        if (row?.excluded === true) continue
        if (typeof row?.title !== "string") throw new TypeError("Invalid projected title")
        counts[classifyActionTitle(row.title).kind]++
      }
      console.log(JSON.stringify(counts))
    } else {
      const result = freezeReplay(rows)
      await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 })
      const { sha256, noProse, withProse } = result
      console.log(JSON.stringify({ sha256, noProse, withProse }))
    }
  } catch (error) {
    const reason = error instanceof SyntaxError ? "INVALID_JSON" : error?.code === "EEXIST" ? "OUTPUT_EXISTS" : "FREEZE_FAILED"
    console.error(reason)
    process.exitCode = 1
  }
}
