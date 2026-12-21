// test/attach-worker.mjs — race 分工（P4 多进程竞争）的真实子进程驱动。
// 只经公开接口：AttachmentStore.remember / PointerStore.resolve / acquireLock。
// 子进程内可临时包裹 PointerStore.prototype.attach 在提交前停住（仅测试进程内，不改生产代码）。
// 用法：node test/attach-worker.mjs <job.json>；事件以 `EVENT {json}` 单行写 stdout。
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import readline from 'node:readline'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emit = (ev) => { try { fs.writeSync(1, 'EVENT ' + JSON.stringify(ev) + '\n') } catch {} }

const jobFile = process.argv[2]
if (!jobFile) { process.stderr.write('missing job file\n'); process.exit(2) }
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))

let MemoryStore, PointerStore, TaskLogStore, acquireLock, releaseLock
let AttachmentStore
try {
  ;({ MemoryStore } = await import('../src/store.js'))
  ;({ PointerStore } = await import('../src/pointer-store.js'))
  ;({ TaskLogStore } = await import('../src/task-log.js'))
  ;({ acquireLock, releaseLock } = await import('../src/store-lock.js'))
} catch (error) {
  emit({ event: 'threw', stage: 'import', error: String(error && error.stack || error) })
  process.exit(3)
}

async function waitGate(gateFile, label = 'ready') {
  if (!gateFile) return
  emit({ event: label })
  while (!fs.existsSync(gateFile)) await sleep(2)
}

function makeService() {
  const store = new MemoryStore(job.memoryFile, {
    lockStaleMs: job.lockStaleMs ?? 5000,
    lockRetries: job.lockRetries ?? 24,
    lockBackoffMs: job.lockBackoffMs ?? [10, 20, 30, 40, 50],
  })
  const pointers = new PointerStore(job.memoryFile, { busyMs: job.pointerBusyMs ?? 3000 })
  return { store, pointers, service: new AttachmentStore(store, pointers) }
}

async function runRemember() {
  if (!AttachmentStore) {
    try { ({ AttachmentStore } = await import('../src/attachment.js')) } catch (error) {
      emit({ event: 'threw', stage: 'import-attachment', error: String(error && error.stack || error) })
      process.exit(3)
    }
  }
  if (job.pauseBeforePointerCommit) {
    const orig = PointerStore.prototype.attach
    if (typeof orig !== 'function') throw new Error('PointerStore.prototype.attach missing')
    let paused = false
    PointerStore.prototype.attach = async function (args, actor, view, mode, expectedPointerId) {
      if (!paused && mode === 'commit') {
        paused = true
        emit({ event: 'paused', boundary: 'pointer-attach-before-commit' })
        while (!fs.existsSync(job.pauseBeforePointerCommit)) await sleep(2)
      }
      return orig.apply(this, arguments)
    }
  }
  const { service } = makeService()
  await waitGate(job.gateFile)
  if (job.delayMs) await sleep(job.delayMs)
  let result
  try {
    result = await service.remember(job.args, job.actor)
    emit({ event: 'result', result: result ?? null })
    if (job.resultFile) fs.writeFileSync(job.resultFile, JSON.stringify(result ?? null))
    process.exit(0)
  } catch (error) {
    emit({ event: 'threw', error: String(error && error.stack || error) })
    process.exit(4)
  }
}

async function runHoldLock() {
  const lock = await acquireLock(job.memoryFile, { staleMs: job.lockStaleMs ?? 30000, retries: 0 })
  if (!lock.ok) { emit({ event: 'threw', error: 'lock not acquired: ' + JSON.stringify(lock) }); process.exit(3) }
  emit({ event: 'locked', lockPath: lock.lockPath })
  const rl = readline.createInterface({ input: process.stdin })
  await new Promise((resolve) => {
    rl.on('line', (line) => { if (line.trim() === 'release') resolve() })
    rl.on('close', () => resolve())
  })
  await releaseLock(job.memoryFile, lock)
  emit({ event: 'released' })
  process.exit(0)
}

async function runReadPointer() {
  const records = JSON.parse(await fsp.readFile(job.memoryFile, 'utf8'))
  const byId = new Map(records.map((r) => [r.id, r]))
  const lookup = (id) => byId.get(id)
  const pointers = new PointerStore(job.memoryFile, { busyMs: job.pointerBusyMs ?? 1500 })
  const out = []
  for (const req of job.requests ?? []) {
    if (req.kind === 'pointer') out.push(await pointers.resolve(req.id, job.actor, lookup))
    else if (req.kind === 'log') {
      const store = new MemoryStore(job.memoryFile)
      const logs = new TaskLogStore(store)
      out.push(await logs.resolve(req.id, job.logActor ?? job.actor?.sessionId, req.options ?? {}))
    } else throw new Error('unknown read kind ' + req.kind)
  }
  emit({ event: 'result', result: out })
  process.exit(0)
}

try {
  if (job.mode === 'remember') await runRemember()
  else if (job.mode === 'hold-lock') await runHoldLock()
  else if (job.mode === 'read-pointer') await runReadPointer()
  else { emit({ event: 'threw', error: 'unknown mode ' + job.mode }); process.exit(2) }
} catch (error) {
  emit({ event: 'threw', error: String(error && error.stack || error) })
  process.exit(4)
}