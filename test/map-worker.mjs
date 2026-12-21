// test/map-worker.mjs — races 分工（P2 Map 竞态）的真实子进程驱动
// 只经 PointerStore 公开接口（manage/resolve/pointerFileFor）；不读不写存储内部实现。
// 用法：node test/map-worker.mjs <job.json>；事件以 `EVENT {json}` 单行写 stdout。
import fs from 'node:fs'
import readline from 'node:readline'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emit = (ev) => { process.stdout.write('EVENT ' + JSON.stringify(ev) + '\n') }

const jobFile = process.argv[2]
if (!jobFile) { process.stderr.write('missing job file\n'); process.exit(2) }
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))

// stdin 控制行（释放锁 / 第二次读取）；先到先存，不丢行。
const stdinLines = []
const stdinWaiters = []
let stdinClosed = false
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const i = stdinWaiters.findIndex((w) => w.pred(line))
  if (i >= 0) { const [w] = stdinWaiters.splice(i, 1); w.resolve(line) } else stdinLines.push(line)
})
rl.on('close', () => { stdinClosed = true; for (const w of stdinWaiters.splice(0)) w.resolve(null) })
const waitStdin = (pred) => {
  const i = stdinLines.findIndex(pred)
  if (i >= 0) return Promise.resolve(stdinLines.splice(i, 1)[0])
  if (stdinClosed) return Promise.resolve(null)
  return new Promise((resolve) => stdinWaiters.push({ pred, resolve }))
}

// 子进程的 lookup 与父进程同源：读同一份合成 memory.json 的当前记录（按需懒加载）。
let lookupMap = null
const lookup = (id) => {
  if (!lookupMap) {
    const arr = JSON.parse(fs.readFileSync(job.memoryFile, 'utf8'))
    lookupMap = new Map(arr.map((r) => [r.id, r]))
  }
  return lookupMap.get(id)
}

const makeStore = () => new PointerStore(job.memoryFile, { busyMs: job.busyMs ?? 1500 })

const waitGate = async () => {
  if (!job.gateFile) return
  emit({ event: 'ready' })
  while (!fs.existsSync(job.gateFile)) await sleep(2)
}

async function runRequest() {
  await waitGate()
  const store = makeStore()
  const t0 = performance.now()
  let result
  try {
    result = job.op === 'resolve'
      ? await store.resolve(job.request, job.actor, lookup, job.options ?? {})
      : await store.manage(job.request, job.actor, lookup)
  } catch (e) {
    result = { threw: String((e && e.stack) || e) }
  }
  emit({ event: 'result', elapsedMs: performance.now() - t0, result })
  process.exit(0)
}

async function runWriteSilent() {
  // 模拟「已提交但回执丢失」：不输出结果，按管理调用是否成功决定退出码。
  const store = makeStore()
  let ok = false
  try { ok = !!(await store.manage(job.request, job.actor, lookup))?.ok } catch { ok = false }
  process.exit(ok ? 0 : 3)
}

async function runHammerMap() {
  // 对 Map 连续 put（轮转 keys），每步 expectedKeyRev 只由本进程已提交成功推算。
  const store = makeStore()
  const keys = job.keys
  const targets = job.targets
  for (let i = 1; i <= job.count; i++) {
    const key = keys[(i - 1) % keys.length]
    const slot = Math.floor((i - 1) / keys.length)
    const expectedKeyRev = (job.startKeyRevs[key] ?? 0) + slot
    const target = targets[(i - 1) % targets.length]
    const request = { action: 'put', id: job.mapId, key, target, expectedKeyRev, opId: `${job.opPrefix}-${i}` }
    if (job.reason !== undefined) request.reason = job.reason
    let res
    try { res = await store.manage(request, job.actor, lookup) } catch (e) { emit({ event: 'error', i, error: String((e && e.stack) || e) }); process.exit(1) }
    emit({ event: 'done', i, key, ok: !!res?.ok, rev: res?.rev ?? null, keyRev: res?.keyRev ?? null, code: res?.code ?? null })
    if (!res?.ok) process.exit(1)
    // In fixed T09 cases the parent kills us at an exact committed prefix.
    if (job.stopAfter === i) await waitStdin(line => line === 'resume')
    await new Promise((resolve) => setImmediate(resolve))
  }
  emit({ event: 'finished', count: job.count })
  process.exit(0)
}

async function runHoldLock() {
  // 外部进程直接用 node:sqlite 抢写锁（BEGIN IMMEDIATE）；不碰 PointerStore 内部。
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(job.pointerDb ?? pointerFileFor(job.memoryFile))
  db.exec('BEGIN IMMEDIATE')
  emit({ event: 'locked' })
  const line = await waitStdin((l) => l === 'release' || l === 'commit')
  try { db.exec(line === 'commit' ? 'COMMIT' : 'ROLLBACK') } catch {}
  try { db.close() } catch {}
  emit({ event: 'released' })
  process.exit(0)
}

async function runStaleReader() {
  // 常驻进程先读键态；另一进程提交后，同一实例复读必须看到新版本。
  const store = makeStore()
  const r1 = await store.resolve(`${job.mapId}#${job.key}`, job.actor, lookup)
  emit({ event: 'read1', result: r1 })
  await waitStdin((l) => l === 'go')
  const r2 = await store.resolve(`${job.mapId}#${job.key}`, job.actor, lookup)
  emit({ event: 'read2', result: r2 })
  process.exit(0)
}

try {
  if (job.mode === 'request') await runRequest()
  else if (job.mode === 'write-silent') await runWriteSilent()
  else if (job.mode === 'hammer-map') await runHammerMap()
  else if (job.mode === 'hold-lock') await runHoldLock()
  else if (job.mode === 'stale-reader') await runStaleReader()
  else { process.stderr.write('unknown mode ' + job.mode + '\n'); process.exit(2) }
} catch (e) {
  process.stderr.write(String((e && e.stack) || e) + '\n')
  process.exit(4)
}
