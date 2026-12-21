// test/log-worker.mjs — races 分工（P3 Log 竞态）的真实子进程驱动
// 只经公开接口：MemoryStore + TaskLogStore.manage/resolve；不读写存储内部实现，不碰真实库。
// 用法：node test/log-worker.mjs <job.json>；事件以 `EVENT {json}` 单行写 stdout。
import fs from 'node:fs'
import readline from 'node:readline'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore } from '../src/task-log.js'
import { acquireLock, releaseLock } from '../src/store-lock.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emit = (ev) => { process.stdout.write('EVENT ' + JSON.stringify(ev) + '\n') }

const jobFile = process.argv[2]
if (!jobFile) { process.stderr.write('missing job file\n'); process.exit(2) }
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))

function makeStore() {
  const memory = new MemoryStore(job.memoryFile, {
    ...(job.lockStaleMs !== undefined ? { lockStaleMs: job.lockStaleMs } : {}),
    ...(job.lockRetries !== undefined ? { lockRetries: job.lockRetries } : {}),
  })
  const log = new TaskLogStore(memory, { busyMs: job.busyMs ?? 8000 })
  return { memory, log }
}

async function call(log, request, actor, busyRetries = 0, busyDelayMs = 20) {
  let attempts = 0
  for (;;) {
    attempts++
    let result
    try {
      result = await log.manage(request, actor)
    } catch (e) {
      return { threw: String((e && e.stack) || e), attempts }
    }
    // BUSY 明确未提交：同 opId 有界重试；其它失败原样交回父进程断言。
    if (result && result.ok === false && result.code === 'BUSY' && attempts <= busyRetries) {
      await sleep(busyDelayMs)
      continue
    }
    return { result, attempts }
  }
}

async function waitGate() {
  if (!job.gateFile) return
  emit({ event: 'ready' })
  while (!fs.existsSync(job.gateFile)) await sleep(2)
}

async function runRequest() {
  await waitGate()
  const { log } = makeStore()
  const t0 = performance.now()
  const out = await call(log, job.request, job.actor, job.busyRetries ?? 0, job.busyRetryDelayMs ?? 20)
  emit({ event: 'result', elapsedMs: performance.now() - t0, result: out.result ?? { threw: out.threw }, attempts: out.attempts })
}

async function runWriteSilent() {
  // 模拟「已提交但回执丢失」：不输出任何回执字段，只以退出码表示管理调用是否成功。
  const { log } = makeStore()
  const out = await call(log, job.request, job.actor, job.busyRetries ?? 0, job.busyRetryDelayMs ?? 20)
  process.exitCode = out.result?.ok === true ? 0 : 3
}

async function runHammer() {
  await waitGate()
  const { log } = makeStore()
  let firstSeq
  for (let i = 0; i < job.count; i++) {
    if (job.pauseMs) await sleep(job.pauseMs)
    const target = job.targets[i % job.targets.length]
    const request = { id: job.logId, action: 'append', target, opId: `${job.prefix}-${i}` }
    if (job.replyEvery && i > 0 && i % job.replyEvery === 0) {
      if (firstSeq === undefined) { emit({ event: 'error', i, error: 'no earlier seq for replyTo' }); process.exitCode = 6; return }
      request.replyTo = firstSeq
    }
    const silent = job.silentLast === true && i === job.count - 1
    const t0 = performance.now()
    const out = await call(log, request, job.actor, job.busyRetries ?? 20, job.busyRetryDelayMs ?? 20)
    const elapsedMs = performance.now() - t0
    if (!out.result || out.result.ok !== true) {
      emit({ event: 'error', i, opId: request.opId, attempts: out.attempts, result: out.result ?? { threw: out.threw } })
      process.exitCode = 5; return
    }
    const r = out.result
    if (silent) {
      // 回执丢失：只留「已提交」信号，不暴露 seq/rev。
      emit({ event: 'silent', i, opId: request.opId, attempts: out.attempts })
      continue
    }
    if (i === 0) firstSeq = r.seq
    emit({ event: 'done', i, opId: request.opId, seq: r.seq, rev: r.rev, targetId: r.targetId, ...(r.replyTo !== undefined ? { replyTo: r.replyTo } : {}), attempts: out.attempts, elapsedMs })
    if (job.replayEvery && i > 0 && i % job.replayEvery === 0) {
      const again = await call(log, request, job.actor, job.busyRetries ?? 20, job.busyRetryDelayMs ?? 20)
      emit({ event: 'replay', i, opId: request.opId, firstSeq: r.seq, attempts: again.attempts, result: again.result ?? { threw: again.threw } })
    }
    if (job.reuseProbeAt !== undefined && i === job.reuseProbeAt && job.targets.length > 1) {
      const changed = { id: job.logId, action: 'append', target: job.targets[(i + 1) % job.targets.length], opId: request.opId }
      const bad = await call(log, changed, job.actor, job.busyRetries ?? 20, job.busyRetryDelayMs ?? 20)
      emit({ event: 'reuse', i, opId: request.opId, attempts: bad.attempts, result: bad.result ?? { threw: bad.threw } })
    }
  }
  emit({ event: 'finished', count: job.count })
}

async function runUntilClosed() {
  await waitGate()
  const { log } = makeStore()
  const t0 = Date.now()
  let successes = 0
  for (let i = 0; i < job.maxOps; i++) {
    if (job.pauseMs) await sleep(job.pauseMs)
    const request = { id: job.logId, action: 'append', target: job.targets[i % job.targets.length], opId: `${job.prefix}-${i}` }
    const out = await call(log, request, job.actor, job.busyRetries ?? 20, job.busyRetryDelayMs ?? 20)
    const r = out.result
    if (r && r.ok === true) {
      successes++
      emit({ event: 'done', i, opId: request.opId, seq: r.seq, rev: r.rev, targetId: r.targetId, attempts: out.attempts })
      continue
    }
    if (r && r.ok === false && r.code === 'CLOSED') {
      emit({ event: 'closed', i, opId: request.opId, successes, afterMs: Date.now() - t0, result: r })
      return
    }
    emit({ event: 'error', i, opId: request.opId, attempts: out.attempts, result: r ?? { threw: out.threw } })
    process.exitCode = 5; return
  }
  emit({ event: 'exhausted', maxOps: job.maxOps, successes, afterMs: Date.now() - t0 })
}

async function runHoldLock() {
  // 外部进程直接持有主库跨进程锁（与 store 相同的公开锁文件契约），用来制造确定的锁忙窗口。
  const lock = await acquireLock(job.memoryFile, { staleMs: job.staleMs ?? 60000, retries: 0 })
  emit({ event: lock.ok ? 'locked' : 'lock-failed', lock })
  if (!lock.ok) { process.exitCode = 3; return }
  const rl = readline.createInterface({ input: process.stdin })
  let release = false
  for await (const line of rl) {
    if (String(line).trim() === 'release') { release = true; break }
  }
  rl.close()
  if (!release) { process.exitCode = 7; return }
  await releaseLock(job.memoryFile)
  emit({ event: 'released' })
}

try {
  if (job.mode === 'request') await runRequest()
  else if (job.mode === 'write-silent') await runWriteSilent()
  else if (job.mode === 'hammer') await runHammer()
  else if (job.mode === 'append-until-closed') await runUntilClosed()
  else if (job.mode === 'hold-lock') await runHoldLock()
  else { process.stderr.write('unknown mode ' + job.mode + '\n'); process.exitCode = 2 }
} catch (e) {
  process.stderr.write(String((e && e.stack) || e) + '\n')
  process.exitCode = 4
}
