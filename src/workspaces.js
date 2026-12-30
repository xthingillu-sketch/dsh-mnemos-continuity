/**
 * Mnemos 工作空间状态层。
 *
 * 设计要点：
 * - 工作归某个会话所有（ownerSessionId），同库（同一 memory.json）跨会话可读，所有者单写；
 *   所有者可把指定工作的写权授予子会话（grant），写入事务内校验，撤权后旧许可立刻失效。
 * - 会话与工作之间用事件段（segments）表达：半开区间 [start, end)，end=null 为开放段。
 *   切换在事件序号 seq 处切段，A→B→A 后 A 有两段。挂起/结束会关闭开放段。
 * - 工作引用（memory UUID / ptr: 指针 / 任务号）分有效与历史：retire 只改状态，记录保留。
 * - 常设讨论脱离任务图，只能追加本人 sessionId 写入的记忆 UUID；只追加，不改不删。
 * - 状态存在 memory.json 旁的 SQLite 侧车（<memoryFile>.workspaces.sqlite），用 BEGIN IMMEDIATE
 *   做跨进程串行化；每次操作独立打开/关闭连接，不依赖 MemoryStore 的 JSON 合并写。
 */

import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { parsePointerRef } from './pointer-ref.js'
import { hasSecret } from './secret-patterns.js'

const APP_ID = 0x4d4e5753 // 'MNWS'：与 pointer 侧车区分
const SCHEMA_VERSION = 1
const MAX_SESSION = 256
const MAX_TITLE = 200
const MAX_NOTE = 1000
const MAX_REASON = 512
const MAX_TARGET = 2048
const MAX_LIST = 200
const MAX_DISCUSSION_PAGE = 50
const DEFAULT_TITLE = '默认工作'
const DEFAULT_NEW_TITLE = '新工作'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NON_TOKEN = /[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u
const NON_TEXT = /[\p{Cc}\p{Cf}\p{Cs}]/u
const NON_PRINT = /[\p{Cf}\p{Cs}]/u

const STATES = ['active', 'suspended', 'ended']
const REF_KINDS = ['memory', 'pointer', 'task']

const SCHEMA_SQL = [
  "CREATE TABLE works (work_id TEXT NOT NULL PRIMARY KEY, owner_session TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('active','suspended','ended')), source_work_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER, FOREIGN KEY (source_work_id) REFERENCES works(work_id)) STRICT",
  "CREATE TABLE members (work_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','collab')), can_write INTEGER NOT NULL CHECK (can_write IN (0,1)), granted_by TEXT, granted_at INTEGER, revoked_by TEXT, revoked_at INTEGER, PRIMARY KEY (work_id, session_id), FOREIGN KEY (work_id) REFERENCES works(work_id)) STRICT",
  "CREATE TABLE session_current (session_id TEXT NOT NULL PRIMARY KEY, work_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK (seq >= 0), updated_at INTEGER NOT NULL, FOREIGN KEY (work_id) REFERENCES works(work_id)) STRICT",
  "CREATE TABLE segments (session_id TEXT NOT NULL, work_id TEXT NOT NULL, start_seq INTEGER NOT NULL CHECK (start_seq >= 0), end_seq INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, work_id, start_seq), FOREIGN KEY (work_id) REFERENCES works(work_id), CHECK (end_seq IS NULL OR end_seq >= start_seq)) STRICT",
  "CREATE UNIQUE INDEX segments_open ON segments(session_id) WHERE end_seq IS NULL",
  "CREATE INDEX segments_work ON segments(work_id)",
  "CREATE TABLE refs (ref_id TEXT NOT NULL PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('memory','pointer','task')), target TEXT NOT NULL, resolved_id TEXT, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK (status IN ('active','retired')), added_by TEXT NOT NULL, added_at INTEGER NOT NULL, retired_by TEXT, retired_at INTEGER, retired_reason TEXT, FOREIGN KEY (work_id) REFERENCES works(work_id)) STRICT",
  "CREATE INDEX refs_work ON refs(work_id, status)",
  "CREATE TABLE discussion (work_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK (seq >= 1), memory_id TEXT NOT NULL, author_session TEXT NOT NULL, reply_to INTEGER, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (work_id, seq), FOREIGN KEY (work_id) REFERENCES works(work_id)) STRICT",
].join(';\n')

class WorkspaceError extends Error {
  constructor(code) {
    super(code)
    this.name = 'WorkspaceError'
    this.code = code
  }
}

const fail = (code) => ({ ok: false, code })
const throwCode = (code) => { throw new WorkspaceError(code) }
const failure = (error) => error instanceof WorkspaceError ? fail(error.code) : fail('STORE_UNAVAILABLE')

let sqliteModule
let waitBuffer = null
function loadSqlite() {
  if (sqliteModule === undefined) {
    try {
      const mod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null
      sqliteModule = mod && typeof mod.DatabaseSync === 'function' ? mod : null
    } catch { sqliteModule = null }
  }
  if (!sqliteModule) throw new WorkspaceError('STORE_UNAVAILABLE')
  return sqliteModule
}
function sleepSync(ms) {
  if (!waitBuffer) waitBuffer = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(waitBuffer, 0, 0, Math.max(1, ms))
}
function isBusy(error) {
  const raw = error && typeof error === 'object' ? error : {}
  const code = raw.errcode ?? raw.code
  const msg = String(raw.message ?? '')
  return code === 5 || code === 6 || code === 261 || /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
}

const isUuid = (v) => typeof v === 'string' && v.length === 36 && UUID_RE.test(v)
const isSession = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_SESSION && !NON_TOKEN.test(v)
function requireSession(v) { if (!isSession(v)) throwCode('INVALID_ARGS'); return v }
function requireUuid(v) { if (!isUuid(v)) throwCode('INVALID_ARGS'); return v }
function requireSeq(v) { if (!Number.isSafeInteger(v) || v < 0) throwCode('INVALID_ARGS'); return v }
function requireOptSeq(v) { if (v === undefined || v === null) return null; return requireSeq(v) }

function normalizeTitle(v, fallback) {
  if (v === undefined || v === null) return fallback
  if (typeof v !== 'string') throwCode('INVALID_ARGS')
  const s = v.trim()
  if (!s || s.length > MAX_TITLE || NON_TEXT.test(s) || hasSecret(s)) throwCode('INVALID_ARGS')
  return s
}
function truncateTitle(s) {
  const chars = Array.from(s)
  return chars.length > MAX_TITLE ? chars.slice(0, MAX_TITLE).join('') : s
}
function normalizeNote(v) {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string' || v.length > MAX_NOTE) throwCode('INVALID_ARGS')
  const s = v.trim()
  if (NON_PRINT.test(s) || hasSecret(s)) throwCode('INVALID_ARGS')
  if (/[\p{Cc}]/u.test(s.replace(/[\n\t]/g, ''))) throwCode('INVALID_ARGS')
  return s
}
function normalizeReason(v) {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string' || v.length > MAX_REASON) throwCode('INVALID_ARGS')
  const s = v.trim()
  if (!s) return null
  if (NON_PRINT.test(s) || hasSecret(s)) throwCode('INVALID_ARGS')
  if (/[\p{Cc}]/u.test(s.replace(/[\n\t]/g, ''))) throwCode('INVALID_ARGS')
  return s
}
function normalizeRefKind(v) {
  if (!REF_KINDS.includes(v)) throwCode('INVALID_ARGS')
  return v
}
function normalizeTarget(kind, v) {
  if (typeof v !== 'string') throwCode('INVALID_TARGET')
  const s = v.trim()
  if (!s || s.length > MAX_TARGET || hasSecret(s)) throwCode('INVALID_TARGET')
  if (kind === 'memory') {
    if (!isUuid(s)) throwCode('INVALID_TARGET')
    return s
  }
  if (kind === 'task') {
    if (NON_TOKEN.test(s) || s.length > 128) throwCode('INVALID_TARGET')
    return s
  }
  if (!s.startsWith('ptr:')) throwCode('INVALID_TARGET')
  if (NON_PRINT.test(s)) throwCode('INVALID_TARGET')
  return s
}

const mapWork = (row) => row ? {
  workId: row.work_id, ownerSessionId: row.owner_session, title: row.title, state: row.state,
  sourceWorkId: row.source_work_id ?? null, createdAt: row.created_at, updatedAt: row.updated_at, endedAt: row.ended_at ?? null,
} : null
const mapSegment = (row) => ({ start: row.start_seq, end: row.end_seq ?? null })
const mapMember = (row) => ({
  sessionId: row.session_id, role: row.role,
  write: row.role === 'owner' ? true : row.can_write === 1 && row.revoked_at === null,
  canWrite: row.role === 'owner' ? true : row.can_write === 1 && row.revoked_at === null,
  grantedBy: row.granted_by ?? null, grantedAt: row.granted_at ?? null,
  revokedBy: row.revoked_by ?? null, revokedAt: row.revoked_at ?? null,
  discuss: row.role === 'owner' ? true : row.revoked_at === null,
})
const mapRef = (row) => ({
  refId: row.ref_id, workId: row.work_id, kind: row.kind, target: row.target, resolvedId: row.resolved_id ?? null,
  note: row.note, status: row.status, addedBy: row.added_by, addedAt: row.added_at,
  retiredBy: row.retired_by ?? null, retiredAt: row.retired_at ?? null, retiredReason: row.retired_reason ?? null,
})
const mapPost = (row) => ({
  seq: row.seq, memoryId: row.memory_id, authorSessionId: row.author_session,
  replyTo: row.reply_to ?? null, note: row.note, createdAt: row.created_at,
})

export function workspaceFileFor(memoryFile) {
  if (typeof memoryFile !== 'string' || !memoryFile || memoryFile.includes('\0')) throw new TypeError('Expected a memory file path')
  return resolve(memoryFile) + '.workspaces.sqlite'
}

export class Workspaces {
  #store
  #pointerStore
  #file
  #busyMs

  constructor({ store, pointerStore = null, busyMs = 1500 } = {}) {
    if (!store || typeof store !== 'object' || typeof store.dataFile !== 'string') throw new TypeError('createWorkspaces requires store with dataFile')
    if (!Number.isSafeInteger(busyMs) || busyMs < 0 || busyMs > 5000) throw new RangeError('Invalid workspace busyMs')
    this.#store = store
    this.#pointerStore = pointerStore
    this.#file = workspaceFileFor(store.dataFile)
    this.#busyMs = busyMs
    this.tool = makeWorkTool(this)
  }

  get file() { return this.#file }

  // ---------- 底层连接与事务 ----------

  #read(body) {
    if (!existsSync(this.#file)) return body(null)
    const mod = loadSqlite()
    const db = new mod.DatabaseSync(this.#file)
    try {
      db.exec('PRAGMA busy_timeout = ' + Math.min(this.#busyMs, 1000))
      let appId
      try { appId = Number(db.prepare('PRAGMA application_id').get()?.application_id ?? 0) } catch { throw new WorkspaceError('STORE_UNAVAILABLE') }
      if (appId === 0) return body(null)
      if (appId !== APP_ID) throw new WorkspaceError('STORE_UNAVAILABLE')
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version !== SCHEMA_VERSION) throw new WorkspaceError('STORE_UNAVAILABLE')
      db.exec('BEGIN')
      try {
        const out = body(db)
        db.exec('COMMIT')
        return out
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    } finally {
      try { db.close() } catch {}
    }
  }

  #write(body) {
    const mod = loadSqlite()
    const deadline = Date.now() + this.#busyMs + 1000
    for (;;) {
      let db = null
      try {
        db = new mod.DatabaseSync(this.#file)
        db.exec('PRAGMA busy_timeout = ' + Math.min(this.#busyMs, 2000))
        db.exec('BEGIN IMMEDIATE')
        try {
          const appId = Number(db.prepare('PRAGMA application_id').get()?.application_id ?? 0)
          if (appId !== 0 && appId !== APP_ID) throw new WorkspaceError('STORE_UNAVAILABLE')
          if (appId === 0) {
            const tables = Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()?.n ?? 0)
            if (tables !== 0) throw new WorkspaceError('STORE_UNAVAILABLE')
            db.exec(SCHEMA_SQL)
            db.exec('PRAGMA application_id = ' + APP_ID)
            db.exec('PRAGMA user_version = ' + SCHEMA_VERSION)
          } else {
            const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
            if (version !== SCHEMA_VERSION) throw new WorkspaceError('STORE_UNAVAILABLE')
          }
          const result = body(db)
          db.exec('COMMIT')
          return result
        } catch (error) {
          try { db.exec('ROLLBACK') } catch {}
          throw error
        }
      } catch (error) {
        if (error instanceof WorkspaceError) throw error
        if (isBusy(error) && Date.now() < deadline) {
          sleepSync(5 + Math.floor(Math.random() * 15))
          continue
        }
        if (isBusy(error)) throw new WorkspaceError('BUSY')
        throw new WorkspaceError('STORE_UNAVAILABLE')
      } finally {
        try { db?.close() } catch {}
      }
    }
  }

  // ---------- 内部行操作 ----------

  #createWork(db, owner, title, sourceWorkId, now, workId = randomUUID()) {
    db.prepare('INSERT INTO works (work_id, owner_session, title, state, source_work_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(workId, owner, title, 'active', sourceWorkId, now, now)
    db.prepare('INSERT INTO members (work_id, session_id, role, can_write, granted_by, granted_at) VALUES (?, ?, ?, ?, NULL, ?)').run(workId, owner, 'owner', 1, now)
    return workId
  }

  #access(db, sessionId, workId) {
    const row = db.prepare('SELECT * FROM works WHERE work_id = ?').get(workId)
    if (!row) return fail('WORK_NOT_FOUND')
    const member = db.prepare('SELECT role, can_write, granted_at, revoked_at FROM members WHERE work_id = ? AND session_id = ?').get(workId, sessionId)
    const isOwner = row.owner_session === sessionId
    const invited = !!member && member.role === 'collab' && member.revoked_at === null
    const writeGrant = invited && member.can_write === 1
    return {
      ok: true, row, work: mapWork(row), isOwner, invited, writeGrant,
      canWrite: isOwner || writeGrant, canDiscuss: isOwner || invited, member,
    }
  }

  #view(db, row, sessionId, seq, segment, historical) {
    const a = this.#access(db, sessionId, row.work_id)
    return {
      ok: true, workId: row.work_id, sessionId, title: row.title, state: row.state,
      ownerSessionId: row.owner_session, sourceWorkId: row.source_work_id ?? null,
      seq, segment: segment ?? null, isOwner: a.isOwner, canWrite: a.canWrite && row.state !== 'ended',
      canDiscuss: a.canDiscuss && row.state !== 'ended', historical: !!historical,
    }
  }

  #lastBoundary(db, sessionId) {
    const r = db.prepare('SELECT MAX(CASE WHEN end_seq IS NULL THEN start_seq ELSE end_seq END) AS b FROM segments WHERE session_id = ?').get(sessionId)
    return Number(r?.b ?? 0)
  }

  #openSegment(db, sessionId, workId, start, now) {
    const existing = db.prepare('SELECT end_seq FROM segments WHERE session_id = ? AND work_id = ? AND start_seq = ?').get(sessionId, workId, start)
    if (existing) {
      if (existing.end_seq === null) return
      if (existing.end_seq !== start) throw new WorkspaceError('SEQ_OUT_OF_ORDER')
      db.prepare('UPDATE segments SET end_seq = NULL WHERE session_id = ? AND work_id = ? AND start_seq = ?').run(sessionId, workId, start)
      return
    }
    db.prepare('INSERT INTO segments (session_id, work_id, start_seq, end_seq, created_at) VALUES (?, ?, ?, NULL, ?)').run(sessionId, workId, start, now)
  }

  #closeOpen(db, sessionId, seq) {
    const open = db.prepare('SELECT work_id, start_seq FROM segments WHERE session_id = ? AND end_seq IS NULL').get(sessionId)
    if (!open) return null
    const end = Math.max(seq, open.start_seq)
    db.prepare('UPDATE segments SET end_seq = ? WHERE session_id = ? AND work_id = ? AND start_seq = ?').run(end, sessionId, open.work_id, open.start_seq)
    return { workId: open.work_id, start: open.start_seq, end }
  }

  #hasSegments(db, sessionId) {
    return !!db.prepare('SELECT 1 AS x FROM segments WHERE session_id = ? LIMIT 1').get(sessionId)
  }

  /**
   * 关闭某工作的全部开放段。只有调用者自己的会话可以用传入的 at（宿主下一个 seq）；
   * 其他会话一律用自己的 session_current.seq，绝不把父/主人会话的序号充当子会话序号。
   */
  #closeWorkSegments(db, workId, at, actorSessionId) {
    const opens = db.prepare('SELECT session_id, start_seq FROM segments WHERE work_id = ? AND end_seq IS NULL').all(workId)
    const closed = []
    for (const open of opens) {
      let end
      if (open.session_id === actorSessionId && at !== null && at !== undefined) {
        end = at
      } else {
        const cur = db.prepare('SELECT seq FROM session_current WHERE session_id = ?').get(open.session_id)
        end = cur?.seq ?? open.start_seq
      }
      end = Math.max(end, open.start_seq)
      db.prepare('UPDATE segments SET end_seq = ? WHERE session_id = ? AND work_id = ? AND start_seq = ?').run(end, open.session_id, workId, open.start_seq)
      closed.push({ sessionId: open.session_id, start: open.start_seq, end })
    }
    return closed
  }

  /**
   * 保证会话有未结束的当前工作（必要时建默认工作并开段）。
   * - 会话首次有工作状态：默认工作从会话首段 seq 0 起算，之前历史都归它；
   * - 已有段但没有当前工作（end / 撤权之后）：新默认工作从已有最大边界起算，
   *   不落进上一个工作的段内，也不复用上个工作的号。
   */
  #ensureCurrent(db, sessionId, at, now, proposedId) {
    const cur = db.prepare('SELECT work_id, seq FROM session_current WHERE session_id = ?').get(sessionId)
    const row = cur ? db.prepare('SELECT * FROM works WHERE work_id = ?').get(cur.work_id) : null
    if (cur && row && row.state !== 'ended') {
      if (at !== null && at > cur.seq) {
        db.prepare('UPDATE session_current SET seq = ?, updated_at = ? WHERE session_id = ?').run(at, now, sessionId)
        cur.seq = at
      }
      return { cur, row, created: false }
    }
    const hadSegments = this.#hasSegments(db, sessionId)
    const boundary = this.#lastBoundary(db, sessionId)
    const startSeq = hadSegments ? boundary : 0
    const workId = this.#createWork(db, sessionId, DEFAULT_TITLE, null, now, proposedId)
    const seq = hadSegments ? Math.max(boundary, at ?? boundary) : (at ?? 0)
    db.prepare('INSERT INTO session_current (session_id, work_id, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET work_id = excluded.work_id, seq = excluded.seq, updated_at = excluded.updated_at').run(sessionId, workId, seq, now)
    this.#openSegment(db, sessionId, workId, startSeq, now)
    return {
      cur: { work_id: workId, seq },
      row: db.prepare('SELECT * FROM works WHERE work_id = ?').get(workId),
      created: true,
    }
  }

  // ---------- 供 context / agents 直接同步的接口 ----------

  // 跟随父会话派工时，策略必须能先看到最终工作号。预览不创建库或段。
  planCurrent(sessionId) {
    try {
      const sid = requireSession(sessionId)
      return this.#read(db => {
        const row = db?.prepare('SELECT w.* FROM session_current c JOIN works w ON w.work_id=c.work_id WHERE c.session_id=?').get(sid)
        if (row && row.state !== 'ended') return { ok: true, workId: row.work_id }
        return { ok: true, workId: randomUUID(), title: DEFAULT_TITLE, ownerSessionId: sid, state: 'active', pendingDefault: true }
      })
    } catch (error) { return failure(error) }
  }

  // 仅供已过策略的派工使用。不接受模型提供的预留号；并发切换时不改绑。
  commitDefault(sessionId, workId) {
    try {
      const sid = requireSession(sessionId)
      const expected = requireUuid(workId)
      return this.#write(db => {
        const { row } = this.#ensureCurrent(db, sid, null, Date.now(), expected)
        if (row.work_id !== expected) throwCode('WORK_CHANGED')
        return { ok: true, workId: expected }
      })
    } catch (error) { return failure(error) }
  }

  /**
   * 当前（或事件序号 seq 所在段）的工作。没有当前工作时按边界建默认工作：
   * 会话首次从 seq 0 起算；end / 撤权之后从已有最大边界起算，不落进上个工作的段内。
   * 返回 { ok, workId, sessionId, title, state, ownerSessionId, seq, segment, isOwner, canWrite, canDiscuss, historical }。
   */
  async current(sessionId, seq) {
    try {
      const sid = requireSession(sessionId)
      const absent = seq === undefined || seq === null || (Number.isInteger(seq) && seq < 0)
      const at = absent ? null : requireOptSeq(seq)
      return this.#write((db) => {
        const now = Date.now()
        if (at !== null) {
          const seg = db.prepare('SELECT work_id, start_seq, end_seq FROM segments WHERE session_id = ? AND start_seq <= ? AND (end_seq IS NULL OR end_seq > ?) ORDER BY start_seq DESC LIMIT 1').get(sid, at, at)
          if (seg) {
            const row = db.prepare('SELECT * FROM works WHERE work_id = ?').get(seg.work_id)
            if (row) {
              // 自己会话在覆盖段内查到更新的 seq 时，同步最后已知序号（关闭段时用）。
              const cur = db.prepare('SELECT seq FROM session_current WHERE session_id = ?').get(sid)
              if (cur && at > cur.seq) db.prepare('UPDATE session_current SET seq = ?, updated_at = ? WHERE session_id = ?').run(at, now, sid)
              return this.#view(db, row, sid, at, mapSegment(seg), true)
            }
          }
        }
        const ensured = this.#ensureCurrent(db, sid, at, now)
        if (ensured.row.state === 'active') {
          const open = db.prepare('SELECT start_seq FROM segments WHERE session_id = ? AND end_seq IS NULL').get(sid)
          if (!open) {
            const boundary = this.#lastBoundary(db, sid)
            const start = at !== null ? Math.max(boundary, at) : boundary
            this.#openSegment(db, sid, ensured.cur.work_id, start, now)
          }
        }
        const open = db.prepare('SELECT start_seq, end_seq FROM segments WHERE session_id = ? AND end_seq IS NULL').get(sid)
        return this.#view(db, ensured.row, sid, ensured.cur.seq ?? 0, open ? mapSegment(open) : null, false)
      })
    } catch (error) { return failure(error) }
  }

  /** 某会话在某工作上的事件段：[{start,end}]，end=null 为开放段。 */
  segments(sessionId, workId) {
    if (!isSession(sessionId) || !isUuid(workId)) return []
    return this.#read((db) => {
      if (!db) return []
      return db.prepare('SELECT start_seq, end_seq FROM segments WHERE session_id = ? AND work_id = ? ORDER BY start_seq ASC').all(sessionId, workId).map(mapSegment)
    })
  }

  /** 事件序号 seq 落在哪个段（不建默认工作、不修改状态）：{workId,sessionId,seq,segment} 或 null。 */
  at(sessionId, seq) {
    if (!isSession(sessionId) || !Number.isSafeInteger(seq) || seq < 0) return null
    return this.#read((db) => {
      if (!db) return null
      const seg = db.prepare('SELECT work_id, start_seq, end_seq FROM segments WHERE session_id = ? AND start_seq <= ? AND (end_seq IS NULL OR end_seq > ?) ORDER BY start_seq DESC LIMIT 1').get(sessionId, seq, seq)
      return seg ? { workId: seg.work_id, sessionId, seq, segment: mapSegment(seg) } : null
    })
  }

  /** 读权限视图：任何会话可读；isOwner/canWrite/writeGrant/canDiscuss/invited 告诉调用者能做什么。 */
  access(readerSessionId, workId, withGrantStamp = false) {
    try {
      const sid = requireSession(readerSessionId)
      const wid = requireUuid(workId)
      return this.#read((db) => {
        if (!db) return fail('WORK_NOT_FOUND')
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        const w = a.work
        const live = w.state !== 'ended'
        return {
          ok: true, workId: w.workId, ownerSessionId: w.ownerSessionId, title: w.title, state: w.state,
          sourceWorkId: w.sourceWorkId, isOwner: a.isOwner, invited: a.invited,
          ...(withGrantStamp ? { grantStamp: a.invited ? a.member.granted_at : null } : {}),
          canWrite: a.canWrite && live, writeGrant: !a.isOwner && a.writeGrant && live,
          canDiscuss: a.canDiscuss && live, createdAt: w.createdAt, updatedAt: w.updatedAt, endedAt: w.endedAt,
        }
      })
    } catch (error) { return failure(error) }
  }

  /**
   * 所有者邀请子会话 / 授写权。只有显式 write === true 才给写权（追加引用与切换）；
   * 省略或 false 是 read-only 邀请：可追加常设讨论，但不能改主状态、不能加/退引用。
   */
  grant(ownerSessionId, workId, childSessionId, write = false, expectedGrant) {
    try {
      const owner = requireSession(ownerSessionId)
      const wid = requireUuid(workId)
      const child = requireSession(childSessionId)
      if (write !== undefined && typeof write !== 'boolean') throwCode('INVALID_ARGS')
      if (child === owner) throwCode('INVALID_ARGS')
      const allowWrite = write === true
      return this.#write((db) => {
        const a = this.#access(db, owner, wid)
        if (!a.ok) return a
        if (!a.isOwner) return fail('NOT_OWNER')
        if (a.work.state === 'ended') return fail('WORK_ENDED')
        const existing = db.prepare('SELECT role, granted_at, revoked_at FROM members WHERE work_id = ? AND session_id = ?').get(wid, child)
        if (existing && existing.role === 'owner') return fail('INVALID_ARGS')
        const activeStamp = existing?.revoked_at === null ? existing.granted_at : null
        if (expectedGrant !== undefined && activeStamp !== expectedGrant) return fail('GRANT_CHANGED')
        // Per-member logical milliseconds disambiguate successive decisions in the same tick.
        const now = Math.max(Date.now(), (existing?.granted_at ?? 0) + 1)
        if (existing) {
          db.prepare('UPDATE members SET can_write = ?, granted_by = ?, granted_at = ?, revoked_by = NULL, revoked_at = NULL WHERE work_id = ? AND session_id = ?').run(allowWrite ? 1 : 0, owner, now, wid, child)
        } else {
          db.prepare('INSERT INTO members (work_id, session_id, role, can_write, granted_by, granted_at) VALUES (?, ?, ?, ?, ?, ?)').run(wid, child, 'collab', allowWrite ? 1 : 0, owner, now)
        }
        return { ok: true, workId: wid, sessionId: child, ownerSessionId: owner, write: allowWrite, readOnly: !allowWrite,
          ...(expectedGrant !== undefined ? { grantStamp: now } : {}) }
      })
    } catch (error) { return failure(error) }
  }

  /**
   * 所有者撤回邀请/写权。撤权后子会话的迟到写入在事务内被拒；
   * 关闭其在途开放段时只用子会话自己的最后序号，绝不用所有者/父会话的序号。
   */
  revoke(ownerSessionId, workId, childSessionId, expectedGrant) {
    try {
      const owner = requireSession(ownerSessionId)
      const wid = requireUuid(workId)
      const child = requireSession(childSessionId)
      if (child === owner) throwCode('INVALID_ARGS')
      return this.#write((db) => {
        const a = this.#access(db, owner, wid)
        if (!a.ok) return a
        if (!a.isOwner) return fail('NOT_OWNER')
        const member = db.prepare('SELECT * FROM members WHERE work_id = ? AND session_id = ?').get(wid, child)
        if (!member || member.role !== 'collab') return fail('NOT_GRANTED')
        if (member.revoked_at !== null) return { ok: true, workId: wid, sessionId: child, already: true }
        if (expectedGrant !== undefined && member.granted_at !== expectedGrant) return fail('GRANT_CHANGED')
        const now = Date.now()
        db.prepare('UPDATE members SET can_write = 0, revoked_by = ?, revoked_at = ? WHERE work_id = ? AND session_id = ?').run(owner, now, wid, child)
        const open = db.prepare('SELECT start_seq FROM segments WHERE session_id = ? AND work_id = ? AND end_seq IS NULL').get(child, wid)
        const cur = db.prepare('SELECT work_id, seq FROM session_current WHERE session_id = ?').get(child)
        let closedSegment = null
        if (open) {
          const ownSeq = cur && cur.work_id === wid ? cur.seq : null
          const end = Math.max(open.start_seq, ownSeq ?? open.start_seq)
          db.prepare('UPDATE segments SET end_seq = ? WHERE session_id = ? AND work_id = ? AND start_seq = ?').run(end, child, wid, open.start_seq)
          closedSegment = { start: open.start_seq, end }
        }
        if (cur && cur.work_id === wid) db.prepare('DELETE FROM session_current WHERE session_id = ?').run(child)
        return { ok: true, workId: wid, sessionId: child, already: false, segment: closedSegment }
      })
    } catch (error) { return failure(error) }
  }

  // ---------- 工作生命周期与会话切换 ----------

  #switchInTx(db, sid, wid, at) {
    const a = this.#access(db, sid, wid)
    if (!a.ok) return a
    if (!a.canWrite) return fail('FORBIDDEN')
    if (a.work.state === 'ended') return fail('WORK_ENDED')
    if (a.work.state === 'suspended') return fail('WORK_SUSPENDED')
    const boundary = this.#lastBoundary(db, sid)
    if (at !== null && at < boundary) return fail('SEQ_OUT_OF_ORDER')
    const now = Date.now()
    let cur = db.prepare('SELECT work_id, seq FROM session_current WHERE session_id = ?').get(sid)
    const open = db.prepare('SELECT work_id, start_seq FROM segments WHERE session_id = ? AND end_seq IS NULL').get(sid)
    if (cur && cur.work_id === wid && open) {
      if (at > cur.seq) db.prepare('UPDATE session_current SET seq = ?, updated_at = ? WHERE session_id = ?').run(at, now, sid)
      return { ...this.#view(db, a.row, sid, at, mapSegment(open), false), already: true }
    }
    // 会话首次有工作状态：先留下默认工作 [0, at)，覆盖这次切点之前的会话历史（包括先 switch/create）。
    if (!cur && !this.#hasSegments(db, sid)) {
      const ensured = this.#ensureCurrent(db, sid, at, now)
      cur = ensured.cur
    } else if (cur && at !== null && at > cur.seq) {
      db.prepare('UPDATE session_current SET seq = ?, updated_at = ? WHERE session_id = ?').run(at, now, sid)
      cur.seq = at
    }
    const point = at ?? Math.max(cur?.seq ?? 0, boundary)
    this.#closeOpen(db, sid, point)
    db.prepare('INSERT INTO session_current (session_id, work_id, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET work_id = excluded.work_id, seq = excluded.seq, updated_at = excluded.updated_at').run(sid, wid, point, now)
    this.#openSegment(db, sid, wid, point, now)
    const row = db.prepare('SELECT * FROM works WHERE work_id = ?').get(wid)
    return this.#view(db, row, sid, point, { start: point, end: null }, false)
  }

  switch(sessionId, workId, seq) {
    try {
      const sid = requireSession(sessionId)
      const wid = requireUuid(workId)
      const at = requireOptSeq(seq)
      return this.#write((db) => {
        if (at === null) {
          const cur = db.prepare('SELECT seq FROM session_current WHERE session_id = ?').get(sid)
          const point = Math.max(cur?.seq ?? 0, this.#lastBoundary(db, sid))
          return this.#switchInTx(db, sid, wid, point)
        }
        return this.#switchInTx(db, sid, wid, at)
      })
    } catch (error) { return failure(error) }
  }

  suspend(actorSessionId, workId, seq) {
    try {
      const sid = requireSession(actorSessionId)
      const wid = requireUuid(workId)
      const at = requireOptSeq(seq)
      return this.#write((db) => {
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        if (!a.isOwner) return fail('NOT_OWNER')
        if (a.work.state === 'ended') return fail('WORK_ENDED')
        if (a.work.state === 'suspended') return { ok: true, workId: wid, state: 'suspended', already: true }
        const now = Date.now()
        db.prepare('UPDATE works SET state = ?, updated_at = ? WHERE work_id = ?').run('suspended', now, wid)
        const closed = this.#closeWorkSegments(db, wid, at, sid)
        return { ok: true, workId: wid, state: 'suspended', already: false, closed }
      })
    } catch (error) { return failure(error) }
  }

  /** 所有者恢复挂起的工作，并把所有者会话切回该工作（开新段）。 */
  resume(actorSessionId, workId, seq) {
    try {
      const sid = requireSession(actorSessionId)
      const wid = requireUuid(workId)
      const at = requireOptSeq(seq)
      return this.#write((db) => {
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        if (!a.isOwner) return fail('NOT_OWNER')
        if (a.work.state === 'ended') return fail('WORK_ENDED')
        const now = Date.now()
        const boundary = this.#lastBoundary(db, sid)
        if (at !== null && at < boundary) return fail('SEQ_OUT_OF_ORDER')
        // 首次有工作状态的会话：先留下默认工作与之前历史，再切回目标工作。
        if (!this.#hasSegments(db, sid)) this.#ensureCurrent(db, sid, at, now)
        const wasSuspended = a.work.state === 'suspended'
        if (wasSuspended) db.prepare('UPDATE works SET state = ?, updated_at = ? WHERE work_id = ?').run('active', now, wid)
        const cur = db.prepare('SELECT seq FROM session_current WHERE session_id = ?').get(sid)
        let point = at ?? Math.max(cur?.seq ?? 0, boundary)
        if (point < boundary) point = boundary
        this.#closeOpen(db, sid, point)
        db.prepare('INSERT INTO session_current (session_id, work_id, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET work_id = excluded.work_id, seq = excluded.seq, updated_at = excluded.updated_at').run(sid, wid, point, now)
        this.#openSegment(db, sid, wid, point, now)
        const row = db.prepare('SELECT * FROM works WHERE work_id = ?').get(wid)
        return { ...this.#view(db, row, sid, point, { start: point, end: null }, false), wasSuspended }
      })
    } catch (error) { return failure(error) }
  }

  end(actorSessionId, workId, seq) {
    try {
      const sid = requireSession(actorSessionId)
      const wid = requireUuid(workId)
      const at = requireOptSeq(seq)
      return this.#write((db) => {
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        if (!a.isOwner) return fail('NOT_OWNER')
        if (a.work.state === 'ended') return { ok: true, workId: wid, state: 'ended', already: true }
        const now = Date.now()
        db.prepare('UPDATE works SET state = ?, updated_at = ?, ended_at = ? WHERE work_id = ?').run('ended', now, now, wid)
        const closed = this.#closeWorkSegments(db, wid, at, sid)
        db.prepare('DELETE FROM session_current WHERE work_id = ?').run(wid)
        return { ok: true, workId: wid, state: 'ended', already: false, closed }
      })
    } catch (error) { return failure(error) }
  }

  /** 新建工作并切为当前（关闭当前开放段，开新段）。 */
  create(sessionId, { title, seq } = {}) {
    try {
      const sid = requireSession(sessionId)
      const t = normalizeTitle(title, DEFAULT_NEW_TITLE)
      const at = requireOptSeq(seq)
      return this.#write((db) => {
        const now = Date.now()
        const boundary = this.#lastBoundary(db, sid)
        if (at !== null && at < boundary) return fail('SEQ_OUT_OF_ORDER')
        // 先 create 也要留下默认工作：默认工作覆盖 [0, at) 的之前历史；新工作从 at 起算。
        if (!this.#hasSegments(db, sid)) this.#ensureCurrent(db, sid, at, now)
        const cur = db.prepare('SELECT seq FROM session_current WHERE session_id = ?').get(sid)
        const point = at ?? Math.max(cur?.seq ?? 0, boundary)
        const workId = this.#createWork(db, sid, t, null, now)
        this.#closeOpen(db, sid, point)
        db.prepare('INSERT INTO session_current (session_id, work_id, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET work_id = excluded.work_id, seq = excluded.seq, updated_at = excluded.updated_at').run(sid, workId, point, now)
        this.#openSegment(db, sid, workId, point, now)
        const row = db.prepare('SELECT * FROM works WHERE work_id = ?').get(workId)
        return this.#view(db, row, sid, point, { start: point, end: null }, false)
      })
    } catch (error) { return failure(error) }
  }

  /**
   * 跨会话/续做：为调用会话新建一个工作，sourceWorkId 指向来源工作；
   * 来源工作保持只读来源，不转移、不回写。
   */
  continueWork(sessionId, sourceWorkId, { title, seq } = {}) {
    try {
      const sid = requireSession(sessionId)
      const srcId = requireUuid(sourceWorkId)
      const at = requireOptSeq(seq)
      if (title !== undefined && title !== null && typeof title !== 'string') throwCode('INVALID_ARGS')
      return this.#write((db) => {
        const source = db.prepare('SELECT * FROM works WHERE work_id = ?').get(srcId)
        if (!source) return fail('WORK_NOT_FOUND')
        const wanted = title === undefined || title === null ? truncateTitle(source.title + '（续）') : title
        const t = normalizeTitle(wanted, truncateTitle(source.title + '（续）'))
        const now = Date.now()
        const boundary = this.#lastBoundary(db, sid)
        if (at !== null && at < boundary) return fail('SEQ_OUT_OF_ORDER')
        // 续接也先留下默认工作与之前历史（新会话首次交互时）。
        if (!this.#hasSegments(db, sid)) this.#ensureCurrent(db, sid, at, now)
        const cur = db.prepare('SELECT seq FROM session_current WHERE session_id = ?').get(sid)
        const point = at ?? Math.max(cur?.seq ?? 0, boundary)
        const workId = this.#createWork(db, sid, t, srcId, now)
        this.#closeOpen(db, sid, point)
        db.prepare('INSERT INTO session_current (session_id, work_id, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET work_id = excluded.work_id, seq = excluded.seq, updated_at = excluded.updated_at').run(sid, workId, point, now)
        this.#openSegment(db, sid, workId, point, now)
        const row = db.prepare('SELECT * FROM works WHERE work_id = ?').get(workId)
        return this.#view(db, row, sid, point, { start: point, end: null }, false)
      })
    } catch (error) { return failure(error) }
  }

  // ---------- 列表 / 详情 / 引用 / 讨论 ----------

  list(sessionId, { state, limit } = {}) {
    try {
      const sid = requireSession(sessionId)
      if (state !== undefined && state !== null && !STATES.includes(state)) throwCode('INVALID_ARGS')
      const lim = limit === undefined || limit === null ? 50 : limit
      if (!Number.isSafeInteger(lim) || lim < 1 || lim > MAX_LIST) throwCode('INVALID_ARGS')
      return this.#read((db) => {
        if (!db) return { ok: true, items: [], total: 0, limit: lim }
        const rows = state
          ? db.prepare('SELECT * FROM works WHERE state = ? ORDER BY updated_at DESC, created_at DESC LIMIT ?').all(state, lim)
          : db.prepare('SELECT * FROM works ORDER BY updated_at DESC, created_at DESC LIMIT ?').all(lim)
        const totalRow = state ? db.prepare('SELECT count(*) AS n FROM works WHERE state = ?').get(state) : db.prepare('SELECT count(*) AS n FROM works').get()
        const cur = db.prepare('SELECT work_id FROM session_current WHERE session_id = ?').get(sid)
        const items = rows.map((row) => {
          const a = this.#access(db, sid, row.work_id)
          return {
            workId: row.work_id, title: row.title, state: row.state, ownerSessionId: row.owner_session,
            sourceWorkId: row.source_work_id ?? null, createdAt: row.created_at, updatedAt: row.updated_at, endedAt: row.ended_at ?? null,
            isOwner: a.isOwner, canWrite: a.canWrite && row.state !== 'ended', canDiscuss: a.canDiscuss && row.state !== 'ended', current: !!cur && cur.work_id === row.work_id,
          }
        })
        return { ok: true, items, total: Number(totalRow?.n ?? items.length), limit: lim }
      })
    } catch (error) { return failure(error) }
  }

  // One strict, tombstone-aware snapshot per call. Never treat stale RAM as evidence.
  async #snapshot() {
    try { return await this.#store.readPointerView() } catch { return null }
  }

  async #validityOf(ref, view, reader) {
    if (!view) return 'unknown'
    const look = (id) => view.records.get(id)
    if (ref.kind === 'memory' || ref.kind === 'task') {
      const rec = look(ref.resolvedId || ref.target)
      if (!rec) return 'missing'
      if (rec.source === 'deprecated' || rec.supersededBy) return 'deprecated'
      if (ref.kind === 'task' && Array.isArray(rec.tags) && rec.tags.includes('closed')) return 'closed'
      return 'valid'
    }
    if (!this.#pointerStore || ref.target.startsWith('ptr:session/')) return 'unknown'
    try {
      const res = await this.#pointerStore.resolve(ref.target, { sessionId: reader, maintainer: false }, view.lookup)
      if (!res?.ok) {
        if (res?.code === 'TARGET_DEPRECATED') return 'deprecated'
        if (res?.code === 'TARGET_MISSING') return 'missing'
        return 'unresolved'
      }
      if (ref.resolvedId && res.targetId !== ref.resolvedId) return 'changed'
      const rec = look(res.targetId)
      if (!rec) return 'missing'
      if (rec.source === 'deprecated' || rec.supersededBy) return 'deprecated'
      return 'valid'
    } catch { return 'unresolved' }
  }

  async detail(readerSessionId, workId) {
    try {
      const sid = requireSession(readerSessionId)
      const wid = requireUuid(workId)
      const base = this.#read((db) => {
        if (!db) return fail('WORK_NOT_FOUND')
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        const members = db.prepare("SELECT * FROM members WHERE work_id = ? ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, session_id").all(wid).map(mapMember)
        const refs = db.prepare('SELECT * FROM refs WHERE work_id = ? ORDER BY added_at ASC, ref_id ASC').all(wid).map(mapRef)
        const posts = db.prepare('SELECT * FROM discussion WHERE work_id = ? ORDER BY seq ASC').all(wid).map(mapPost)
        const segs = db.prepare('SELECT session_id, start_seq, end_seq FROM segments WHERE work_id = ? ORDER BY session_id, start_seq').all(wid)
          .map((r) => ({ sessionId: r.session_id, start: r.start_seq, end: r.end_seq ?? null }))
        return { ok: true, work: a.work, isOwner: a.isOwner, canWrite: a.canWrite && a.work.state !== 'ended', canDiscuss: a.canDiscuss && a.work.state !== 'ended', members, refs, posts, segs }
      })
      if (!base.ok) return base
      const view = base.refs.length ? await this.#snapshot() : null
      const annotate = async (refs) => {
        const out = []
        for (const ref of refs) out.push({ ...ref, validity: await this.#validityOf(ref, view, sid) })
        return out
      }
      const references = await annotate(base.refs.filter((r) => r.status === 'active'))
      const history = await annotate(base.refs.filter((r) => r.status !== 'active'))
      const recent = base.posts.slice(-20)
      return {
        ok: true, work: base.work, isOwner: base.isOwner, canWrite: base.canWrite, canDiscuss: base.canDiscuss,
        members: base.members, references, history,
        discussion: { total: base.posts.length, items: recent },
        segments: base.segs,
      }
    } catch (error) { return failure(error) }
  }

  async addReference(sessionId, workId, { kind, target, note } = {}) {
    try {
      const sid = requireSession(sessionId)
      const wid = requireUuid(workId)
      const k = normalizeRefKind(kind)
      let rawTarget = normalizeTarget(k, target)
      const safeNote = normalizeNote(note)
      let resolvedId = null
      const view = await this.#snapshot()
      if (!view) throwCode('STORE_UNAVAILABLE')
      const memories = view.records
      if (k === 'memory') {
        const rec = memories?.get?.(rawTarget)
        if (!rec || rec.source === 'deprecated' || rec.supersededBy) throwCode('INVALID_TARGET')
        resolvedId = rawTarget
      } else if (k === 'task') {
        const graph = this.#store.findTaskGraph(rawTarget, memories)
        if (!graph || graph.source === 'deprecated' || graph.supersededBy) throwCode('INVALID_TARGET')
        resolvedId = graph.id
      } else {
        const parsed = parsePointerRef(rawTarget)
        if (!parsed?.ok || !['global', 'session', 'session-id'].includes(parsed.scope)) throwCode('INVALID_TARGET')
        if (!this.#pointerStore) throwCode('STORE_UNAVAILABLE')
        const actor = { sessionId: sid, maintainer: false }
        const res = await this.#pointerStore.resolve(rawTarget, actor, view.lookup)
        if (!res?.ok || !res.targetId) throwCode('INVALID_TARGET')
        resolvedId = res.targetId
        if (parsed.scope === 'session') {
          // Never publish an actor-relative path in a globally readable workspace.
          rawTarget = 'ptr:session-id/' + res.pointerId + (parsed.rev ? '@' + parsed.rev : '') + (parsed.key ? '#' + parsed.key : '')
          const shared = await this.#pointerStore.resolve(rawTarget, actor, view.lookup)
          if (!shared?.ok || shared.targetId !== resolvedId) throwCode('INVALID_TARGET')
        }
      }
      return this.#write((db) => {
        view.check()
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        if (!a.canWrite) return fail('FORBIDDEN')
        if (a.work.state === 'ended') return fail('WORK_ENDED')
        const refId = randomUUID()
        const now = Date.now()
        db.prepare('INSERT INTO refs (ref_id, work_id, kind, target, resolved_id, note, status, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(refId, wid, k, rawTarget, resolvedId, safeNote, 'active', sid, now)
        return { ok: true, workId: wid, refId, kind: k, target: rawTarget, resolvedId, note: safeNote, status: 'active', addedBy: sid, addedAt: now }
      })
    } catch (error) { return failure(error) }
  }

  retireReference(sessionId, workId, refId, reason) {
    try {
      const sid = requireSession(sessionId)
      const wid = requireUuid(workId)
      const rid = requireUuid(refId)
      const why = normalizeReason(reason)
      return this.#write((db) => {
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        if (!a.canWrite) return fail('FORBIDDEN')
        if (a.work.state === 'ended') return fail('WORK_ENDED')
        const row = db.prepare('SELECT * FROM refs WHERE ref_id = ? AND work_id = ?').get(rid, wid)
        if (!row) return fail('REF_NOT_FOUND')
        if (row.status !== 'active') return { ok: true, workId: wid, refId: rid, status: row.status, already: true }
        const now = Date.now()
        db.prepare('UPDATE refs SET status = ?, retired_by = ?, retired_at = ?, retired_reason = ? WHERE ref_id = ? AND work_id = ?').run('retired', sid, now, why, rid, wid)
        return { ok: true, workId: wid, refId: rid, status: 'retired', already: false }
      })
    } catch (error) { return failure(error) }
  }

  discussion(workId, { after, limit } = {}) {
    try {
      const wid = requireUuid(workId)
      const aft = after === undefined || after === null ? 0 : after
      if (!Number.isSafeInteger(aft) || aft < 0) throwCode('INVALID_ARGS')
      const lim = limit === undefined || limit === null ? 10 : limit
      if (!Number.isSafeInteger(lim) || lim < 1 || lim > MAX_DISCUSSION_PAGE) throwCode('INVALID_ARGS')
      return this.#read((db) => {
        if (!db) return fail('WORK_NOT_FOUND')
        const row = db.prepare('SELECT work_id FROM works WHERE work_id = ?').get(wid)
        if (!row) return fail('WORK_NOT_FOUND')
        const rows = db.prepare('SELECT * FROM discussion WHERE work_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?').all(wid, aft, lim + 1).map(mapPost)
        const hasMore = rows.length > lim
        const items = hasMore ? rows.slice(0, lim) : rows
        const total = Number(db.prepare('SELECT count(*) AS n FROM discussion WHERE work_id = ?').get(wid)?.n ?? 0)
        return { ok: true, workId: wid, items, total, hasMore, nextAfter: items.length ? items[items.length - 1].seq : aft }
      })
    } catch (error) { return failure(error) }
  }

  async discuss(sessionId, workId, { memoryId, note, replyTo } = {}) {
    try {
      const sid = requireSession(sessionId)
      const wid = requireUuid(workId)
      const mid = requireUuid(memoryId)
      const safeNote = normalizeNote(note)
      let reply = null
      if (replyTo !== undefined && replyTo !== null) {
        if (!Number.isSafeInteger(replyTo) || replyTo < 1) throwCode('INVALID_ARGS')
        reply = replyTo
      }
      const view = await this.#snapshot()
      if (!view) throwCode('STORE_UNAVAILABLE')
      const rec = view.lookup(mid)
      if (!rec) throwCode('MEMORY_NOT_FOUND')
      if (rec.source === 'deprecated' || rec.supersededBy) throwCode('MEMORY_DEPRECATED')
      if (rec.sessionId !== sid) throwCode('NOT_AUTHOR')
      return this.#write((db) => {
        view.check()
        const a = this.#access(db, sid, wid)
        if (!a.ok) return a
        // 受邀 read-only 也能讨论；写权只控制引用/切换与主状态。
        if (!a.canDiscuss) return fail('FORBIDDEN')
        if (a.work.state === 'ended') return fail('WORK_ENDED')
        const maxRow = db.prepare('SELECT MAX(seq) AS m FROM discussion WHERE work_id = ?').get(wid)
        const next = Number(maxRow?.m ?? 0) + 1
        if (reply !== null) {
          const parent = db.prepare('SELECT seq FROM discussion WHERE work_id = ? AND seq = ?').get(wid, reply)
          if (!parent) return fail('REPLY_NOT_FOUND')
        }
        const now = Date.now()
        db.prepare('INSERT INTO discussion (work_id, seq, memory_id, author_session, reply_to, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(wid, next, mid, sid, reply, safeNote, now)
        return { ok: true, workId: wid, seq: next, memoryId: mid, authorSessionId: sid, replyTo: reply, note: safeNote, createdAt: now }
      })
    } catch (error) { return failure(error) }
  }
}

export function createWorkspaces({ store, pointerStore = null, busyMs = 1500 } = {}) {
  return new Workspaces({ store, pointerStore, busyMs })
}

// ---------- mnemos_work 普通工具 ----------

// 工具不接收模型传的 seq：切段边界只取宿主 exec.agent.session.seq（下一个 seq）。
const FIELD_BY_ACTION = new Map([
  ['current', new Set()],
  ['create', new Set(['title'])],
  ['list', new Set(['state', 'limit'])],
  ['detail', new Set(['workId'])],
  ['switch', new Set(['workId'])],
  ['suspend', new Set(['workId'])],
  ['resume', new Set(['workId'])],
  ['end', new Set(['workId'])],
  ['continue', new Set(['workId', 'title'])],
  ['grant', new Set(['workId', 'sessionId', 'write'])],
  ['revoke', new Set(['workId', 'sessionId'])],
  ['add_ref', new Set(['workId', 'kind', 'target', 'note'])],
  ['retire_ref', new Set(['workId', 'refId', 'reason'])],
  ['discussion', new Set(['workId', 'after', 'limit'])],
  ['discuss', new Set(['workId', 'memoryId', 'note', 'replyTo'])],
])
const SEQ_ACTIONS = new Set(['current', 'create', 'switch', 'suspend', 'resume', 'end', 'continue'])

const WORK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: {
    ok: { type: 'boolean' },
    code: { type: 'string' },
    workId: { type: 'string' },
    sessionId: { type: 'string' },
    ownerSessionId: { type: 'string' },
    title: { type: 'string' },
    state: { type: 'string' },
    sourceWorkId: {},
    seq: {},
    segment: {},
    items: { type: 'array' },
    total: {},
    limit: {},
    work: { type: 'object', additionalProperties: false, required: ['workId','ownerSessionId','state'], properties: {
      workId: { type:'string' }, ownerSessionId: { type:'string' }, title: { type:'string' }, state: { type:'string' },
      createdAt: { type:'integer' }, updatedAt: { type:'integer' }, endedAt: { type:'integer' }, sourceWorkId: { type:'string' },
    } },
    members: { type: 'array' },
    references: { type: 'array' },
    history: { type: 'array' },
    discussion: { type:'object', additionalProperties:false, required:['total','items'], properties: { total:{type:'integer'}, items:{type:'array'} } },
    segments: { type: 'array' },
    refId: { type: 'string' },
    kind: { type: 'string' },
    target: { type: 'string' },
    resolvedId: {},
    note: { type: 'string' },
    memoryId: { type: 'string' },
    replyTo: {},
    after: {},
    nextAfter: {},
    hasMore: { type: 'boolean' },
    already: { type: 'boolean' },
    write: { type: 'boolean' },
    isOwner: { type: 'boolean' },
    canWrite: { type: 'boolean' },
    canDiscuss: { type: 'boolean' },
    invited: { type: 'boolean' },
    readOnly: { type: 'boolean' },
    historical: { type: 'boolean' },
    wasSuspended: { type: 'boolean' },
    closed: {},
    status: { type: 'string' },
    addedBy: { type: 'string' },
    addedAt: {},
    createdAt: {},
  },
}

function toolSession(exec) {
  const session = exec?.agent?.session
  if (!session || !isSession(session.id)) return null
  const seq = Number.isSafeInteger(session.seq) && session.seq >= 0 ? session.seq : null
  return { id: session.id, seq }
}

function renderWork(args, value) {
  if (!value || value.ok === false) {
    return [{ type: 'text', text: '工作空间操作失败：' + (value && value.code ? value.code : 'UNKNOWN') }]
  }
  if (args && args.action === 'list') {
    const lines = ['工作空间列表（共 ' + (value.total ?? (value.items || []).length) + '）：']
    for (const it of value.items || []) {
      lines.push('- ' + it.workId + ' ［' + it.state + '］' + it.title + ' · 所有者 ' + it.ownerSessionId +
        (it.isOwner ? '（你）' : '') + (it.current ? ' · 当前' : '') + (it.canWrite ? ' · 可写' : it.canDiscuss ? ' · 可讨论(只读)' : ' · 只读'))
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (args && args.action === 'detail') {
    const w = value.work
    const lines = [
      '工作 ' + w.workId + ' ［' + w.state + '］' + w.title,
      '所有者：' + w.ownerSessionId + (w.sourceWorkId ? ' · 续自 ' + w.sourceWorkId : ''),
      '权限：' + (value.isOwner ? '所有者' : value.canWrite ? '协作可写' : value.canDiscuss ? '受邀可讨论（只读）' : '只读'),
    ]
    lines.push('成员：' + (value.members || []).map((m) => m.sessionId + '(' + m.role + (m.revokedAt ? ',已撤' : m.write ? ',可写+讨论' : m.discuss ? ',可讨论(只读)' : ',只读') + ')').join('、'))
    lines.push('有效引用：' + ((value.references || []).length ? '' : '无'))
    for (const r of value.references || []) {
      lines.push('  ' + r.refId + ' [' + r.kind + '] ' + r.target + (r.resolvedId && r.resolvedId !== r.target ? ' → ' + r.resolvedId : '') +
        ' · ' + (r.validity || 'unknown') + (r.note ? ' · ' + r.note : ''))
    }
    lines.push('历史引用：' + ((value.history || []).length ? '' : '无'))
    for (const r of value.history || []) {
      lines.push('  ' + r.refId + ' [' + r.kind + '] ' + r.target + ' · 已失效' + (r.retiredReason ? ' · ' + r.retiredReason : ''))
    }
    const d = value.discussion || { total: 0, items: [] }
    lines.push('讨论（共 ' + d.total + ' 条，显示最近 ' + d.items.length + '）：')
    for (const p of d.items) {
      lines.push('  #' + p.seq + ' ' + p.authorSessionId + ' → ' + p.memoryId + (p.replyTo ? ' 回复#' + p.replyTo : '') + (p.note ? ' · ' + p.note : ''))
    }
    lines.push('工作段：' + ((value.segments || []).length ? '' : '无'))
    for (const s of value.segments || []) lines.push('  ' + s.sessionId + ' [' + s.start + ', ' + (s.end === null ? '开放' : s.end) + ')')
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (args && args.action === 'discussion' && Array.isArray(value.items)) {
    const lines = ['工作讨论 ' + value.workId + '（共 ' + value.total + ' 条）：']
    for (const p of value.items) {
      lines.push('#' + p.seq + ' ' + p.authorSessionId + ' → ' + p.memoryId + (p.replyTo ? ' 回复#' + p.replyTo : '') + (p.note ? ' · ' + p.note : ''))
    }
    if (value.hasMore) lines.push('有下一页；after=' + value.nextAfter)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const lines = []
  if (value.workId) lines.push('工作 ' + value.workId + (value.title ? '「' + value.title + '」' : '') + (value.state ? ' ［' + value.state + '］' : ''))
  if (value.sessionId) lines.push('会话：' + value.sessionId + (value.ownerSessionId ? ' · 所有者：' + value.ownerSessionId : ''))
  if (typeof value.seq === 'number') lines.push('事件序号：' + value.seq)
  if (value.segment) lines.push('工作段：[' + value.segment.start + ', ' + (value.segment.end === null ? '开放' : value.segment.end) + ')')
  return [{ type: 'text', text: lines.length ? lines.join('\n') : '操作成功' }]
}

function makeWorkTool(ws) {
  return {
    name: 'mnemos_work',
    description: '会话工作空间：current 默认；create、switch、resume、continue 切段，不重置。其余操作传 workId（list 除外）。同库可读，所有者管状态和授权，讨论独立于任务。见 work.space。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: [...FIELD_BY_ACTION.keys()] },
        workId: { type: 'string', description: 'continue 填来源工作号' },
        sessionId: { type: 'string', description: 'grant/revoke 的子会话' },
        write: { type: 'boolean', description: '仅 true 授写，默认只邀讨论' },
        title: { type: 'string', description: 'create/continue' },
        state: { type: 'string', enum: [...STATES] },
        limit: { type: 'integer' },
        after: { type: 'integer' },
        kind: { type: 'string', enum: [...REF_KINDS] },
        target: { type: 'string', description: 'add_ref 的记忆 UUID、指针或任务号' },
        note: { type: 'string' },
        refId: { type: 'string', description: 'retire_ref' },
        reason: { type: 'string' },
        memoryId: { type: 'string', description: 'discuss 限本人记忆' },
        replyTo: { type: 'integer' },
      },
    },
    output: {
      schema: WORK_OUTPUT_SCHEMA,
      render(_args, value) { return renderWork(_args, value) },
    },
    timeoutMs: 10000,
    async execute(args, exec) {
      try {
        if (!args || typeof args !== 'object' || Array.isArray(args)) return fail('INVALID_ARGS')
        const action = args.action
        const fields = typeof action === 'string' ? FIELD_BY_ACTION.get(action) : null
        if (!fields) return fail('INVALID_ARGS')
        for (const key of Object.keys(args)) {
          if (key !== 'action' && !fields.has(key)) return fail('INVALID_ARGS')
        }
        const host = toolSession(exec)
        if (!host) return fail('UNAVAILABLE')
        const sid = host.id
        if (SEQ_ACTIONS.has(action) && host.seq === null) return fail('UNAVAILABLE')
        const seq = host.seq
        switch (action) {
          case 'current': return await ws.current(sid, seq)
          case 'create': return ws.create(sid, { title: args.title, seq })
          case 'list': return ws.list(sid, { state: args.state, limit: args.limit })
          case 'detail': return await ws.detail(sid, args.workId)
          case 'switch': return ws.switch(sid, args.workId, seq)
          case 'suspend': return ws.suspend(sid, args.workId, seq)
          case 'resume': return ws.resume(sid, args.workId, seq)
          case 'end': return ws.end(sid, args.workId, seq)
          case 'continue': return ws.continueWork(sid, args.workId, { title: args.title, seq })
          case 'grant': return ws.grant(sid, args.workId, args.sessionId, args.write === true)
          case 'revoke': return ws.revoke(sid, args.workId, args.sessionId)
          case 'add_ref': return await ws.addReference(sid, args.workId, { kind: args.kind, target: args.target, note: args.note })
          case 'retire_ref': return ws.retireReference(sid, args.workId, args.refId, args.reason)
          case 'discussion': return ws.discussion(args.workId, { after: args.after, limit: args.limit })
          case 'discuss': return await ws.discuss(sid, args.workId, { memoryId: args.memoryId, note: args.note, replyTo: args.replyTo })
          default: return fail('INVALID_ARGS')
        }
      } catch (error) { return failure(error) }
    },
  }
}

export { WORK_OUTPUT_SCHEMA }
