import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { parsePointerRef } from './pointer-ref.js'
import { hasSecret } from './secret-patterns.js'
import { acquireLock, assertLockHeld, releaseLock } from './store-lock.js'
import { taskLogFileFor, taskLogMainLockFile, hasTaskLogFile, logSQLite, initializeLog, logTransaction,
  isSharedLog, markSharedLog, sqliteBusy, badLogStore, fail } from './task-log-db.js'

const MAX = Number.MAX_SAFE_INTEGER
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu
const NON_TOKEN = /[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u
const SOURCES = new Set(['internal', 'external', 'validation', 'autobiography', 'dormant'])
const PAGE_FIELDS = ['after', 'limit', 'cursor']
const FIELDS = new Map([
  ['create', ['type', 'opId']], ['append', ['target', 'opId', 'replyTo']],
  ['close', ['expectedRev', 'opId']], ['inspect', []],
  ['list', PAGE_FIELDS], ['history', PAGE_FIELDS], ['freeze', PAGE_FIELDS],
])
const WRITES = new Set(['create', 'append', 'close'])
const FORBIDDEN_TARGET_TAGS = new Set(['task-graph', 'task-handoff', 'task-review-event'])
const SUMMARY_LIMIT = 160
const PAGE_BUDGET = 12000
const pos = n => Number.isSafeInteger(n) && n > 0
const nonneg = n => Number.isSafeInteger(n) && n >= 0
const isUuid = s => typeof s === 'string' && s.length === 36 && UUID.test(s)
const token = (s, limit) => typeof s === 'string' && s.length > 0 && s.length <= limit && !NON_TOKEN.test(s)
const session = s => token(s, 256)
const plain = o => !!o && typeof o === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(o))
const only = (o, keys) => plain(o) && Reflect.ownKeys(o).every(k => keys.includes(k))
const unavailable = () => fail('UNAVAILABLE')
const conflict = currentRev => ({ ok: false, code: 'CONFLICT', currentRev })
const taskTag = id => `task:${id}`

function logRef(id) {
  const ref = typeof id === 'string' && id.length <= 4096 ? parsePointerRef(id) : null
  if (!ref?.ok || ref.scope !== 'task') return null
  const [taskId, suffix, ...extra] = ref.path.split('/')
  if (suffix !== 'discussion' || extra.length) return null
  if (ref.key === undefined) return { ...ref, taskId }
  if (!/^[1-9][0-9]*$/u.test(ref.key) || !pos(Number(ref.key))) return null
  return { ...ref, taskId, seq: Number(ref.key) }
}

function graphIdentity(graph, taskId) {
  // store.js openTask creates this shape; a normal remember can supply tags,
  // but cannot supply the structured task, the graph UUID or the actor/session.
  return plain(graph) && graph.source === 'internal' && !graph.supersededBy && graph.taskId == null &&
    isUuid(graph.id) && session(graph.sessionId) && Array.isArray(graph.tags) &&
    graph.tags.includes('task-graph') && graph.tags.includes(taskTag(taskId)) &&
    plain(graph.task) && graph.task.id === taskId && Array.isArray(graph.task.assignments)
}

function graphClosed(graph) {
  return !graph.tags.includes('open') || graph.tags.includes('closed') || graph.tags.includes('expired') ||
    graph.task.closedAt != null || graph.task.reclaimedAt != null
}

function permission(view, ref, actor, action) {
  view.check()
  return graphPermission(view, ref, actor, action)
}

function graphPermission(view, ref, actor, action) {
  const graph = findLogGraph(view, ref)
  return graph && permitsRole(graph, actor, action) ? graph : null
}

function findLogGraph(view, ref) {
  let graph
  for (const candidate of view.records.values()) {
    if (candidate.task?.id !== ref.taskId) continue
    if (graph || !graphIdentity(candidate, ref.taskId)) return null
    graph = candidate
  }
  return graph ?? null
}

function permitsRole(graph, actor, action) {
  if (graph.task.review?.reviewerSessionId === actor) return !WRITES.has(action)
  if (graph.sessionId === actor) return true
  if (action === 'create' || action === 'close') return false
  return graph.task.assignments.some(a => a?.status === 'pending' && a.workerSessionId === actor)
}

function writeRequest(args) {
  const { action } = args
  if (action === 'create' && (!Object.hasOwn(args, 'type') || args.type !== 'log')) return fail('TYPE_MISMATCH')
  if (!Object.hasOwn(args, 'opId') || !token(args.opId, 128) || hasSecret(args.opId)) return fail('INVALID_ARGS')
  if (action === 'close' && (!Object.hasOwn(args, 'expectedRev') || !pos(args.expectedRev))) return fail('PRECONDITION_REQUIRED')
  if (action === 'append' && (!Object.hasOwn(args, 'target') || !isUuid(args.target))) return fail('INVALID_TARGET')
  if (action === 'append' && Object.hasOwn(args, 'replyTo') && !pos(args.replyTo)) return fail('INVALID_REPLY')
  return { ok: true, action, opId: args.opId, target: action === 'append' ? args.target : null,
    reply: action === 'append' && Object.hasOwn(args, 'replyTo') ? args.replyTo : null,
    expected: action === 'close' ? args.expectedRev : null }
}

function checkedRow(row) {
  if (!session(row.actor) || !(token(row.op_id, 128) || (row.action === 'close' && row.op_id === '')) ||
      !pos(row.rev) || !pos(row.time) || !WRITES.has(row.action) ||
      (row.action === 'append' && (!pos(row.seq) || row.rev !== row.seq + 1 || !isUuid(row.target_id) ||
        (row.reply_to !== null && (!pos(row.reply_to) || row.reply_to >= row.seq))))) throw badLogStore()
  return row
}

function headFor(db, taskId, graph) {
  const row = db.prepare('SELECT * FROM logs WHERE task_id=?').get(taskId)
  if (!row) return null
  // An old name can never retarget to a different task graph UUID or owner.
  if (row.graph_id !== graph.id || row.owner !== graph.sessionId || !isUuid(row.pointer_id) || !pos(row.rev) ||
      !nonneg(row.through_seq) || ![0, 1].includes(row.closed) || row.rev !== row.through_seq + 1 + row.closed ||
      !(row.cursor_key instanceof Uint8Array) || row.cursor_key.length !== 32) throw badLogStore()
  const last = db.prepare('SELECT * FROM log_ops WHERE task_id=? ORDER BY rev DESC LIMIT 1').get(taskId)
  if (!last || checkedRow(last).rev !== row.rev || last.action !== (row.closed ? 'close' : row.through_seq ? 'append' : 'create')) throw badLogStore()
  // Revisions are unique positive integers; count=max rules out every hole.
  if (db.prepare('SELECT count(*) AS n FROM log_ops WHERE task_id=?').get(taskId).n !== row.rev) throw badLogStore()
  return row
}

function memoTarget(view, ref, actor, id) {
  const target = view.lookup(id)
  if (!target || target.id !== id) return { code: 'TARGET_MISSING' }
  if (target.sessionId !== actor || target.taskId !== ref.taskId || !Array.isArray(target.tags) ||
      !target.tags.includes(taskTag(ref.taskId)) || target.task != null || target.reviewEvent != null ||
      target.kind === 'task-handoff' || target.kind === 'task-review-event' ||
      // Both legacy assignment spellings can be adopted without a signed handoff.
      // Keep delivery candidates entirely out of the shared discussion stream.
      target.tags.some(t => FORBIDDEN_TARGET_TAGS.has(t) || (typeof t === 'string' && /(?:^|\s)assign[:=]/iu.test(t)))) {
    return { code: 'INVALID_TARGET' }
  }
  if (target.source === 'deprecated' || target.supersededBy) return { code: 'TARGET_DEPRECATED' }
  return { target }
}

function insertOp(db, { taskId, actor, opId, action, target = null, reply = null, expected = null, rev, seq = null }) {
  db.prepare(`INSERT INTO log_ops (task_id,actor,op_id,action,target_id,reply_to,expected_rev,rev,seq,time)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(taskId, actor, opId, action, target, reply, expected, rev, seq, Date.now())
}

function receipt(head, req, rev, seq) {
  const out = { ok: true, pointerId: head.pointer_id, opId: req.opId, rev }
  if (req.action === 'append') return { ...out, seq, targetId: req.target, ...(req.reply === null ? {} : { replyTo: req.reply }) }
  return { ...out, throughSeq: req.action === 'close' ? rev - 2 : 0, closed: req.action === 'close' }
}

function finishLog(db, taskId, head, actor, opId) {
  if (head.closed) return head
  if (head.rev === MAX) throw badLogStore()
  const rev = head.rev + 1
  insertOp(db, { taskId, actor, opId, action: 'close', expected: head.rev, rev })
  db.prepare('UPDATE logs SET rev=?,closed=1 WHERE task_id=?').run(rev, taskId)
  return { ...head, rev, closed: 1 }
}

function mutate(db, view, ref, graph, actor, req, attachment) {
  const { taskId } = ref
  const head = headFor(db, taskId, graph)
  const expected = attachment?.expectedPointerId
  if (head) {
    const replay = db.prepare('SELECT * FROM log_ops WHERE task_id=? AND actor=? AND op_id=?').get(taskId, actor, req.opId)
    if (replay) {
      checkedRow(replay)
      if (replay.action !== req.action || replay.target_id !== req.target || replay.reply_to !== req.reply ||
          replay.expected_rev !== req.expected) return fail('OP_REUSED')
      const saved = receipt(head, req, replay.rev, replay.seq)
      if (attachment) {
        if (expected !== undefined && expected !== head.pointer_id) return fail('CONFLICT')
        if (attachment.probe) return { ok: true, pointerId: head.pointer_id, replay: saved }
        const { code } = memoTarget(view, ref, actor, req.target)
        if (code) return fail(code)
      }
      return saved
    }
  }
  if (expected !== undefined && expected !== head?.pointer_id) return fail('CONFLICT')
  if (graphClosed(graph) || head?.closed) return fail('CLOSED')
  if (req.action === 'create') {
    if (head) return conflict(head.rev)
    const pointerId = randomUUID()
    db.prepare(`INSERT INTO logs (task_id,graph_id,pointer_id,owner,rev,through_seq,closed,cursor_key)
      VALUES (?,?,?,?,1,0,0,?)`).run(taskId, graph.id, pointerId, graph.sessionId, randomBytes(32))
    insertOp(db, { taskId, actor, ...req, rev: 1 })
    markSharedLog(db, taskId)
    return receipt({ pointer_id: pointerId }, req, 1)
  }
  if (!head) return unavailable()
  if (req.action === 'close') {
    if (req.expected !== head.rev) return conflict(head.rev)
    return receipt(head, req, finishLog(db, taskId, head, actor, req.opId).rev)
  }
  if (!attachment?.probe) {
    const { code } = memoTarget(view, ref, actor, req.target)
    if (code) return fail(code)
  }
  if (req.reply !== null) {
    if (req.reply > head.through_seq) return fail('INVALID_REPLY')
    if (!db.prepare('SELECT 1 FROM log_ops WHERE task_id=? AND seq=?').get(taskId, req.reply)) throw badLogStore()
  }
  // Reserve the last possible revision for permanent closure.
  if (head.rev >= MAX - 1) return conflict(head.rev)
  if (attachment?.probe) return { ok: true, pointerId: head.pointer_id }
  const rev = head.rev + 1
  const seq = head.through_seq + 1
  insertOp(db, { taskId, actor, ...req, rev, seq })
  db.prepare('UPDATE logs SET rev=?,through_seq=? WHERE task_id=?').run(rev, seq, taskId)
  return receipt(head, req, rev, seq)
}

function pageArgs(options, seq) {
  if (!only(options, PAGE_FIELDS) || (seq !== undefined && Reflect.ownKeys(options).length)) return fail('INVALID_ARGS')
  const hasAfter = Object.hasOwn(options, 'after')
  const after = hasAfter ? options.after : 0
  const limit = Object.hasOwn(options, 'limit') ? options.limit : 10
  const hasCursor = Object.hasOwn(options, 'cursor')
  if (!nonneg(after) || !pos(limit) || limit > 30) return fail('INVALID_ARGS')
  const cursor = hasCursor ? options.cursor : undefined
  if (hasCursor && (typeof cursor !== 'string' || cursor.length > 200 || !/^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}$/u.test(cursor))) return fail('INVALID_CURSOR')
  return { ok: true, after, hasAfter, limit, cursor }
}

function pageMac(head, ref, freeze, payload) {
  return createHmac('sha256', head.cursor_key).update(`task-log/1:${head.pointer_id}:${ref.rev ?? (freeze ? 'freeze' : 'live')}:${payload}`).digest()
}

function anchorFor(head, ref, freeze, options) {
  const [payload, tag] = options.cursor.split('.')
  const mac = pageMac(head, ref, freeze, payload)
  const received = Buffer.from(tag, 'base64url')
  if (received.length !== mac.length || received.toString('base64url') !== tag || !timingSafeEqual(mac, received)) return null
  const parts = Buffer.from(payload, 'base64url').toString('utf8').split(',')
  if (parts.length !== 5 || !parts.every(p => /^(0|[1-9][0-9]*)$/u.test(p))) return null
  const [rev, throughSeq, closed, after, last] = parts.map(Number)
  if (!pos(rev) || ![throughSeq, after, last].every(nonneg) || ![0, 1].includes(closed) || rev > head.rev ||
      (ref.rev !== undefined && rev !== ref.rev) || throughSeq !== Math.min(rev - 1, head.through_seq) ||
      last <= after || last >= throughSeq || (options.hasAfter && options.after !== after)) return null
  return { rev, throughSeq, closed: Boolean(closed), after, last }
}

function itemFromRow(view, ref, row) {
  checkedRow(row)
  const item = { seq: row.seq, rev: row.rev, actorSessionId: row.actor, time: row.time,
    ...(row.reply_to === null ? {} : { replyTo: row.reply_to }) }
  const { target, code } = memoTarget(view, ref, row.actor, row.target_id)
  if (code) return { item: { ...item, code } }
  item.targetId = row.target_id
  if (SOURCES.has(target.source)) item.source = target.source
  let clipped = false
  if (typeof target.summary === 'string' && !hasSecret(target.summary)) {
    const text = target.summary.toWellFormed()
    clipped = text.length > SUMMARY_LIMIT
    item.summary = text.slice(0, SUMMARY_LIMIT).replace(/[\uD800-\uDBFF]$/u, '')
  }
  return { item, target, clipped }
}

function readLog(db, view, ref, graph, head, options, { freeze, record, inspect }) {
  const snapRev = ref.rev ?? head.rev
  if (options.cursor === undefined && snapRev > head.rev) return fail('REV_UNAVAILABLE')
  const throughSeq = Math.min(snapRev - 1, head.through_seq)
  const closed = (snapRev === head.rev && head.closed === 1) || (ref.rev === undefined && graphClosed(graph))
  if (inspect) return { ok: true, type: 'log', pointerId: head.pointer_id, rev: snapRev, throughSeq, closed }
  const mode = ref.rev !== undefined || freeze ? 'pinned' : 'live'
  if (ref.seq !== undefined) {
    if (ref.seq > throughSeq) return fail('REV_UNAVAILABLE')
    const row = db.prepare('SELECT * FROM log_ops WHERE task_id=? AND seq=?').get(ref.taskId, ref.seq)
    if (!row) throw badLogStore()
    const { item, target } = itemFromRow(view, ref, row)
    if (item.code) return fail(item.code)
    return { ok: true, pointerId: head.pointer_id, ...item, rev: ref.rev ?? item.rev, mode,
      ...(record ? { record: view.project(target) } : {}) }
  }
  const after = options.after
  const anchor = options.cursor === undefined ? { rev: snapRev, throughSeq, closed, after, last: after } :
    anchorFor(head, ref, freeze, options)
  if (!anchor) return fail('INVALID_CURSOR')
  const rows = db.prepare(`SELECT * FROM log_ops WHERE task_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?`)
    .all(ref.taskId, anchor.last, anchor.throughSeq, options.limit + 1)
  if (rows.length !== Math.min(options.limit + 1, Math.max(0, anchor.throughSeq - anchor.last))) throw badLogStore()
  const items = []
  let cost = 2, truncated = false
  for (const row of rows.slice(0, options.limit)) {
    if (row.seq !== anchor.last + items.length + 1) throw badLogStore()
    const { item, clipped } = itemFromRow(view, ref, row)
    const units = JSON.stringify(item).length + (items.length ? 1 : 0)
    if (cost + units > PAGE_BUDGET) { truncated = true; break }
    items.push(item)
    cost += units
    truncated ||= Boolean(clipped)
  }
  const hasMore = rows.length > items.length
  const out = { ok: true, kind: 'collection', type: 'log', pointerId: head.pointer_id, rev: anchor.rev,
    throughSeq: anchor.throughSeq, closed: anchor.closed, mode, items, hasMore, truncated }
  if (hasMore) {
    const payload = Buffer.from([anchor.rev, anchor.throughSeq, Number(anchor.closed), anchor.after, items.at(-1).seq].join(',')).toString('base64url')
    out.nextCursor = `${payload}.${pageMac(head, ref, freeze, payload).toString('base64url')}`
  }
  return out
}

async function pause(deadline) {
  const remain = deadline - performance.now()
  if (remain <= 0) return false
  // Add modest jitter to let contending processes avoid synchronized retries.
  await delay(Math.min(8 + Math.random() * 18, remain))
  return performance.now() < deadline
}

async function runSqlite({ file, database, write, create = false, body, check, deadline, absent, beforeAttempt }) {
  for (;;) {
    try {
      const stopped = beforeAttempt?.()
      if (stopped) return stopped
      if (!hasTaskLogFile(file)) {
        if (!create) return absent()
        const initialized = initializeLog(database, file, body, check)
        if (initialized) return initialized
      }
      return logTransaction(database, file, write, body)
    } catch (error) {
      if (!sqliteBusy(error)) return fail('STORE_UNAVAILABLE')
    }
    if (!(await pause(deadline))) return fail('BUSY')
  }
}

export class TaskLogStore {
  #store
  #busyMs

  constructor(memoryStore, { busyMs = 1500 } = {}) {
    if (!memoryStore || typeof memoryStore.dataFile !== 'string' || !memoryStore.dataFile || memoryStore.dataFile.includes('\0') ||
        typeof memoryStore.readPointerView !== 'function' || typeof memoryStore._readPointerView !== 'function') throw new TypeError('Expected a MemoryStore')
    if (!nonneg(busyMs) || busyMs > 2 ** 31 - 1) throw new RangeError('Invalid task log busyMs')
    this.#store = memoryStore
    this.#busyMs = busyMs
  }

  async #read(ref, actor, options, flags = {}) {
    if (!session(actor)) return unavailable()
    let visible
    try {
      const view = await this.#store.readPointerView()
      view.check()
      const graph = findLogGraph(view, ref)
      if (!graph) return unavailable()
      const member = permitsRole(graph, actor, 'read')
      visible = member
      const absent = () => !member || options.cursor === undefined ? unavailable() : fail('INVALID_CURSOR')
      const file = taskLogFileFor(this.#store.dataFile)
      if (!hasTaskLogFile(file)) return absent()
      const database = await logSQLite()
      const result = await runSqlite({ file, database, write: false, deadline: performance.now() + this.#busyMs,
        absent, body: db => {
          view.check()
          if (!member && !isSharedLog(db, ref.taskId)) return unavailable()
          const head = headFor(db, ref.taskId, graph)
          // A shared marker alone never exposes a malformed or retargeted head.
          visible ||= Boolean(head)
          const result = head ? readLog(db, view, ref, graph, head, options, flags) : absent()
          view.check()
          return result
        } })
      // SQLite/sidecar errors before establishing read permission must not
      // distinguish old private/missing discussions for nonmembers.
      return visible ? result : unavailable()
    } catch { return visible === false ? unavailable() : fail('STORE_UNAVAILABLE') }
  }

  async #write(ref, actor, req) {
    const store = this.#store
    try {
      // Preflight only; never expose status or create a sidecar before the
      // strict re-read under the same lock used by MemoryStore.writeToDisk.
      if (!permission(await store._readPointerView(), ref, actor, req.action)) return unavailable()
      const lockFile = taskLogMainLockFile(store.dataFile)
      const database = await logSQLite()
      const deadline = performance.now() + this.#busyMs
      let lock
      for (;;) {
        lock = await acquireLock(lockFile, { staleMs: store.lockStaleMs, retries: 0 })
        if (lock.ok) break
        if (!['timeout', 'stolen-twice'].includes(lock.reason)) return fail('STORE_UNAVAILABLE')
        if (!(await pause(deadline))) return fail('BUSY')
      }
      try {
        const view = await store._readPointerView()
        const graph = permission(view, ref, actor, req.action)
        if (!graph) return unavailable()
        const file = taskLogFileFor(store.dataFile)
        const check = () => { assertLockHeld(lock); view.check() }
        return await runSqlite({ file, database, write: true, create: req.action === 'create' && !graphClosed(graph), deadline,
          absent: () => graphClosed(graph) ? fail('CLOSED') : unavailable(), check, body: db => {
            check()
            const result = mutate(db, view, ref, graph, actor, req)
            check()
            return result
          } })
      } finally { await releaseLock(lockFile, lock) }
    } catch { return fail('STORE_UNAVAILABLE') }
  }

  async manage(args, actor) {
    if (!plain(args) || !Object.hasOwn(args, 'action')) return fail('INVALID_ARGS')
    const { action } = args
    const fields = FIELDS.get(action)
    if (!fields || !only(args, ['action', 'id', ...fields])) return fail('INVALID_ARGS')
    const ref = logRef(Object.hasOwn(args, 'id') ? args.id : undefined)
    if (!ref || ref.seq !== undefined || ((WRITES.has(action) || action === 'inspect') && ref.rev !== undefined)) return fail('INVALID_REF')
    if (WRITES.has(action)) {
      const req = writeRequest(args)
      if (!req.ok) return req
      return session(actor) ? this.#write(ref, actor, req) : unavailable()
    }
    const page = pageArgs(Object.fromEntries(fields.filter(k => Object.hasOwn(args, k)).map(k => [k, args[k]])))
    return page.ok ? this.#read(ref, actor, page, { freeze: action === 'freeze', inspect: action === 'inspect' }) : page
  }

  async resolve(id, actor, options = {}) {
    const ref = logRef(id)
    if (!ref) return fail('INVALID_REF')
    const page = pageArgs(options, ref.seq)
    return page.ok ? this.#read(ref, actor, page) : page
  }

  async resolveRecord(id, actor) {
    const ref = logRef(id)
    if (!ref || ref.seq === undefined) return fail('INVALID_REF')
    return this.#read(ref, actor, pageArgs({}), { record: true })
  }
}

function attachmentSession(actor) {
  return plain(actor) && Object.hasOwn(actor, 'sessionId') && session(actor.sessionId) &&
    Object.hasOwn(actor, 'maintainer') && typeof actor.maintainer === 'boolean' ? actor.sessionId : null
}

function logAttachmentRequest(args, actor, view) {
  if (!only(args, ['action', 'id', ...FIELDS.get('append')]) || !Object.hasOwn(args, 'action') || args.action !== 'append') return fail('INVALID_ARGS')
  const ref = logRef(Object.hasOwn(args, 'id') ? args.id : undefined)
  if (!ref || ref.seq !== undefined || ref.rev !== undefined) return fail('INVALID_REF')
  const sessionId = attachmentSession(actor)
  if (!sessionId) return unavailable()
  if (!view || typeof view.records?.values !== 'function') return fail('INVALID_ARGS')
  const graph = graphPermission(view, ref, sessionId, 'append')
  if (!graph) return unavailable()
  const req = writeRequest(args)
  return req.ok ? { ok: true, ref, graph, req, sessionId } : req
}

// The provided main-store snapshot supplies graph authority. A preflight
// never resolves the target UUID, opens SQLite or takes another lock.
export function validateLogAttachmentAccess(args, actor, view) {
  const prepared = logAttachmentRequest(args, actor, view)
  return prepared.ok ? { ok: true } : prepared
}

export async function attachTaskLog(memoryStore, args, actor, view, mode, expectedPointerId, preparePublication) {
  const prepared = logAttachmentRequest(args, actor, view)
  if (!prepared.ok) return prepared
  if ((mode !== 'probe' && mode !== 'commit') || typeof view.lookup !== 'function' || typeof view.check !== 'function' ||
      (expectedPointerId !== undefined && expectedPointerId !== null && !isUuid(expectedPointerId))) return fail('INVALID_ARGS')
  const { ref, graph, req, sessionId } = prepared
  const probe = mode === 'probe'
  const beforeAttempt = () => {
    if (attachmentSession(actor) !== sessionId) return unavailable()
    view.check()
  }
  try {
    const database = await logSQLite()
    // Mirror ordinary append topology without re-entering the caller lock.
    taskLogMainLockFile(memoryStore.dataFile)
    const file = taskLogFileFor(memoryStore.dataFile)
    return await runSqlite({ file, database, write: !probe, deadline: performance.now() + 1500, beforeAttempt,
      absent: () => {
        if (expectedPointerId !== undefined) return fail('CONFLICT')
        return graphClosed(graph) ? fail('CLOSED') : unavailable()
      }, body: db => {
        const stopped = beforeAttempt()
        if (stopped) return stopped
        const currentGraph = graphPermission(view, ref, sessionId, 'append')
        if (!currentGraph) return unavailable()
        const result = mutate(db, view, ref, currentGraph, sessionId, req, { probe, expectedPointerId })
        if (!probe && result.ok) preparePublication?.(result)
        return beforeAttempt() ?? result
      } })
  } catch { return fail('STORE_UNAVAILABLE') }
}

// Caller must already hold the cross-process MemoryStore write lock (normal
// task close and expiry do this after CAS and review checks). Never re-enter
// its save chain. The durable log seal precedes graph publication; a failed
// graph write is retried without reopening the log or consuming a second rev.
export async function sealTaskLogs(memoryStore, currentGraph, check) {
  try {
    const file = taskLogFileFor(memoryStore.dataFile)
    const absent = () => ({ ok: true })
    if (!hasTaskLogFile(file)) return absent()
    // A file-level symlink could have brought the caller in holding a
    // different lock. Refuse the topology just as the append path does.
    taskLogMainLockFile(memoryStore.dataFile)
    const taskId = currentGraph?.task?.id
    if (typeof taskId !== 'string') return fail('STORE_UNAVAILABLE')
    const database = await logSQLite()
    return await runSqlite({ file, database, write: true, deadline: performance.now() + 1500, absent, body: db => {
      check?.()
      const head = headFor(db, taskId, currentGraph)
      if (!head) return absent()
      if (!graphIdentity(currentGraph, taskId)) return fail('STORE_UNAVAILABLE')
      // An empty op ID is reserved for the lifecycle, cannot collide with a
      // user's signed operation, and does not masquerade as a user receipt.
      const closed = finishLog(db, taskId, head, currentGraph.sessionId, '')
      check?.()
      return { ok: true, log: { pointerId: closed.pointer_id, rev: closed.rev, throughSeq: closed.through_seq, closed: true } }
    } })
  } catch { return fail('STORE_UNAVAILABLE') }
}
