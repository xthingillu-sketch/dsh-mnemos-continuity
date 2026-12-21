// test/attach-crash-worker.mjs — crash 分工（P4 中途退出恢复）的真实子进程驱动。
// 只经公开接口 AttachmentStore.remember(args, actor)；断点在子进程内临时包裹真实边界：
// AttachmentJournal.prototype.reserve/advance、MemoryStore 写主库的 fs.promises.rename、
// PointerStore.prototype.attach 返回、node:sqlite 的 COMMIT。命中即 SIGKILL 自己（不跑 finally、不释放锁）。
// 不修改任何生产文件；不做真实环境/窗口操作。用法：node test/attach-crash-worker.mjs <job.json>
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const jobFile = process.argv[2]
if (!jobFile) { process.stderr.write('missing job file\n'); process.exit(2) }
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
const emit = (ev) => { try { fs.writeSync(1, 'EVENT ' + JSON.stringify(ev) + '\n') } catch {} }

let dead = false
function hit(detail) {
  if (dead) return
  dead = true
  emit({ event: 'hit', fault: job.fault?.kind ?? null, ...(job.fault?.stage ? { stage: job.fault.stage } : {}), ...(job.fault?.db ? { db: job.fault.db } : {}), detail: detail ?? null })
  // Abrupt real process death: no finally blocks run, no lock released, no journal cleanup.
  try { process.kill(process.pid, 'SIGKILL') } catch {}
  process.exit(137)
}

let AttachmentStore, AttachmentJournal, attachmentFileFor, MemoryStore, PointerStore, pointerFileFor, taskLogFileFor
try {
  ;({ AttachmentStore } = await import('../src/attachment.js'))
  ;({ AttachmentJournal, attachmentFileFor } = await import('../src/attachment-journal.js'))
  ;({ MemoryStore } = await import('../src/store.js'))
  ;({ PointerStore, pointerFileFor } = await import('../src/pointer-store.js'))
  ;({ taskLogFileFor } = await import('../src/task-log-db.js'))
} catch (error) {
  emit({ event: 'error', stage: 'import', message: String(error && error.stack || error) })
  process.exit(3)
}

const memoryFile = job.memoryFile
const fault = job.fault ?? { kind: 'none' }

// ── 断点注入（全部在子进程内临时包裹，不改生产代码） ─────────────────────────
try {
  if (fault.kind?.startsWith('journal-reserve')) {
    const orig = AttachmentJournal.prototype.reserve
    if (typeof orig !== 'function') throw new Error('AttachmentJournal.prototype.reserve missing')
    AttachmentJournal.prototype.reserve = async function (row, check) {
      if (fault.kind === 'journal-reserve-before') hit({ incomingStage: row?.stage ?? null, incomingMemoryId: row?.memoryId ?? null })
      const out = await orig.call(this, row, check)
      if (fault.kind === 'journal-reserve-after') hit({ stage: out?.stage ?? null, memoryId: out?.memoryId ?? null, pointerId: out?.pointerId ?? null })
      return out
    }
  }
  if (fault.kind?.startsWith('journal-advance')) {
    const orig = AttachmentJournal.prototype.advance
    if (typeof orig !== 'function') throw new Error('AttachmentJournal.prototype.advance missing')
    AttachmentJournal.prototype.advance = async function (row, stage, receipt, check) {
      const stageBefore = row?.stage ?? null
      if (fault.kind === 'journal-advance-before' && stage === fault.stage) hit({ stageBefore, next: stage, memoryId: row?.memoryId ?? null, pointerId: row?.pointerId ?? null })
      const out = await orig.call(this, row, stage, receipt, check)
      if (fault.kind === 'journal-advance-after' && stage === fault.stage) hit({ stageBefore, next: stage, stageAfter: out?.stage ?? null, memoryId: out?.memoryId ?? row?.memoryId ?? null, pointerId: out?.pointerId ?? row?.pointerId ?? null })
      return out
    }
  }
  if (fault.kind?.startsWith('memory-rename')) {
    const orig = fsp.rename
    fsp.rename = async function (from, to) {
      const isMemory = typeof to === 'string' && path.resolve(to) === path.resolve(memoryFile)
      if (isMemory && fault.kind === 'memory-rename-before') hit({ from: path.basename(String(from)), to: path.basename(String(to)) })
      const out = await orig.apply(this, arguments)
      if (isMemory && fault.kind === 'memory-rename-after') hit({ from: path.basename(String(from)), to: path.basename(String(to)) })
      return out
    }
  }
  if (fault.kind?.startsWith('guard-rename-')) {
    const { syncBuiltinESMExports } = await import('node:module')
    const original = fs.renameSync
    fs.renameSync = function (from, to) {
      const guard = path.resolve(String(to)) === path.resolve(attachmentFileFor(memoryFile)+'.guard')
      if (guard && fault.kind === 'guard-rename-before') hit({published:false})
      const out = original.apply(this, arguments)
      if (guard && fault.kind === 'guard-rename-after') hit({published:true})
      return out
    }
    syncBuiltinESMExports()
  }
  if (fault.kind === 'publication-intent') {
    const orig = AttachmentJournal.prototype.preparePublication
    AttachmentJournal.prototype.preparePublication = function (...args) {
      const out = orig.apply(this, args)
      if (out.stage === 'publishing') hit({ pointerId: out.receipt.pointerId, memoryId: out.memoryId })
      return out
    }
  }
  if (fault.kind === 'pointer-attach-after') {
    const orig = PointerStore.prototype.attach
    if (typeof orig !== 'function') throw new Error('PointerStore.prototype.attach missing')
    PointerStore.prototype.attach = async function (args, actor, view, mode, expectedPointerId) {
      const out = await orig.apply(this, arguments)
      if (mode === 'commit' && out?.ok === true) hit({ mode, stageAfter: 'pointer-commit-returned', pointerId: out.pointerId ?? null, rev: out.rev ?? null, seq: out.seq ?? null, keyRev: out.keyRev ?? null })
      return out
    }
  }
  if (fault.kind?.startsWith('sqlite-commit')) {
    const { DatabaseSync } = await import('node:sqlite')
    const origExec = DatabaseSync.prototype.exec
    const ptrFile = path.resolve(pointerFileFor(memoryFile))
    const logFile = path.resolve(taskLogFileFor(memoryFile))
    const attachFile = path.resolve(attachmentFileFor(memoryFile))
    // Only the WRITE transaction's COMMIT is an attach commit point: probes also call
    // exec('COMMIT') to end their read-only transaction and must never be mistaken for it.
    const writing = new WeakSet()
    DatabaseSync.prototype.exec = function (sql, ...rest) {
      const text = typeof sql === 'string' ? sql.trim() : ''
      if (/\bBEGIN\s+IMMEDIATE\b/iu.test(text)) writing.add(this)
      let match = false
      let label = null
      if (writing.has(this) && /^(COMMIT|END)(\s|;|$)/iu.test(text)) {
        let loc = ''
        try { loc = String(this.location() ?? '') } catch {}
        if (loc) {
          const resolved = path.resolve(loc)
          const staging = path.basename(resolved).startsWith('.mnemos-ref-')
          if (fault.db === 'pointer') { match = resolved === ptrFile || staging; label = match ? 'pointer' : null }
          else if (fault.db === 'log') { match = resolved === logFile; label = match ? 'log' : null }
          else if (fault.db === 'attachment') { match = resolved === attachFile; label = match ? 'attachment' : null }
          else { match = true; label = path.basename(resolved) }
        }
      }
      if (match && fault.kind === 'sqlite-commit-before') hit({ sql: text.slice(0, 48), file: label })
      const out = origExec.call(this, sql, ...rest)
      if (writing.has(this) && /^(COMMIT|ROLLBACK|END)(\s|;|$)/iu.test(text)) writing.delete(this)
      if (match && fault.kind === 'sqlite-commit-after') hit({ sql: text.slice(0, 48), file: label })
      return out
    }
  }
} catch (error) {
  emit({ event: 'error', stage: 'patch', message: String(error && error.stack || error) })
  process.exit(3)
}

// ── 运行一次真实的带 attach remember ─────────────────────────────────────────
try {
  const store = new MemoryStore(memoryFile, {
    lockStaleMs: job.lockStaleMs ?? 60,
    lockRetries: job.lockRetries ?? 24,
    lockBackoffMs: job.lockBackoffMs ?? [10, 20, 30, 40, 50],
    ...(job.maxTombstones !== undefined ? { maxTombstones: job.maxTombstones } : {}),
  })
  const pointers = new PointerStore(memoryFile, { busyMs: job.pointerBusyMs ?? 3000 })
  const service = new AttachmentStore(store, pointers)
  if (job.gateFile) { emit({ event: 'ready' }); while (!fs.existsSync(job.gateFile)) await sleep(2) }
  const result = await service.remember(job.args, job.actor)
  emit({ event: 'result', result: result ?? null })
  if (job.resultFile) fs.writeFileSync(job.resultFile, JSON.stringify(result ?? null))
  process.exitCode = 0
} catch (error) {
  emit({ event: 'threw', error: String(error && error.stack || error) })
  process.exitCode = 4
}
