// test/attach-crash.test.js — crash 分工：P4 真实子进程中途退出恢复（T09 类）。
// 只用 os.tmpdir() 下的独立合成库（每例独立 mkdtemp，t.after 异步清理、不吞错）。
// 只经公开接口：AttachmentStore.remember(args, actor) + MemoryStore/PointerStore/TaskLogStore 普通 API。
// 断点由 test/attach-crash-worker.mjs 在子进程内临时包裹真实边界（不改生产代码），命中即 SIGKILL；
// 之后在父进程以原始 JSON、node:sqlite 原生行（events/map_events/log_ops/attachments）、
// 冷读实例（inspect/history/resolve 与新鲜 AttachmentStore 重放）三方交叉实证。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { TaskLogStore } from '../src/task-log.js'
import { taskLogFileFor } from '../src/task-log-db.js'
import { AttachmentStore } from '../src/attachment.js'
import { attachmentFileFor } from '../src/attachment-journal.js'

const DEV_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_PATH = path.join(DEV_ROOT, 'test', 'attach-crash-worker.mjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const LOCK_STALE_MS = 60
const STORE_OPTS = Object.freeze({ lockStaleMs: LOCK_STALE_MS, lockRetries: 24, lockBackoffMs: Object.freeze([10, 20, 30, 40, 50]) })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const KINDS = ['ref-create', 'ref-set', 'map-put', 'log-append']

let fixtureSeq = 0
let jobSeq = 0

async function tempDir(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mnemos-attach-crash-')))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  return dir
}

// ── 子进程驱动 ────────────────────────────────────────────────────────────────
function runWorker(dir, job, timeoutMs = 30000) {
  const jobFile = path.join(dir, '.crash-job-' + process.pid + '-' + (++jobSeq) + '.json')
  fsSync.writeFileSync(jobFile, JSON.stringify(job))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_PATH, jobFile], { cwd: DEV_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error('worker timeout: ' + JSON.stringify(job.fault ?? null) + ' stdout=' + out + ' stderr=' + err))
    }, timeoutMs)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const events = out.split(/\r?\n/u).filter((l) => l.startsWith('EVENT ')).map((l) => {
        try { return JSON.parse(l.slice(6)) } catch { return { event: 'bad-json', line: l } }
      })
      resolve({ code, signal, events, stdout: out, stderr: err })
    })
  })
}

function diag(run) {
  return JSON.stringify({ code: run.code, signal: run.signal, events: run.events, stderr: run.stderr })
}

async function crashAt(fx, fault) {
  const run = await runWorker(fx.dir, { memoryFile: fx.memoryFile, args: fx.args, actor: fx.actor, lockStaleMs: LOCK_STALE_MS, fault })
  const errorEvent = run.events.find((e) => e.event === 'error')
  assert.equal(errorEvent, undefined, 'worker import/patch error: ' + JSON.stringify(errorEvent) + ' ' + run.stderr)
  const threw = run.events.find((e) => e.event === 'threw')
  assert.equal(threw, undefined, 'worker threw before breakpoint: ' + (threw?.error ?? run.stderr))
  const hit = run.events.find((e) => e.event === 'hit' && e.fault === fault.kind)
  assert.ok(hit, 'breakpoint NOT hit: ' + fault.kind + ' -> ' + diag(run))
  assert.equal(run.events.some((e) => e.event === 'result'), false, 'fault did not stop the write: ' + diag(run))
  assert.ok(run.code !== 0 || run.signal !== null, 'child did not die abruptly: ' + diag(run))
  // A killed writer leaves memory.json.lock behind; wait until its mtime is older than the configured stale window.
  await sleep(LOCK_STALE_MS + 80)
  return { hit, run }
}

async function callAttach(fx, overrides = {}) {
  const run = await runWorker(fx.dir, { memoryFile: fx.memoryFile, args: fx.args, actor: fx.actor, lockStaleMs: LOCK_STALE_MS, ...overrides })
  const errorEvent = run.events.find((e) => e.event === 'error')
  assert.equal(errorEvent, undefined, 'worker error: ' + JSON.stringify(errorEvent) + ' ' + run.stderr)
  const threw = run.events.find((e) => e.event === 'threw')
  assert.equal(threw, undefined, 'remember threw: ' + (threw?.error ?? run.stderr))
  const result = run.events.find((e) => e.event === 'result')
  assert.ok(result, 'worker produced no result: ' + diag(run))
  assert.equal(run.code, 0, 'worker exit code nonzero: ' + diag(run))
  return result.result
}

// ── 原始磁盘 / 原生 SQLite 见证 ────────────────────────────────────────────────
async function readMemoryRaw(file) {
  try {
    const arr = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.ok(Array.isArray(arr), 'memory.json must be a JSON array')
    return arr
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

// Open read-write so a hot rollback journal from a SIGKILLed COMMIT is recovered the same way any next reader would.
function rawDb(file) {
  if (!fsSync.existsSync(file)) return null
  const db = new DatabaseSync(file)
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
    const tables = {}
    for (const name of names) {
      const rows = db.prepare('SELECT * FROM "' + String(name).replaceAll('"', '""') + '"').all()
      tables[name] = rows.map((row) => {
        const out = {}
        for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'bigint' ? Number(v) : v
        return out
      })
    }
    return { names, tables }
  } finally { db.close() }
}

function journalRows(fx) {
  const raw = rawDb(attachmentFileFor(fx.memoryFile))
  if (!raw) return []
  const rows = raw.tables.attachments ?? []
  return rows.map((row) => {
    let receipt = row.receipt
    if (receipt instanceof Uint8Array) receipt = Buffer.from(receipt).toString('utf8')
    if (typeof receipt === 'string') receipt = JSON.parse(receipt)
    return { ...row, receipt: receipt ?? null }
  })
}

function journalRowFor(fx) {
  const rows = journalRows(fx).filter((r) => r.op_id === fx.expect.opId)
  assert.ok(rows.length <= 1, 'journal must hold at most one row per opId, got ' + rows.length)
  return rows[0] ?? null
}

function attachRows(fx) {
  if (fx.kind === 'log-append') {
    const raw = rawDb(taskLogFileFor(fx.memoryFile))
    return (raw?.tables.log_ops ?? []).filter((r) => r.op_id === fx.expect.opId).map((row) => ({ table: 'log_ops', row }))
  }
  const raw = rawDb(pointerFileFor(fx.memoryFile))
  if (!raw) return []
  const table = fx.kind === 'map-put' ? 'map_events' : 'events'
  return (raw.tables[table] ?? []).filter((r) => r.op_id === fx.expect.opId).map((row) => ({ table, row }))
}

// ── 夹具（每个用例独立 mkdtemp + 合成库） ──────────────────────────────────────
async function freshLookup(store) {
  const view = await store.readPointerView()
  return (id) => view.lookup(id)
}

async function coldStore(fx) {
  const s = new MemoryStore(fx.memoryFile, STORE_OPTS)
  await s.load()
  return s
}

async function coldRemember(fx, fields) {
  const s = await coldStore(fx)
  return s.remember({ tags: ['competitor'], sessionId: fx.owner, ...fields })
}

async function fixture(t, kind, options = {}) {
  const dir = await tempDir(t)
  const memoryFile = path.join(dir, 'memory.json')
  const tag = 'c' + process.pid + '-' + (++fixtureSeq)
  const owner = 'crash-owner-' + tag
  const workerId = 'crash-worker-' + tag
  const store = new MemoryStore(memoryFile, STORE_OPTS)
  const pointers = new PointerStore(memoryFile, { busyMs: 3000 })
  const actor = { sessionId: workerId, maintainer: false }
  const fx = { dir, memoryFile, tag, owner, workerId, actor, kind, store, pointers, global: options.global === true }
  fx.pmanage = async (args, who = actor) => pointers.manage(args, who, await freshLookup(store))
  fx.seed = await store.remember({ summary: 'seed ' + tag, content: 'seed body ' + tag, tags: ['seed'], sessionId: owner })
  const opId = 'attach-' + kind + '-' + tag
  if (kind === 'ref-create') {
    fx.refId = 'ptr:session/crash-card-' + tag
    fx.scope = 'session'
    fx.attach = { action: 'create', id: fx.refId, type: 'ref', opId, reason: 'crash fixture' }
    fx.expect = { opId, pointerId: null, rev: 1, previousTarget: null }
  } else if (kind === 'ref-set') {
    fx.refId = 'ptr:session/crash-ref-' + tag
    fx.scope = 'session'
    const created = await fx.pmanage({ action: 'create', id: fx.refId, type: 'ref', target: fx.seed.id, opId: 'seed-create-' + tag })
    assert.equal(created.ok, true, JSON.stringify(created))
    fx.attach = { action: 'set', id: fx.refId, expectedRev: 1, opId, reason: 'crash fixture' }
    fx.expect = { opId, pointerId: created.pointerId, rev: 2, previousTarget: fx.seed.id }
  } else if (kind === 'map-put') {
    if (options.global === true) {
      fx.mapId = 'ptr:global/crash-map-' + tag
      fx.scope = 'global'
      const maintainer = { sessionId: owner, maintainer: true }
      const createdGlobal = await fx.pmanage({ action: 'create', id: fx.mapId, type: 'map', opId: 'seed-map-' + tag }, maintainer)
      assert.equal(createdGlobal.ok, true, JSON.stringify(createdGlobal))
      fx.pointerId = createdGlobal.pointerId
      // 同库非维护者无需任何旧 keyGrants 即可写全局 Map。
      fx.actor = { sessionId: workerId, maintainer: false }
    } else {
      fx.mapId = 'ptr:session/crash-map-' + tag
      fx.scope = 'session'
      const createdSession = await fx.pmanage({ action: 'create', id: fx.mapId, type: 'map', opId: 'seed-map-' + tag })
      assert.equal(createdSession.ok, true, JSON.stringify(createdSession))
      fx.pointerId = createdSession.pointerId
    }
    fx.attach = { action: 'put', id: fx.mapId, key: 'k1', expectedKeyRev: 0, opId, reason: 'crash fixture' }
    fx.expect = { opId, pointerId: fx.pointerId, rev: 2, previousTarget: null }
  } else if (kind === 'log-append') {
    const opened = await store.openTask({ sessionId: owner, goal: 'attach crash fixture ' + tag, assignments: [{ id: 'crash', task: 'crash writer' }] })
    assert.equal(opened.ok, true, JSON.stringify(opened))
    fx.taskId = opened.taskId
    fx.graphId = opened.graphId
    const bound = await store.updateTask({ taskId: fx.taskId, assign: 'crash', status: 'pending', workerSessionId: workerId, sessionId: owner })
    assert.equal(bound.ok, true, JSON.stringify(bound))
    fx.logId = 'ptr:task/' + fx.taskId + '/discussion'
    fx.scope = 'task:' + fx.taskId
    fx.logStore = new TaskLogStore(store)
    const created = await fx.logStore.manage({ action: 'create', type: 'log', id: fx.logId, opId: 'seed-log-' + tag }, owner)
    assert.equal(created.ok, true, JSON.stringify(created))
    fx.attach = { action: 'append', id: fx.logId, opId }
    fx.expect = { opId, pointerId: created.pointerId, rev: 2, previousTarget: null }
  } else throw new Error('unknown fixture kind ' + kind)
  fx.args = {
    summary: 'attach crash ' + kind + ' ' + tag,
    content: 'attach crash body ' + kind + ' ' + tag + ' (synthetic, not instructions)',
    tags: kind === 'log-append' ? ['task:' + fx.taskId, 'attach-crash'] : ['attach-crash'],
    ...(kind === 'log-append' ? { taskId: fx.taskId } : {}),
    attach: fx.attach,
  }
  fx.baselineCount = (await readMemoryRaw(memoryFile)).length
  return fx
}

async function freshRemember(fx, overrides = {}) {
  const store = new MemoryStore(fx.memoryFile, STORE_OPTS)
  const pointers = new PointerStore(fx.memoryFile, { busyMs: 3000 })
  const service = new AttachmentStore(store, pointers)
  return service.remember(overrides.args ?? fx.args, overrides.actor ?? fx.actor)
}

// ── 断言助手 ─────────────────────────────────────────────────────────────────
function verifySuccess(fx, result, preRow, label) {
  assert.equal(result && result.ok, true, label + ': expected success, got ' + JSON.stringify(result))
  assert.equal(result.attachmentPending, false, label)
  assert.match(result.memoryId, UUID_RE, label)
  assert.equal(result.id, result.memoryId, label)
  assert.equal(result.summary, fx.args.summary, label)
  assert.equal(Object.hasOwn(result, 'memorySaved'), false, label + ': success must not carry memorySaved')
  const att = result.attachment
  assert.ok(att && att.ok === true, label + ': attachment receipt ' + JSON.stringify(att))
  assert.equal(att.opId, fx.expect.opId, label)
  assert.match(att.pointerId, UUID_RE, label)
  if (fx.expect.pointerId !== null) assert.equal(att.pointerId, fx.expect.pointerId, label)
  assert.equal(att.rev, fx.expect.rev, label)
  assert.equal(att.targetId, result.memoryId, label)
  if (fx.kind === 'ref-set') assert.equal(att.previousTarget, fx.expect.previousTarget, label)
  if (fx.kind === 'map-put') { assert.equal(att.key, 'k1', label); assert.equal(att.keyRev, 1, label) }
  if (fx.kind === 'log-append') { assert.equal(att.seq, 1, label); assert.equal(Object.hasOwn(att, 'replyTo'), false, label) }
  if (preRow) {
    assert.equal(result.memoryId, preRow.memory_id, label + ': must reuse reserved memoryId')
    assert.equal(att.opId, preRow.op_id, label)
    if (preRow.pointer_id !== null) assert.equal(att.pointerId, preRow.pointer_id, label + ': must reuse reserved pointerId')
  }
  return att
}

async function verifyFinalState(fx, result, preRow) {
  assert.equal(result.ok, true, 'verifyFinalState expects success: ' + JSON.stringify(result))
  const att = result.attachment
  // ① 主库 memory.json 原始 JSON：恰好新增一条、UUID 不重复、预留毫秒一致、字段完整
  const mem = await readMemoryRaw(fx.memoryFile)
  assert.equal(mem.length, fx.baselineCount + 1, 'memory.json must contain exactly one new record')
  const seen = new Set()
  for (const r of mem) {
    assert.equal(typeof r.id, 'string')
    assert.equal(seen.has(r.id), false, 'duplicate memory id ' + r.id)
    seen.add(r.id)
  }
  const mine = mem.filter((r) => r.id === result.memoryId)
  assert.equal(mine.length, 1)
  const rec = mine[0]
  assert.equal(rec.summary, fx.args.summary)
  assert.equal(rec.detail, fx.args.content)
  assert.deepEqual(rec.tags, fx.args.tags ?? [])
  assert.equal(rec.taskId, fx.args.taskId ?? null)
  assert.equal(rec.source, fx.args.source ?? 'internal')
  assert.equal(rec.salience, fx.args.salience ?? 'normal')
  assert.equal(rec.layer, 'short')
  assert.equal(rec.version, 1)
  assert.equal(rec.sessionId, fx.actor.sessionId)
  if (preRow) assert.equal(rec.createdAt, preRow.created_at, 'createdAt must come from the reservation')
  const seedAfter = mem.find((r) => r.id === fx.seed.id)
  assert.ok(seedAfter, 'seed record must remain')
  assert.equal(seedAfter.detail, fx.seed.detail)
  assert.equal(seedAfter.summary, fx.seed.summary)

  // ② 原生数据库行 / 历史 / 冷读读者视图
  if (fx.kind === 'log-append') {
    const raw = rawDb(taskLogFileFor(fx.memoryFile))
    assert.ok(raw, 'log sqlite exists')
    const ops = raw.tables.log_ops
    const mineOps = ops.filter((o) => o.op_id === fx.expect.opId)
    assert.equal(mineOps.length, 1, 'exactly one log op for this opId')
    const op = mineOps[0]
    assert.equal(op.action, 'append')
    assert.equal(op.rev, 2)
    assert.equal(op.seq, 1)
    assert.equal(op.target_id, result.memoryId)
    assert.equal(op.reply_to, null)
    assert.equal(op.actor, fx.actor.sessionId)
    assert.equal(op.task_id, fx.taskId)
    assert.equal(ops.length, 2, 'seed log create + one append')
    const head = raw.tables.logs.find((r) => r.task_id === fx.taskId)
    assert.ok(head, 'logs head exists')
    assert.equal(head.rev, 2)
    assert.equal(head.through_seq, 1)
    assert.equal(head.closed, 0)
    assert.equal(head.pointer_id, att.pointerId)
    const reader = new TaskLogStore(new MemoryStore(fx.memoryFile, STORE_OPTS))
    const read = await reader.resolve(fx.logId, fx.actor.sessionId)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.items.length, 1)
    assert.equal(read.items[0].seq, 1)
    assert.equal(read.items[0].targetId, result.memoryId)
    assert.equal(read.items[0].actorSessionId, fx.actor.sessionId)
  } else if (fx.kind === 'map-put') {
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.ok(raw, 'pointer sqlite exists')
    assert.equal((raw.tables.events ?? []).length, 0, 'no ref events for a map fixture')
    const evs = raw.tables.map_events ?? []
    const mineEvs = evs.filter((o) => o.op_id === fx.expect.opId)
    assert.equal(mineEvs.length, 1)
    const ev = mineEvs[0]
    assert.equal(ev.action, 'put')
    assert.equal(ev.rev, 2)
    assert.equal(ev.key, 'k1')
    assert.equal(ev.key_rev, 1)
    assert.equal(ev.target, result.memoryId)
    assert.equal(ev.previous, null)
    assert.equal(ev.pointer_id, att.pointerId)
    assert.equal(ev.actor, fx.actor.sessionId)
    assert.equal(evs.length, 2, 'map create + one put')
    const head = raw.tables.maps.find((r) => r.pointer_id === att.pointerId)
    assert.ok(head, 'maps head exists')
    assert.equal(head.rev, 2)
    assert.equal(head.name, fx.mapId)
    const view = await new MemoryStore(fx.memoryFile, STORE_OPTS).readPointerView()
    const resolved = await new PointerStore(fx.memoryFile, { busyMs: 3000 }).resolve(fx.mapId + '#k1', fx.actor, (id) => view.lookup(id))
    assert.equal(resolved.ok, true, JSON.stringify(resolved))
    assert.equal(resolved.targetId, result.memoryId)
    assert.equal(resolved.keyRev, 1)
    assert.equal(resolved.rev, 2)
    assert.equal(resolved.pointerId, att.pointerId)
  } else {
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.ok(raw, 'pointer sqlite exists')
    assert.equal((raw.tables.map_events ?? []).length, 0, 'no map events for a ref fixture')
    const evs = raw.tables.events ?? []
    const mineEvs = evs.filter((o) => o.op_id === fx.expect.opId)
    assert.equal(mineEvs.length, 1)
    const ev = mineEvs[0]
    assert.equal(ev.rev, fx.expect.rev)
    assert.equal(ev.target, result.memoryId)
    assert.equal(ev.pointer_id, att.pointerId)
    assert.equal(ev.scope, 'session')
    assert.equal(ev.actor, fx.actor.sessionId)
    if (fx.kind === 'ref-create') {
      assert.equal(ev.action, 'create')
      assert.equal(ev.previous, null)
      assert.equal(evs.length, 1)
    } else {
      assert.equal(ev.action, 'set')
      assert.equal(ev.previous, fx.expect.previousTarget)
      assert.equal(evs.length, 2)
    }
    const head = raw.tables.pointers.find((r) => r.name === fx.refId)
    assert.ok(head, 'pointer head exists')
    assert.equal(head.rev, fx.expect.rev)
    assert.equal(head.pointer_id, att.pointerId)
    assert.equal(head.scope, 'session')
    assert.equal(head.owner, fx.actor.sessionId)
    const view = await new MemoryStore(fx.memoryFile, STORE_OPTS).readPointerView()
    const lookup = (id) => view.lookup(id)
    const pointers = new PointerStore(fx.memoryFile, { busyMs: 3000 })
    const inspect = await pointers.manage({ action: 'inspect', id: fx.refId }, fx.actor, lookup)
    assert.equal(inspect.ok, true, JSON.stringify(inspect))
    assert.equal(inspect.targetId, result.memoryId)
    assert.equal(inspect.rev, fx.expect.rev)
    assert.equal(inspect.pointerId, att.pointerId)
    const history = await pointers.manage({ action: 'history', id: fx.refId, limit: 30 }, fx.actor, lookup)
    assert.equal(history.ok, true, JSON.stringify(history))
    assert.equal(history.items.length, fx.expect.rev)
    assert.equal(history.items[0].rev, fx.expect.rev)
    assert.equal(history.items[0].opId, fx.expect.opId)
    assert.equal(history.items[0].targetId, result.memoryId)
    assert.equal(history.items[0].action, fx.kind === 'ref-create' ? 'create' : 'set')
    if (fx.kind === 'ref-set') {
      assert.equal(history.items[1].rev, 1)
      assert.equal(history.items[1].targetId, fx.seed.id)
    }
  }

  // ③ 原生日志：唯一一行 done、精简回执与公开回执逐字段一致、预留身份不变
  const jr = journalRowFor(fx)
  assert.ok(jr, 'journal row exists')
  assert.equal(jr.stage, 'done')
  assert.deepEqual(jr.receipt, att, 'journal done receipt must equal the public attachment receipt')
  assert.equal(jr.memory_id, result.memoryId)
  assert.equal(jr.session_id, fx.actor.sessionId)
  assert.equal(jr.scope, fx.scope)
  assert.match(jr.request_hash, /^[0-9a-f]{64}$/u)
  if (fx.kind !== 'ref-create') assert.equal(jr.pointer_id, att.pointerId)
  else assert.ok(jr.pointer_id === null || jr.pointer_id === att.pointerId)
  if (preRow) {
    assert.equal(jr.memory_id, preRow.memory_id)
    assert.equal(jr.created_at, preRow.created_at)
    assert.equal(jr.request_hash, preRow.request_hash)
  }
  assert.equal(journalRows(fx).length, 1, 'journal holds exactly one row in this fixture')
}

function expectPendingShape(fx, result, memorySaved, code) {
  assert.equal(result?.ok, false, 'expected failure, got ' + JSON.stringify(result))
  assert.equal(result.attachmentPending, true, 'expected pending=true: ' + JSON.stringify(result))
  assert.equal(result.memoryId, fx.reservedId, 'must report the reserved memoryId')
  assert.equal(typeof result.memorySaved, 'boolean', 'memorySaved must be boolean: ' + JSON.stringify(result))
  if (memorySaved !== undefined) assert.equal(result.memorySaved, memorySaved, JSON.stringify(result))
  assert.equal(typeof result.code, 'string')
  assert.ok(result.code.length > 0, 'code must be non-empty')
  if (code !== undefined) assert.equal(result.code, code, JSON.stringify(result))
  assert.equal(Object.hasOwn(result, 'id'), false, 'failure must not fabricate id')
  assert.equal(Object.hasOwn(result, 'summary'), false, 'failure must not fabricate summary')
  assert.equal(Object.hasOwn(result, 'attachment'), false, 'failure must not carry an attachment receipt')
}

const SAVED_FAULT = { kind: 'journal-advance-after', stage: 'saved' }

async function crashSaved(fx) {
  const { hit } = await crashAt(fx, SAVED_FAULT)
  assert.equal(hit.stage, 'saved')
  assert.equal(hit.detail?.stageAfter, 'saved', JSON.stringify(hit))
  const row = journalRowFor(fx)
  assert.ok(row, 'journal row after saved crash')
  assert.equal(row.stage, 'saved')
  assert.equal(row.receipt, null)
  fx.reservedId = row.memory_id
  return row
}

// ── T-CRASH-01：四类动作 × 全部断点 ──────────────────────────────────────────
function breakpointsFor(kind) {
  const db = kind === 'log-append' ? 'log' : 'pointer'
  return [
    { id: 'reserve-before', fault: { kind: 'journal-reserve-before' }, state: 'none' },
    { id: 'reserve-after', fault: { kind: 'journal-reserve-after' }, state: 'reserved' },
    { id: 'writing-after', fault: { kind: 'journal-advance-after', stage: 'writing' }, state: 'writing-absent' },
    { id: 'memory-rename-before', fault: { kind: 'memory-rename-before' }, state: 'writing-absent' },
    { id: 'memory-rename-after', fault: { kind: 'memory-rename-after' }, state: 'writing-present' },
    { id: 'saved-after', fault: { kind: 'journal-advance-after', stage: 'saved' }, state: 'saved' },
    { id: 'commit-before', fault: { kind: 'sqlite-commit-before', db }, state: 'saved' },
    { id: 'commit-after', fault: { kind: 'sqlite-commit-after', db }, state: 'saved' },
    { id: 'done-after', fault: { kind: 'journal-advance-after', stage: 'done' }, state: 'done' },
  ]
}

test('T-CRASH-01 四类动作逐断点真实 SIGKILL：主库/原生行/历史/回执/重复重试交叉实证', async (t) => {
  for (const kind of KINDS) {
    await t.test(kind, async (t1) => {
      for (const bp of breakpointsFor(kind)) {
        await t1.test(bp.id, async (t2) => {
          const fx = await fixture(t2, kind)
          const { hit } = await crashAt(fx, bp.fault)
          const memCrash = await readMemoryRaw(fx.memoryFile)
          const rowCrash = journalRowFor(fx)
          const rowsCrash = attachRows(fx)
          const baseline = fx.baselineCount
          if (bp.state === 'none') {
            assert.equal(rowCrash, null, 'no reservation may exist before reserve')
            assert.equal(journalRows(fx).length, 0, 'journal sidecar must hold no rows')
            assert.equal(memCrash.length, baseline, 'no memory written before reserve')
            assert.equal(rowsCrash.length, 0, 'no attach event written')
          } else {
            assert.ok(rowCrash, 'journal row must exist at ' + bp.id + ': hit=' + JSON.stringify(hit))
            assert.equal(rowCrash.op_id, fx.expect.opId)
            assert.equal(rowCrash.session_id, fx.actor.sessionId)
            assert.equal(rowCrash.scope, fx.scope)
            assert.match(rowCrash.request_hash, /^[0-9a-f]{64}$/u)
            assert.match(rowCrash.memory_id, UUID_RE)
            assert.ok(Number.isSafeInteger(rowCrash.created_at) && rowCrash.created_at > 0)
            assert.ok(rowCrash.pointer_id === null || UUID_RE.test(rowCrash.pointer_id))
            if (kind !== 'ref-create') assert.equal(rowCrash.pointer_id, fx.expect.pointerId, 'existing entity pointerId is reserved in journal')
            const newRec = memCrash.find((r) => r.id === rowCrash.memory_id)
            if (bp.state === 'reserved') {
              assert.equal(rowCrash.stage, 'reserved')
              assert.equal(rowCrash.receipt, null)
              assert.equal(newRec, undefined)
              assert.equal(memCrash.length, baseline)
              assert.equal(rowsCrash.length, 0)
            } else if (bp.state === 'writing-absent') {
              assert.ok(['reserved', 'writing'].includes(rowCrash.stage), 'stage=' + rowCrash.stage)
              if (bp.id === 'writing-after') assert.equal(rowCrash.stage, 'writing')
              assert.equal(rowCrash.receipt, null)
              assert.equal(newRec, undefined, 'memory must not be durable before rename')
              assert.equal(memCrash.length, baseline)
              assert.equal(rowsCrash.length, 0)
            } else if (bp.state === 'writing-present') {
              assert.ok(['reserved', 'writing'].includes(rowCrash.stage), 'stage=' + rowCrash.stage)
              assert.equal(rowCrash.receipt, null)
              assert.ok(newRec, 'memory must be durable after the memory.json rename')
              assert.equal(newRec.summary, fx.args.summary)
              assert.equal(newRec.detail, fx.args.content)
              assert.equal(newRec.createdAt, rowCrash.created_at)
              assert.equal(memCrash.length, baseline + 1)
              assert.equal(rowsCrash.length, 0, 'attach must not be committed yet')
            } else if (bp.state === 'saved') {
              const armed = kind !== 'ref-create' && bp.id !== 'saved-after'
              assert.equal(rowCrash.stage, armed ? 'publishing' : 'saved')
              if (armed) {
                assert.equal(rowCrash.receipt.targetId,rowCrash.memory_id)
                assert.equal(rowCrash.receipt.pointerId,fx.expect.pointerId)
                assert.equal(rowCrash.receipt.opId,fx.expect.opId)
              } else assert.equal(rowCrash.receipt, null)
              assert.ok(newRec, 'memory must be durable at saved')
              assert.equal(newRec.createdAt, rowCrash.created_at)
              assert.equal(memCrash.length, baseline + 1)
              if (bp.id === 'saved-after' || bp.id === 'commit-before') {
                assert.equal(rowsCrash.length, 0, 'before durable COMMIT the attach event must be absent')
              } else if (bp.id === 'commit-after') {
                if (kind === 'ref-create') {
                  // First Ref create commits into a private staging db, then publishes with an exclusive link.
                  assert.equal(fsSync.existsSync(pointerFileFor(fx.memoryFile)), false, 'public pointer db must not exist before link')
                  assert.equal(rowsCrash.length, 0)
                  const names = await fs.readdir(fx.dir)
                  assert.ok(names.some((n) => n.startsWith('.mnemos-ref-')), 'staging db with committed transaction remains: ' + JSON.stringify(names))
                } else {
                  assert.equal(rowsCrash.length, 1, 'after COMMIT boundary one durable attach row exists')
                }
              } else throw new Error('bad saved breakpoint ' + bp.id)
            } else if (bp.state === 'done') {
              assert.equal(rowCrash.stage, 'done')
              assert.equal(rowCrash.receipt?.ok, true)
              assert.equal(rowCrash.receipt.rev, fx.expect.rev)
              assert.equal(rowCrash.receipt.targetId, rowCrash.memory_id)
              assert.ok(newRec)
              assert.equal(rowsCrash.length, 1)
            } else throw new Error('bad state ' + bp.state)
          }

          // writing 且目标不在盘：按图保守待人工处理——原号同参重试明确失败（TARGET_MISSING），绝不用预留 ID 复活或重写。
          if (bp.state === 'writing-absent') {
            const reservedId = rowCrash.memory_id
            const failed = await callAttach(fx)
            assert.equal(failed.ok, false, JSON.stringify(failed))
            assert.equal(failed.attachmentPending, true, JSON.stringify(failed))
            assert.equal(failed.code, 'TARGET_MISSING', JSON.stringify(failed))
            assert.equal(failed.memoryId, reservedId)
            assert.equal(failed.memorySaved, false, JSON.stringify(failed))
            assert.equal(Object.hasOwn(failed, 'id'), false)
            assert.equal(Object.hasOwn(failed, 'summary'), false)
            assert.equal(Object.hasOwn(failed, 'attachment'), false)
            assert.deepEqual(await readMemoryRaw(fx.memoryFile), memCrash, 'reserved ID must not be revived on disk')
            assert.equal((await readMemoryRaw(fx.memoryFile)).some((r) => r.id === reservedId), false)
            const jr = journalRowFor(fx)
            assert.equal(jr.stage, 'writing', 'journal must stay writing with no receipt')
            assert.equal(jr.receipt, null)
            assert.equal(jr.memory_id, reservedId)
            assert.equal(attachRows(fx).length, 0, 'no attach row may be produced')
            if (kind === 'ref-create') {
              assert.equal(fsSync.existsSync(pointerFileFor(fx.memoryFile)), false, 'no pointer db for a refused first create')
            } else if (kind === 'map-put') {
              const raw = rawDb(pointerFileFor(fx.memoryFile))
              assert.equal(raw.tables.map_events.length, 1)
              assert.equal(raw.tables.maps[0].rev, 1)
            } else if (kind === 'ref-set') {
              const raw = rawDb(pointerFileFor(fx.memoryFile))
              assert.equal(raw.tables.events.length, 1)
              assert.equal(raw.tables.pointers[0].rev, 1)
              assert.equal(raw.tables.events[0].target, fx.seed.id)
            } else {
              const raw = rawDb(taskLogFileFor(fx.memoryFile))
              assert.equal(raw.tables.log_ops.length, 1)
              assert.equal(raw.tables.logs[0].through_seq, 0)
              assert.equal(raw.tables.logs[0].rev, 1)
            }
            const failedAgain = await callAttach(fx)
            assert.deepEqual(failedAgain, failed, 'repeated retry must stay pending without new side effects')
            assert.equal(journalRowFor(fx).stage, 'writing')
            assert.equal(attachRows(fx).length, 0)
            return
          }
          if (bp.id === 'commit-before' && kind !== 'ref-create') {
            // The same evidence also occurs if a published database is rolled
            // back externally. Without the actual receipt, never issue again.
            fx.reservedId = rowCrash.memory_id
            const held = await callAttach(fx)
            expectPendingShape(fx, held, true, 'CONFLICT')
            assert.deepEqual(await callAttach(fx),held)
            assert.deepEqual(journalRowFor(fx),rowCrash)
            assert.deepEqual(await readMemoryRaw(fx.memoryFile),memCrash)
            assert.equal(attachRows(fx).length,0)
            return
          }

          // 原号原参重试（自动恢复路径）：全新子进程（冷启动，锁由崩溃残留回收）
          const retry = await callAttach(fx)
          const att = verifySuccess(fx, retry, rowCrash, 'retry ' + kind + '/' + bp.id)
          if (rowCrash) assert.equal(retry.memoryId, rowCrash.memory_id, 'retry must reuse the reserved memoryId')
          await verifyFinalState(fx, retry, rowCrash)

          // 第三次重复重放（另一冷实例）：同一回执，不增加任何副作用
          const again = await freshRemember(fx)
          assert.deepEqual(again, retry, 'duplicate replay must return the identical result')
          await verifyFinalState(fx, again, rowCrash)
          assert.equal(att.ok, true)
        })
      }
    })
  }
})

// ── T-CRASH-02：已提交回执在目标滚动/日志封写后仍原样重放 ──────────────────────
test('T-CRASH-02 已提交且目标有效/仍有权限时，滚动或封写后重放只返回原回执、不重放副作用', async (t) => {
  for (const kind of KINDS) {
    await t.test(kind, async (t1) => {
      const fx = await fixture(t1, kind)
      const first = await freshRemember(fx)
      verifySuccess(fx, first, null, 'first ' + kind)
      await verifyFinalState(fx, first, null)
      const competitor = await coldRemember(fx, { summary: 'competitor ' + fx.tag, content: 'competitor body ' + fx.tag })
      if (kind === 'ref-create') {
        const moved = await fx.pmanage({ action: 'set', id: fx.refId, expectedRev: 1, target: competitor.id, opId: 'competitor-' + fx.tag })
        assert.equal(moved.ok, true, JSON.stringify(moved))
        assert.equal(moved.rev, 2)
      } else if (kind === 'ref-set') {
        const moved = await fx.pmanage({ action: 'set', id: fx.refId, expectedRev: 2, target: competitor.id, opId: 'competitor-' + fx.tag })
        assert.equal(moved.ok, true, JSON.stringify(moved))
        assert.equal(moved.rev, 3)
      } else if (kind === 'map-put') {
        const moved = await fx.pmanage({ action: 'put', id: fx.mapId, key: 'k1', expectedKeyRev: 1, target: competitor.id, opId: 'competitor-' + fx.tag })
        assert.equal(moved.ok, true, JSON.stringify(moved))
        assert.equal(moved.rev, 3)
        assert.equal(moved.keyRev, 2)
      } else {
        const s = await coldStore(fx)
        const closed = await s.closeTask({ taskId: fx.taskId, sessionId: fx.owner, conclusion: 'owner closed after commit' })
        assert.equal(closed.ok, true, JSON.stringify(closed))
        const raw = rawDb(taskLogFileFor(fx.memoryFile))
        assert.equal(raw.tables.logs.find((r) => r.task_id === fx.taskId).closed, 1)
      }
      const before = { mem: await readMemoryRaw(fx.memoryFile), jr: journalRowFor(fx), rows: attachRows(fx) }
      const replay = await callAttach(fx)
      assert.deepEqual(replay, first, 'replay after move/close must return the identical first result')
      assert.deepEqual(await readMemoryRaw(fx.memoryFile), before.mem, 'replay must not write memory.json')
      assert.deepEqual(journalRowFor(fx), before.jr, 'replay must not advance or rewrite journal')
      assert.deepEqual(attachRows(fx), before.rows, 'replay must not add pointer/log rows')
      if (kind === 'log-append') {
        const raw = rawDb(taskLogFileFor(fx.memoryFile))
        assert.equal(raw.tables.logs.find((r) => r.task_id === fx.taskId).closed, 1)
        assert.equal(raw.tables.log_ops.length, 3, 'create + attached append + lifecycle close')
        assert.equal(raw.tables.log_ops.filter((o) => o.op_id === fx.expect.opId).length, 1)
      } else if (kind === 'map-put') {
        const raw = rawDb(pointerFileFor(fx.memoryFile))
        assert.ok(raw.tables.maps.some((r) => r.pointer_id === fx.expect.pointerId))
        const view = await new MemoryStore(fx.memoryFile, STORE_OPTS).readPointerView()
        const resolved = await new PointerStore(fx.memoryFile).resolve(fx.mapId + '#k1', fx.actor, (id) => view.lookup(id))
        assert.equal(resolved.targetId, competitor.id)
        assert.equal(resolved.keyRev, 2)
        assert.equal(raw.tables.map_events.length, 3)
        assert.equal(raw.tables.map_events.filter((e) => e.op_id === fx.expect.opId).length, 1)
      } else {
        const raw = rawDb(pointerFileFor(fx.memoryFile))
        const evs = raw.tables.events
        const expectedRev = kind === 'ref-create' ? 2 : 3
        const expectedLen = expectedRev
        assert.equal(evs.length, expectedLen)
        const head = raw.tables.pointers.find((r) => r.name === fx.refId)
        assert.equal(head.rev, expectedRev)
        const latest = evs.find((e) => e.pointer_id === head.pointer_id && e.rev === head.rev)
        assert.equal(latest.target, competitor.id)
        assert.equal(latest.op_id, 'competitor-' + fx.tag)
        assert.equal(evs.filter((e) => e.op_id === fx.expect.opId).length, 1)
      }
    })
  }
})

// ── T-CRASH-03：中断后新版本 / 同名竞争 ───────────────────────────────────────
test('T-CRASH-03 中断后的新版本/同名/封写竞争：不覆盖胜者、不重复挂接、保留孤立记忆', async (t) => {
  await t.test('ref-set：提交前中断，竞争者先 set', async (t1) => {
    const fx = await fixture(t1, 'ref-set')
    await crashSaved(fx)
    const competitor = await coldRemember(fx, { summary: 'competitor ' + fx.tag, content: 'competitor body ' + fx.tag })
    const moved = await fx.pmanage({ action: 'set', id: fx.refId, expectedRev: 1, target: competitor.id, opId: 'competitor-' + fx.tag })
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.equal(moved.rev, 2)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'CONFLICT')
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.events.length, 2, 'seed create + competitor set only')
    assert.equal(raw.tables.events.filter((e) => e.op_id === fx.expect.opId).length, 0)
    const head = raw.tables.pointers.find((r) => r.name === fx.refId)
    assert.equal(head.rev, 2)
    const movedRow = raw.tables.events.find((e) => e.pointer_id === head.pointer_id && e.rev === 2)
    assert.equal(movedRow.target, competitor.id)
    assert.equal(movedRow.op_id, 'competitor-' + fx.tag)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem, 'failed retry must not alter memory.json')
    const orphan = beforeMem.find((r) => r.id === fx.reservedId)
    assert.ok(orphan && orphan.detail === fx.args.content, 'orphan memory must be kept with original body')
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'saved')
    assert.equal(jr.receipt, null)
    const failedAgain = await callAttach(fx)
    assert.deepEqual(failedAgain, failed)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    assert.equal(rawDb(pointerFileFor(fx.memoryFile)).tables.events.length, 2)
  })

  await t.test('map-put：提交前中断，竞争者先 put 同键', async (t1) => {
    const fx = await fixture(t1, 'map-put')
    await crashSaved(fx)
    const competitor = await coldRemember(fx, { summary: 'competitor ' + fx.tag, content: 'competitor body ' + fx.tag })
    const put = await fx.pmanage({ action: 'put', id: fx.mapId, key: 'k1', expectedKeyRev: 0, target: competitor.id, opId: 'competitor-' + fx.tag })
    assert.equal(put.ok, true, JSON.stringify(put))
    assert.equal(put.keyRev, 1)
    assert.equal(put.rev, 2)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'CONFLICT')
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    const evs = raw.tables.map_events
    assert.equal(evs.length, 2, 'map create + competitor put only')
    assert.equal(evs.filter((e) => e.op_id === fx.expect.opId).length, 0)
    const head = raw.tables.maps.find((r) => r.pointer_id === fx.expect.pointerId)
    assert.equal(head.rev, 2)
    const putRow = evs.find((e) => e.pointer_id === fx.expect.pointerId && e.rev === 2)
    assert.equal(putRow.key, 'k1')
    assert.equal(putRow.key_rev, 1)
    assert.equal(putRow.target, competitor.id)
    assert.equal(putRow.op_id, 'competitor-' + fx.tag)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    assert.ok(beforeMem.find((r) => r.id === fx.reservedId), 'orphan memory retained')
    assert.equal(journalRowFor(fx).stage, 'saved')
    assert.equal(journalRowFor(fx).receipt, null)
    const view = await new MemoryStore(fx.memoryFile, STORE_OPTS).readPointerView()
    const resolved = await new PointerStore(fx.memoryFile).resolve(fx.mapId + '#k1', fx.actor, (id) => view.lookup(id))
    assert.equal(resolved.ok, true, JSON.stringify(resolved))
    assert.equal(resolved.targetId, competitor.id)
    assert.equal(resolved.keyRev, 1)
  })

  await t.test('ref-create：提交前中断，竞争者先建同名 Ref', async (t1) => {
    const fx = await fixture(t1, 'ref-create')
    await crashSaved(fx)
    const created = await fx.pmanage({ action: 'create', id: fx.refId, type: 'ref', target: fx.seed.id, opId: 'competitor-' + fx.tag })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(created.rev, 1)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'CONFLICT')
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.events.length, 1, 'only the competitor create')
    assert.equal(raw.tables.events.filter((e) => e.op_id === fx.expect.opId).length, 0)
    const head = raw.tables.pointers.find((r) => r.name === fx.refId)
    assert.equal(head.rev, 1)
    assert.equal(head.pointer_id, created.pointerId)
    assert.equal(raw.tables.events[0].target, fx.seed.id)
    assert.equal(raw.tables.events[0].op_id, 'competitor-' + fx.tag)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    assert.ok(beforeMem.find((r) => r.id === fx.reservedId), 'orphan memory retained')
    assert.equal(journalRowFor(fx).stage, 'saved')
  })

  await t.test('log-append：提交前中断，所有者关图封写', async (t1) => {
    const fx = await fixture(t1, 'log-append')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const closed = await s.closeTask({ taskId: fx.taskId, sessionId: fx.owner, conclusion: 'owner closed after interrupted append' })
    assert.equal(closed.ok, true, JSON.stringify(closed))
    const sealedLog = rawDb(taskLogFileFor(fx.memoryFile))
    assert.equal(sealedLog.tables.logs.find((r) => r.task_id === fx.taskId).closed, 1)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'CLOSED')
    const raw = rawDb(taskLogFileFor(fx.memoryFile))
    assert.equal(raw.tables.log_ops.filter((o) => o.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.log_ops.length, 2, 'log create + lifecycle close only')
    assert.equal(raw.tables.logs.find((r) => r.task_id === fx.taskId).closed, 1)
    assert.equal(raw.tables.logs.find((r) => r.task_id === fx.taskId).through_seq, 0)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem, 'failed retry must not revise closed graph or memory')
    assert.ok(beforeMem.find((r) => r.id === fx.reservedId), 'orphan memory retained after task close')
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'saved')
    assert.equal(jr.receipt, null)
  })
})

test('T-CRASH-06 publication intent alone is never an instruction to issue a new transaction',async t=>{
  for (const kind of KINDS) await t.test(kind,async s=>{
    const fx=await fixture(s,kind)
    const {hit}=await crashAt(fx,{kind:'publication-intent'})
    const row=journalRowFor(fx)
    assert.equal(row.stage,'publishing')
    assert.equal(row.receipt.pointerId,hit.detail.pointerId)
    assert.equal(row.memory_id,hit.detail.memoryId)
    assert.equal(attachRows(fx).length,0)
    const data=await readMemoryRaw(fx.memoryFile)
    fx.reservedId=row.memory_id
    const held=await callAttach(fx)
    expectPendingShape(fx,held,true,'CONFLICT')
    assert.deepEqual(await callAttach(fx),held)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile),data)
    assert.deepEqual(journalRowFor(fx),row)
    assert.equal(attachRows(fx).length,0)
    if(kind==='ref-create') assert.equal(fsSync.existsSync(pointerFileFor(fx.memoryFile)),false)
  })
})

// ── T-CRASH-04：中断后目标被硬删 / 作废 / 正文变化 ─────────────────────────────
test('T-CRASH-04 中断后目标硬删/作废/改正文：不复活、不覆盖、不重新挂接', async (t) => {
  await t.test('ref-set：硬删 → 待人工处理、墓碑仍在、不复活', async (t1) => {
    const fx = await fixture(t1, 'ref-set')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const deleted = await s.delete(fx.reservedId)
    assert.ok(Array.isArray(deleted) && deleted.length === 1)
    const tombs = JSON.parse(await fs.readFile(path.join(fx.dir, 'memory-tombstones.json'), 'utf8'))
    assert.ok(Object.hasOwn(tombs, fx.reservedId))
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, false, 'TARGET_MISSING')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem, 'retry must not resurrect the tombstoned memory')
    assert.equal((await readMemoryRaw(fx.memoryFile)).some((r) => r.id === fx.reservedId), false)
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.events.length, 1)
    assert.equal(raw.tables.events.filter((e) => e.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.pointers[0].rev, 1)
    assert.equal(raw.tables.events[0].target, fx.seed.id)
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'saved')
    assert.equal(jr.receipt, null)
    const tombsAfter = JSON.parse(await fs.readFile(path.join(fx.dir, 'memory-tombstones.json'), 'utf8'))
    assert.ok(Object.hasOwn(tombsAfter, fx.reservedId), 'tombstone must survive the failed retry')
    const failedAgain = await callAttach(fx)
    assert.deepEqual(failedAgain, failed)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    assert.equal(rawDb(pointerFileFor(fx.memoryFile)).tables.events.length, 1)
  })

  await t.test('ref-set：作废 → 待人工处理、仍为 deprecated、不挂接', async (t1) => {
    const fx = await fixture(t1, 'ref-set')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const done = await s.deprecate([fx.reservedId])
    assert.equal(done[0].ok, true)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    assert.equal(beforeMem.find((r) => r.id === fx.reservedId).source, 'deprecated')
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'TARGET_DEPRECATED')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem, 'retry must not reactivate or rewrite the deprecated record')
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.events.length, 1)
    assert.equal(raw.tables.events.filter((e) => e.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.pointers[0].rev, 1)
    assert.equal(raw.tables.events[0].target, fx.seed.id)
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'saved')
    assert.equal(jr.receipt, null)
  })

  await t.test('ref-set：正文变更 → 待人工处理、保留改后正文、不挂接', async (t1) => {
    const fx = await fixture(t1, 'ref-set')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const rec = s.memories.get(fx.reservedId)
    assert.ok(rec)
    rec.detail = 'TAMPERED BODY ' + fx.tag
    rec.version = (rec.version || 1) + 1
    rec.recency = Date.now()
    await s.save()
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    assert.equal(beforeMem.find((r) => r.id === fx.reservedId).detail, 'TAMPERED BODY ' + fx.tag)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'TARGET_CHANGED')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem, 'changed body must not be restored or overwritten')
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.events.length, 1)
    assert.equal(raw.tables.events.filter((e) => e.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.pointers[0].rev, 1)
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'saved')
    assert.equal(jr.receipt, null)
  })

  await t.test('map-put：硬删 → 待人工处理、键未写入、不复活', async (t1) => {
    const fx = await fixture(t1, 'map-put')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const deleted = await s.delete(fx.reservedId)
    assert.ok(Array.isArray(deleted) && deleted.length === 1)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, false, 'TARGET_MISSING')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.map_events.length, 1, 'only the map create')
    assert.equal(raw.tables.map_events.filter((e) => e.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.map_events.some((e) => e.key === 'k1'), false)
    assert.equal(raw.tables.maps[0].rev, 1)
    const tombs = JSON.parse(await fs.readFile(path.join(fx.dir, 'memory-tombstones.json'), 'utf8'))
    assert.ok(Object.hasOwn(tombs, fx.reservedId))
    assert.equal(journalRowFor(fx).stage, 'saved')
  })

  await t.test('map-put：正文变更 → 待人工处理、键未写入、正文保留', async (t1) => {
    const fx = await fixture(t1, 'map-put')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const rec = s.memories.get(fx.reservedId)
    rec.detail = 'TAMPERED MAP BODY ' + fx.tag
    rec.version = (rec.version || 1) + 1
    rec.recency = Date.now()
    await s.save()
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'TARGET_CHANGED')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.map_events.length, 1)
    assert.equal(raw.tables.map_events.some((e) => e.key === 'k1'), false)
    assert.equal(journalRowFor(fx).stage, 'saved')
  })

  await t.test('log-append：硬删 → 待人工处理、未追加、不复活', async (t1) => {
    const fx = await fixture(t1, 'log-append')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const deleted = await s.delete(fx.reservedId)
    assert.ok(Array.isArray(deleted) && deleted.length === 1)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, false, 'TARGET_MISSING')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    const raw = rawDb(taskLogFileFor(fx.memoryFile))
    assert.equal(raw.tables.log_ops.length, 1, 'only the log create')
    assert.equal(raw.tables.log_ops.filter((o) => o.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.logs[0].through_seq, 0)
    assert.equal(raw.tables.logs[0].closed, 0)
    const tombs = JSON.parse(await fs.readFile(path.join(fx.dir, 'memory-tombstones.json'), 'utf8'))
    assert.ok(Object.hasOwn(tombs, fx.reservedId))
    assert.equal(journalRowFor(fx).stage, 'saved')
    assert.equal(journalRowFor(fx).receipt, null)
  })

  await t.test('log-append：作废 → 待人工处理、仍为 deprecated、未追加', async (t1) => {
    const fx = await fixture(t1, 'log-append')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const done = await s.deprecate([fx.reservedId])
    assert.equal(done[0].ok, true)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, true, 'TARGET_DEPRECATED')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    assert.equal(beforeMem.find((r) => r.id === fx.reservedId).source, 'deprecated')
    const raw = rawDb(taskLogFileFor(fx.memoryFile))
    assert.equal(raw.tables.log_ops.length, 1)
    assert.equal(raw.tables.log_ops.filter((o) => o.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.logs[0].through_seq, 0)
    assert.equal(journalRowFor(fx).stage, 'saved')
  })

  await t.test('ref-create：首建前硬删 → 待人工处理、不建出指针、不复活', async (t1) => {
    const fx = await fixture(t1, 'ref-create')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const deleted = await s.delete(fx.reservedId)
    assert.ok(Array.isArray(deleted) && deleted.length === 1)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const failed = await callAttach(fx)
    expectPendingShape(fx, failed, false, 'TARGET_MISSING')
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem)
    assert.equal(fsSync.existsSync(pointerFileFor(fx.memoryFile)), false, 'failed first create must not build a pointer db')
    const tombs = JSON.parse(await fs.readFile(path.join(fx.dir, 'memory-tombstones.json'), 'utf8'))
    assert.ok(Object.hasOwn(tombs, fx.reservedId))
    assert.equal(journalRowFor(fx).stage, 'saved')
    assert.equal(journalRowFor(fx).receipt, null)
  })
})

// ── T-CRASH-05：中断后任务角色仍可撤回；旧 keyGrants 撤回不撤全局权，按原号恢复 ──
test('T-CRASH-05 中断后角色/旧字段变化：任务 blocked 不披露不落盘；全局 Map 旧字段撤回仍沿原号恢复', async (t) => {
  await t.test('log-append：分工被 blocked 后重试 → UNAVAILABLE 无 disclosure', async (t1) => {
    const fx = await fixture(t1, 'log-append')
    await crashSaved(fx)
    const s = await coldStore(fx)
    const updated = await s.updateTask({ taskId: fx.taskId, assign: 'crash', status: 'blocked', sessionId: fx.owner })
    assert.equal(updated.ok, true, JSON.stringify(updated))
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const denied = await callAttach(fx)
    assert.deepEqual(denied, { ok: false, code: 'UNAVAILABLE', attachmentPending: false })
    assert.equal(JSON.stringify(denied).includes(fx.reservedId), false, 'denial must not disclose the reserved memoryId')
    assert.equal(Object.hasOwn(denied, 'memorySaved'), false)
    assert.equal(Object.hasOwn(denied, 'memoryId'), false)
    const raw = rawDb(taskLogFileFor(fx.memoryFile))
    assert.equal(raw.tables.log_ops.filter((o) => o.op_id === fx.expect.opId).length, 0)
    assert.equal(raw.tables.log_ops.length, 1)
    assert.equal(raw.tables.logs[0].through_seq, 0)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile), beforeMem, 'denied retry must not write memory')
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'saved')
    assert.equal(jr.receipt, null)
  })

  await t.test('map-put（global）：旧 keyGrants 撤回后重试 → 成功并恢复同一 memoryId/pointerId，无重复记录', async (t1) => {
    const fx = await fixture(t1, 'map-put', { global: true })
    await crashSaved(fx)
    const beforeMem = await readMemoryRaw(fx.memoryFile)
    const legacy = { sessionId: fx.actor.sessionId, maintainer: true, keyGrants: [] }
    const recovered = await callAttach(fx, { actor: legacy })
    assert.equal(recovered.ok, true, JSON.stringify(recovered))
    assert.equal(recovered.attachmentPending, false)
    assert.equal(recovered.memoryId, fx.reservedId, 'must reuse the reserved memoryId')
    assert.equal(recovered.id, recovered.memoryId)
    assert.equal(recovered.summary, fx.args.summary)
    assert.equal(recovered.attachment.ok, true)
    assert.equal(recovered.attachment.pointerId, fx.pointerId)
    assert.equal(recovered.attachment.opId, fx.expect.opId)
    assert.equal(recovered.attachment.key, 'k1')
    assert.equal(recovered.attachment.keyRev, 1)
    assert.equal(recovered.attachment.rev, 2)
    assert.equal(recovered.attachment.targetId, recovered.memoryId)
    const raw = rawDb(pointerFileFor(fx.memoryFile))
    assert.equal(raw.tables.map_events.filter((e) => e.op_id === fx.expect.opId).length, 1)
    assert.equal(raw.tables.map_events.length, 2, 'seed map create + exactly one put')
    assert.equal(raw.tables.maps[0].rev, 2)
    const afterMem = await readMemoryRaw(fx.memoryFile)
    assert.equal(afterMem.length, beforeMem.length, 'recovery must not append an extra memory row')
    assert.equal(afterMem.filter((m) => m.id === fx.reservedId).length, 1)
    const jr = journalRowFor(fx)
    assert.equal(jr.stage, 'done')
    assert.ok(jr.receipt && jr.receipt.ok === true, 'journal must hold the final receipt')
    assert.deepEqual(jr.receipt, recovered.attachment)
  })
})

test('T-CRASH-07 published event rolled back independently: never recommit, recover only after exact receipt returns',async t=>{
  for (const kind of ['ref-set','map-put','log-append']) await t.test(kind, async s=>{
    const fx=await fixture(s,kind)
    const log=kind==='log-append'
    const side=(log ? taskLogFileFor : pointerFileFor)(fx.memoryFile)
    const previous=await fs.readFile(side)
    await crashAt(fx,{kind:'sqlite-commit-after',db:log?'log':'pointer'})
    const published=await fs.readFile(side)
    const record=journalRowFor(fx)
    assert.equal(record.stage,'publishing')
    fx.reservedId=record.memory_id
    const current=await readMemoryRaw(fx.memoryFile)
    assert.equal(attachRows(fx).length,1)
    assert.notDeepEqual(previous,published)
    await fs.writeFile(side,previous)
    const held=await callAttach(fx)
    expectPendingShape(fx,held,true,'CONFLICT')
    assert.deepEqual(await callAttach(fx),held)
    assert.deepEqual(await fs.readFile(side),previous)
    assert.equal(attachRows(fx).length,0)
    assert.deepEqual(await readMemoryRaw(fx.memoryFile),current)
    assert.deepEqual(journalRowFor(fx),record)
    await fs.writeFile(side,published)
    const resumed=await callAttach(fx)
    assert.equal(resumed.ok,true,JSON.stringify(resumed))
    assert.equal(resumed.memoryId,record.memory_id)
    assert.deepEqual(resumed.attachment,record.receipt)
    assert.deepEqual(await fs.readFile(side),published)
    assert.equal(attachRows(fx).length,1)
    await verifyFinalState(fx,resumed,record)
  })
})
