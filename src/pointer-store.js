import { closeSync, linkSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parsePointerRef } from './pointer-ref.js'
import { hasSecret } from './secret-patterns.js'
import { MAP_SCHEMA, MAP_EVENT_SCHEMA, MAP_KEY_INDEX, mapKey, getMap, getMapReplay, replayMap, mutateMap,
  historyMap, inspectMap, resolveMapKey, pageMap } from './pointer-map.js'

const APP_ID = 0x4d4e5054 // MNPT; distinct from generic SQLite DBs.
const REF_SCHEMA_VERSION = 1
const MAP_SCHEMA_VERSION = 2
const SHARED_SCHEMA_VERSION = 3
const VERSIONS = new Set([REF_SCHEMA_VERSION, MAP_SCHEMA_VERSION, SHARED_SCHEMA_VERSION])
// Creation and sharing are one transaction. Old session rows are never backfilled.
const SHARE_SCHEMA = `CREATE TABLE session_shares (
  pointer_id TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ref','map'))
) STRICT`
const MAX_REV = Number.MAX_SAFE_INTEGER
const MAX_OP_ID = 128
const MAX_REASON = 512
const MAX_SESSION = 256
const PREFIX = Buffer.from('SQLite format 3\0')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NON_TOKEN = /[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u
const NON_REASON = /[\p{Cc}\p{Cf}\p{Cs}]/u
const REF_ACTIONS = new Set(['create', 'set', 'close'])
const KEY_ACTIONS = new Set(['put', 'remove'])
const WRITE_ACTIONS = new Set([...REF_ACTIONS, ...KEY_ACTIONS])
const ATTACH_ACTIONS = new Set(['create', 'set', 'put'])
const EXTRA_FIELDS = new Map([
  ['create', ['type', 'target', 'opId', 'reason']],
  ['set', ['target', 'expectedRev', 'opId', 'reason']],
  ['put', ['key', 'target', 'expectedKeyRev', 'opId', 'reason']],
  ['remove', ['key', 'expectedKeyRev', 'opId', 'reason']],
  ['close', ['expectedRev', 'opId', 'reason']],
  ['inspect', ['key']], ['history', ['limit']], ['list', ['limit', 'cursor']],
])

// The current row is just a head. Its state/target, the history entry, and the
// idempotency receipt are all represented by the same immutable event row.
const POINTER_SCHEMA = `CREATE TABLE pointers (
  scope TEXT NOT NULL CHECK (scope IN ('global','session')),
  owner TEXT NOT NULL CHECK ((scope='global' AND owner='') OR (scope='session' AND owner<>'')),
  name TEXT NOT NULL,
  pointer_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND ${MAX_REV}),
  PRIMARY KEY (scope, owner, name),
  UNIQUE (pointer_id, scope),
  FOREIGN KEY (pointer_id, rev) REFERENCES events(pointer_id, rev) DEFERRABLE INITIALLY DEFERRED
) STRICT`
const EVENT_SCHEMA = `CREATE TABLE events (
  pointer_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND ${MAX_REV}),
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  op_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','set','close')),
  target TEXT,
  previous TEXT,
  reason TEXT,
  time INTEGER NOT NULL,
  PRIMARY KEY (pointer_id, rev),
  UNIQUE (scope, actor, op_id),
  FOREIGN KEY (pointer_id, scope) REFERENCES pointers(pointer_id, scope),
  CHECK ((action='create' AND rev=1 AND target IS NOT NULL AND previous IS NULL)
      OR (action='set' AND rev>1 AND target IS NOT NULL AND previous IS NOT NULL)
      OR (action='close' AND rev>1 AND target IS NULL AND previous IS NOT NULL))
) STRICT`

const fail = (code, currentRev) => currentRev === undefined ? { ok: false, code } : { ok: false, code, currentRev }
const isUuid = (v) => typeof v === 'string' && v.length === 36 && UUID.test(v)
const isRev = (v) => Number.isSafeInteger(v) && v > 0
const isToken = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !NON_TOKEN.test(v)
const isReason = (v) => typeof v === 'string' && v.length <= MAX_REASON && !NON_REASON.test(v)
const badStore = () => new Error('Invalid Mnemos pointer database')
let sqliteModule

function lstatOrAbsent(file) {
  try { return lstatSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

function realOrMissing(file) {
  try { return realpathSync.native(file) } catch (error) {
    if (error.code !== 'ENOENT' || lstatOrAbsent(file)) throw error
    const parent = dirname(file)
    if (parent === file) throw error
    return join(realOrMissing(parent), basename(file))
  }
}

/** The same memory file (including through an alias) uses the same sidecar. */
export function pointerFileFor(memoryFile) {
  if (typeof memoryFile !== 'string' || !memoryFile || memoryFile.includes('\0')) throw new TypeError('Expected a memory file path')
  return `${realOrMissing(resolve(memoryFile))}.pointers.sqlite`
}

function plainObject(v) {
  if (!v || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function parseRef(id, baseOnly) {
  // Bound hostile raw inputs before NFC as well as the parser's normalized bound.
  const ref = typeof id === 'string' && id.length <= 4096 ? parsePointerRef(id) : null
  if (!ref?.ok || !['global', 'session', 'session-id'].includes(ref.scope) ||
      (baseOnly && (ref.rev !== undefined || ref.key !== undefined))) return null
  return ref
}

function authorize(ref, actor, write) {
  if (!plainObject(actor) || !Object.hasOwn(actor, 'sessionId') || !Object.hasOwn(actor, 'maintainer')) return null
  const { sessionId, maintainer } = actor
  if (!isToken(sessionId, MAX_SESSION) || typeof maintainer !== 'boolean') return null
  // The host supplies the session. The old maintainer flag no longer grants or limits rights.
  if (write && ref.scope === 'session-id') return null
  return { sessionId, owner: ref.scope === 'session' ? sessionId : '' }
}

function parseWrite(args, key) {
  const { action, type, target, expectedRev, expectedKeyRev, opId, reason } = args
  const keyWrite = KEY_ACTIONS.has(action)
  if (action === 'create' && type !== 'ref' && type !== 'map') return fail('TYPE_MISMATCH')
  if (keyWrite ? !Number.isSafeInteger(expectedKeyRev) || expectedKeyRev < 0 : action !== 'create' && !isRev(expectedRev)) return fail('PRECONDITION_REQUIRED')
  if (!isToken(opId, MAX_OP_ID) || (Object.hasOwn(args, 'reason') && !isReason(reason))) return fail('INVALID_ARGS')
  const needsTarget = action === 'set' || action === 'put' || (action === 'create' && type === 'ref')
  if (needsTarget && !isUuid(target)) return fail('INVALID_TARGET')
  if (!needsTarget && Object.hasOwn(args, 'target')) return fail('INVALID_ARGS')
  return { ok: true, action, type, key, target: needsTarget ? target : null, expectedRev, expectedKeyRev, opId, reason: reason ?? null }
}

function sensitiveWrite(ref, identity, req) {
  return [ref.id, identity.sessionId, req.opId, req.reason, req.key].some((value) => value !== null && hasSecret(value))
}

function pointerRequest(args, actor) {
  if (!plainObject(args) || !Object.hasOwn(args, 'action')) return fail('INVALID_ARGS')
  const { action } = args
  const fields = EXTRA_FIELDS.get(action)
  if (!fields || Reflect.ownKeys(args).some((key) => !['action', 'id', ...fields].includes(key))) return fail('INVALID_ARGS')
  const ref = parseRef(Object.hasOwn(args, 'id') ? args.id : null, action !== 'list')
  if (!ref || ref.key !== undefined) return fail('INVALID_REF')
  const keyed = KEY_ACTIONS.has(action) || Object.hasOwn(args, 'key')
  const key = keyed ? mapKey(ref.id, args.key) : null
  if (keyed && key === null) return fail('INVALID_REF')
  if (action === 'create' && args.type === 'map' && mapKey(ref.id, 'x') === null) return fail('INVALID_REF')
  const write = WRITE_ACTIONS.has(action)
  const identity = authorize(ref, actor, write)
  return identity ? { ok: true, action, ref, key, write, identity } : fail('UNAVAILABLE')
}

function attachmentRequest(args, actor) {
  const base = pointerRequest(args, actor)
  if (!base.ok) return base
  if (!ATTACH_ACTIONS.has(base.action)) return fail('INVALID_ARGS')
  if (base.action === 'create' && args.type !== 'ref') return fail('TYPE_MISMATCH')
  const req = parseWrite(args, base.key)
  if (!req.ok) return req
  if (sensitiveWrite(base.ref, base.identity, req)) return fail('INVALID_ARGS')
  return { ...base, req }
}

// Pointer authority is determined by canonical name/key and the host actor,
// never by the target record or by sidecar state at this preflight stage.
export function validateAttachmentAccess(args, actor, _view) {
  const prepared = attachmentRequest(args, actor)
  return prepared.ok ? { ok: true } : prepared
}

function targetStatus(target, lookup) {
  const found = lookup(target)
  if (!found || typeof found !== 'object' || typeof found.then === 'function' || found.id !== target) return 'TARGET_MISSING'
  if (found.source === 'deprecated' || found.supersededBy) return 'TARGET_DEPRECATED'
  return null
}

// Guard before opening SQLite: empty files, other apps and WAL databases must
// never be initialized/recovered here. Repeat the checks in the transaction.
function existsValidHeader(file) {
  const stat = lstatOrAbsent(file)
  if (!stat) return false
  if (!stat.isFile() || stat.size < 100) throw badStore()
  const fd = openSync(file, 'r')
  try {
    const b = Buffer.alloc(100)
    if (readSync(fd, b, 0, b.length, 0) !== b.length || !b.subarray(0, 16).equals(PREFIX) ||
        b[18] !== 1 || b[19] !== 1 || !VERSIONS.has(b.readUInt32BE(60)) || b.readUInt32BE(68) !== APP_ID) throw badStore()
  } finally { closeSync(fd) }
  return true
}

function validateSchema(db) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (db.prepare('PRAGMA application_id').get()?.application_id !== APP_ID ||
      !VERSIONS.has(version) ||
      db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw badStore()
  const schema = db.prepare('SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all()
  const expected = [['events', EVENT_SCHEMA], ['pointers', POINTER_SCHEMA]]
  if (version >= MAP_SCHEMA_VERSION) expected.splice(1, 0,
    ['map_events', MAP_EVENT_SCHEMA], ['map_events_by_key', MAP_KEY_INDEX], ['maps', MAP_SCHEMA])
  if (version === SHARED_SCHEMA_VERSION) expected.push(['session_shares', SHARE_SCHEMA])
  if (schema.length !== expected.length || expected.some(([name, sql], i) => schema[i].name !== name || schema[i].sql !== sql) ||
      db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw badStore()
  return version
}

function existingOnly(file) {
  // Node 24 driver probe: mode=rw opens existing Unicode paths, but a missing
  // file yields SQLITE_CANTOPEN (14) without creating anything.
  const url = pathToFileURL(file)
  url.searchParams.set('mode', 'rw')
  return url
}

function withTransaction(DatabaseSync, file, { write, initialize = false }, body) {
  const db = new DatabaseSync(write && !initialize ? existingOnly(file) : file, { readOnly: !write })
  let active = false
  try {
    // Never block the JS thread on another process's lock; retry below instead.
    db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    if (write) db.exec('PRAGMA synchronous=FULL;')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    active = true
    let version = REF_SCHEMA_VERSION
    if (initialize) {
      db.exec(`${POINTER_SCHEMA}; ${EVENT_SCHEMA}; PRAGMA application_id=${APP_ID}; PRAGMA user_version=${REF_SCHEMA_VERSION};`)
    } else {
      version = validateSchema(db)
    }
    const result = body(db, version, initialize)
    db.exec(result.ok ? 'COMMIT' : 'ROLLBACK')
    active = false
    return result
  } finally {
    // Some SQLite errors already roll back; preserve the original error code.
    try { if (active) db.exec('ROLLBACK') } catch {} finally { db.close() }
  }
}

function getPointer(db, ref, identity) {
  const row = db.prepare('SELECT pointer_id, rev FROM pointers WHERE scope=? AND owner=? AND name=?').get(ref.scope, identity.owner, ref.id)
  if (row && (!isUuid(row.pointer_id) || !isRev(row.rev))) throw badStore()
  return row
}

function validateEvent(row) {
  if (!isUuid(row.pointer_id) || !isRev(row.rev) || !isRev(row.time) || !REF_ACTIONS.has(row.action) ||
      !isToken(row.op_id, MAX_OP_ID) || !isToken(row.actor, MAX_SESSION) || (row.reason !== null && !isReason(row.reason)) ||
      (row.action === 'create' ? row.rev !== 1 || row.previous !== null : row.rev === 1 || !isUuid(row.previous)) ||
      (row.action === 'close' ? row.target !== null : !isUuid(row.target))) throw badStore()
  return row
}

function getEvent(db, pointer, rev = pointer.rev) {
  const row = db.prepare('SELECT * FROM events WHERE pointer_id=? AND rev=?').get(pointer.pointer_id, rev)
  if (!row) throw badStore() // An in-range missing event is not an absent revision.
  return validateEvent(row)
}

function projected(ref, pointer, lookup, db) {
  if (ref.rev !== undefined && ref.rev > pointer.rev) return fail('REV_UNAVAILABLE')
  const { action, target, rev } = getEvent(db, pointer, ref.rev ?? pointer.rev)
  const pinned = ref.rev !== undefined
  if (action === 'close') return pinned ? fail('REV_UNAVAILABLE') : fail('CLOSED', rev)
  const status = targetStatus(target, lookup)
  if (status && (!pinned || status === 'TARGET_MISSING')) return fail(status)
  return { ok: true, pointerId: pointer.pointer_id, rev, mode: pinned ? 'pinned' : 'live', targetId: target }
}

function history(db, pointer, limit, lookup) {
  const events = db.prepare('SELECT * FROM events WHERE pointer_id=? AND rev<=? ORDER BY rev DESC LIMIT ?').all(pointer.pointer_id, pointer.rev, limit)
  if (events.length !== Math.min(pointer.rev, limit)) throw badStore()
  const items = events.map((raw, index) => {
    const row = validateEvent(raw)
    if (row.rev !== pointer.rev - index) throw badStore()
    const item = { rev: row.rev, action: row.action, time: row.time, actorSessionId: row.actor, opId: row.op_id }
    if (row.reason !== null) item.reason = row.reason
    if (row.target !== null) {
      const status = targetStatus(row.target, lookup)
      if (status) item.code = status
      if (status !== 'TARGET_MISSING') item.targetId = row.target
    }
    return item
  })
  return { ok: true, pointerId: pointer.pointer_id, rev: pointer.rev, items }
}

function receipt(row) {
  const result = { ok: true, pointerId: row.pointer_id, rev: row.rev, opId: row.op_id }
  if (row.target !== null) result.targetId = row.target
  if (row.previous !== null) result.previousTarget = row.previous
  return result
}

function getEntity(db, version, ref, identity) {
  const pointer = getPointer(db, ref, identity)
  const map = version >= MAP_SCHEMA_VERSION ? getMap(db, ref, identity) : null
  if (pointer && map) throw badStore()
  return { pointer, map }
}

// Resolve by an explicit creation marker, never by name, time or reader identity.
function readEntity(db, version, ref, identity) {
  if (ref.scope !== 'session-id') return { ref, ...getEntity(db, version, ref, identity) }
  if (version !== SHARED_SCHEMA_VERSION) return null
  const row = db.prepare('SELECT kind FROM session_shares WHERE pointer_id=?').get(ref.path)
  if (!row) return null
  const table = row.kind === 'map' ? 'maps' : 'pointers'
  const item = db.prepare(`SELECT name, owner FROM ${table} WHERE scope='session' AND pointer_id=?`).get(ref.path)
  if (!item || !isToken(item.owner, MAX_SESSION)) throw badStore()
  const original = parseRef(item.name, true)
  if (original?.scope !== 'session' || original.id !== item.name) throw badStore()
  const entity = getEntity(db, version, original, { owner: item.owner })
  const head = row.kind === 'map' ? entity.map : entity.pointer
  if (head?.pointer_id !== ref.path) throw badStore()
  return { ...entity, ref: { ...ref, ...original } }
}

function ensureMaps(db, version) {
  if (version !== REF_SCHEMA_VERSION) return
  if (db.prepare('PRAGMA foreign_key_check').get()) throw badStore()
  db.exec(`${MAP_SCHEMA}; ${MAP_EVENT_SCHEMA}; ${MAP_KEY_INDEX}; PRAGMA user_version=${MAP_SCHEMA_VERSION};`)
}

function shareCreated(db, ref, kind, pointerId) {
  if (ref.scope !== 'session') return
  if (db.prepare('PRAGMA user_version').get().user_version < SHARED_SCHEMA_VERSION) {
    db.exec(`${SHARE_SCHEMA}; PRAGMA user_version=${SHARED_SCHEMA_VERSION};`)
  }
  db.prepare('INSERT INTO session_shares (pointer_id,kind) VALUES (?,?)').run(pointerId, kind)
}

function mutate(db, version, ref, identity, req, lookup, sensitive, attachment) {
  const { pointer, map } = getEntity(db, version, ref, identity)
  const pointerIdNow = (pointer ?? map)?.pointer_id ?? null
  const expected = attachment?.expectedPointerId
  const finishReplay = (replay) => {
    if (!replay.ok || !attachment) return replay
    if (replay.pointerId !== pointerIdNow) return fail('CONFLICT')
    // The null binding belongs only to an initial Ref create. Its own durable
    // receipt is allowed to supply the generated UUID, not any other head.
    const ownCreate = expected === null && req.action === 'create'
    if (expected !== undefined && expected !== replay.pointerId && !ownCreate) return fail('CONFLICT')
    if (attachment.probe) return { ok: true, pointerId: replay.pointerId, replay }
    const status = targetStatus(req.target, lookup)
    return status ? fail(status) : replay
  }
  const replay = db.prepare(`SELECT e.*, p.name FROM events AS e JOIN pointers AS p
    ON p.pointer_id=e.pointer_id AND p.scope=e.scope WHERE e.scope=? AND e.actor=? AND e.op_id=?`).get(ref.scope, identity.sessionId, req.opId)
  const mapReplay = version >= MAP_SCHEMA_VERSION ? getMapReplay(db, ref, identity, req.opId) : null
  if (replay && mapReplay) throw badStore()
  if (mapReplay) return finishReplay(replayMap(mapReplay, ref, req))
  if (replay) {
    validateEvent(replay)
    if (replay.name !== ref.id || replay.action !== req.action || req.type === 'map' || replay.target !== req.target || replay.reason !== req.reason ||
        (replay.action !== 'create' && replay.rev - 1 !== req.expectedRev)) return fail('OP_REUSED')
    return finishReplay(receipt(replay))
  }
  if (sensitive) return fail('INVALID_ARGS')
  if (expected !== undefined && (expected !== pointerIdNow || (expected === null && req.action !== 'create'))) return fail('CONFLICT')
  if (!pointer && !map && req.action !== 'create') return fail('UNAVAILABLE')
  if ((pointer && req.type === 'map') || (map && req.type === 'ref')) return fail('CONFLICT', (pointer ?? map).rev)
  if ((pointer && KEY_ACTIONS.has(req.action)) || (map && req.action === 'set')) return fail('TYPE_MISMATCH')
  if (map || req.type === 'map') {
    const result = mutateMap(db, ref, map, identity, req, lookup, () => ensureMaps(db, version), attachment?.probe)
    if (result.ok && req.action === 'create') shareCreated(db, ref, 'map', result.pointerId)
    return result
  }
  const head = pointer && getEvent(db, pointer)
  if (head?.action === 'close') return fail('CLOSED', head.rev)
  if (head && (req.action === 'create' || head.rev !== req.expectedRev || head.rev === MAX_REV)) return fail('CONFLICT', head.rev)
  if (attachment?.probe) return { ok: true, pointerId: pointerIdNow }
  if (req.target !== null) {
    const status = targetStatus(req.target, lookup)
    if (status) return fail(status)
  }
  const previous = head?.target ?? null
  const pointerId = pointer?.pointer_id ?? randomUUID()
  const rev = (head?.rev ?? 0) + 1
  if (!pointer) {
    const share = ref.scope === 'session' && !attachment?.legacyPrivate
    if (share) ensureMaps(db, version)
    db.prepare('INSERT INTO pointers (scope,owner,name,pointer_id,rev) VALUES (?,?,?,?,?)').run(ref.scope, identity.owner, ref.id, pointerId, rev)
    if (share) shareCreated(db, ref, 'ref', pointerId)
  } else {
    db.prepare('UPDATE pointers SET rev=? WHERE scope=? AND owner=? AND name=?').run(rev, ref.scope, identity.owner, ref.id)
  }
  db.prepare(`INSERT INTO events (pointer_id,rev,scope,actor,op_id,action,target,previous,reason,time)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(pointerId, rev, ref.scope, identity.sessionId, req.opId, req.action, req.target, previous, req.reason, Date.now())
  return receipt({ pointer_id: pointerId, rev, op_id: req.opId, target: req.target, previous })
}

// Make the very first successful create crash-atomic too. Publishing by hard
// link is exclusive: it never overwrites a race winner, an empty file, or a
// corrupt file. Unsupported filesystems fail closed. The stage is same-volume.
function initializeAndCreate(DatabaseSync, file, body, beforePublish) {
  const tmp = join(dirname(file), `.mnemos-ref-${randomUUID()}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    closeSync(fd)
    const result = withTransaction(DatabaseSync, tmp, { write: true, initialize: true }, body)
    if (!result.ok) return result
    const stopped = beforePublish?.(result)
    if (stopped) return stopped
    try { linkSync(tmp, file) } catch (error) {
      if (error.code === 'EEXIST') return null // Retry on the winner's committed file.
      throw error
    }
    return result
  } finally {
    try { unlinkSync(tmp) } catch { /* A stale private staging file is never read or reused. */ }
  }
}

function sqliteBusy(error) {
  // Node exposes sqlite's extended result as errcode (runtime lock probe: 5).
  return error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255)
}

export class PointerStore {
  #memoryFile
  #busyMs

  constructor(memoryFile, { busyMs = 1500 } = {}) {
    if (typeof memoryFile !== 'string' || !memoryFile || memoryFile.includes('\0')) throw new TypeError('Expected a memory file path')
    if (!Number.isSafeInteger(busyMs) || busyMs < 0 || busyMs > 2 ** 31 - 1) throw new RangeError('Invalid pointer busyMs')
    this.#memoryFile = resolve(memoryFile)
    this.#busyMs = busyMs
  }

  async #execute(write, create, body, sensitive = false, { beforeAttempt, absent, beforePublish } = {}) {
    let DatabaseSync, file
    try {
      // Do not import SQLite until a pointer operation; an unsupported host can
      // still load the plugin and use the unchanged UUID path.
      ;({ DatabaseSync } = await (sqliteModule ??= import('node:sqlite')))
      file = pointerFileFor(this.#memoryFile)
    } catch { return fail('STORE_UNAVAILABLE') }
    const deadline = performance.now() + this.#busyMs
    for (;;) {
      try {
        const stopped = beforeAttempt?.()
        if (stopped) return stopped
        if (!existsValidHeader(file)) {
          if (!create) return absent ? absent() : fail('UNAVAILABLE')
          if (sensitive) return fail('INVALID_ARGS')
          const initialized = initializeAndCreate(DatabaseSync, file, body, beforePublish)
          if (initialized) return initialized
        }
        return withTransaction(DatabaseSync, file, { write }, body)
      } catch (error) {
        if (!sqliteBusy(error)) return fail('STORE_UNAVAILABLE')
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) return fail('BUSY')
      await delay(Math.min(25, remaining))
      if (performance.now() >= deadline) return fail('BUSY')
    }
  }

  async manage(args, actor, lookup) {
    const parsed = pointerRequest(args, actor)
    if (!parsed.ok) return parsed
    const { action, ref: address, key, write, identity } = parsed
    if (typeof lookup !== 'function') return fail('INVALID_ARGS')
    // Recheck after lock retries, before exposing state or honoring a receipt.
    const locked = () => {
      const current = authorize(address, actor, write)
      return current?.sessionId === identity.sessionId ? current : null
    }
    if (write) {
      const ref = address
      const req = parseWrite(args, key)
      if (!req.ok) return req
      const sensitive = sensitiveWrite(ref, identity, req)
      return this.#execute(true, action === 'create', (db, version) => {
        const current = locked()
        return current ? mutate(db, version, ref, current, req, lookup, sensitive) : fail('UNAVAILABLE')
      }, sensitive)
    }
    const limit = Object.hasOwn(args, 'limit') ? args.limit : 10
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) return fail('INVALID_ARGS')
    const cursor = args.cursor
    if (Object.hasOwn(args, 'cursor') && typeof cursor !== 'string') return fail('INVALID_CURSOR')
    return this.#execute(false, false, (db, version) => {
      if (!locked()) return fail('UNAVAILABLE')
      const entity = readEntity(db, version, address, identity)
      if (!entity) return fail('UNAVAILABLE')
      const { pointer, map, ref } = entity
      if (map) {
        if (action === 'history') return historyMap(db, ref, map, limit, lookup)
        if (action === 'list') return pageMap(db, ref, map, lookup, { limit, cursor })
        if (key === null) return inspectMap(db, ref, map)
        const result = resolveMapKey(db, { ...ref, key }, map, lookup)
        if (!result.ok) return result
        const { ok, pointerId, rev, keyRev, targetId } = result
        return { ok, pointerId, rev, key, keyRev, targetId }
      }
      if (!pointer) return fail('UNAVAILABLE')
      if (key !== null) return fail('INVALID_REF')
      if (action === 'list') return fail(cursor === undefined ? 'TYPE_MISMATCH' : 'INVALID_CURSOR')
      if (action === 'history') return history(db, pointer, limit, lookup)
      const result = projected(ref, pointer, lookup, db)
      if (!result.ok) return result
      const { ok, pointerId, rev, targetId } = result
      return { ok, pointerId, rev, targetId }
    })
  }

  // Lock order is main store -> SQLite. The caller already holds the main
  // lock, so this method enters only the established Ref/Map transaction.
  async attach(args, actor, view, mode, expectedPointerId, preparePublication, legacyPrivate = false) {
    const prepared = attachmentRequest(args, actor)
    if (!prepared.ok) return prepared
    if ((mode !== 'probe' && mode !== 'commit') || !view || typeof view.lookup !== 'function' || typeof view.check !== 'function' ||
        (expectedPointerId !== undefined && expectedPointerId !== null && !isUuid(expectedPointerId))) return fail('INVALID_ARGS')
    const { ref, req, identity } = prepared
    const probe = mode === 'probe'
    const create = req.action === 'create'
    const check = () => {
      const current = authorize(ref, actor, true)
      if (current?.sessionId !== identity.sessionId) return null
      view.check()
      return current
    }
    const runCheck = () => check() ? undefined : fail('UNAVAILABLE')
    // For first creation the private COMMIT is not public. Fence only
    // immediately before link. Existing databases publish at COMMIT.
    const publish = result => {
      const denial = runCheck()
      if (denial) return denial
      if (!probe && result.ok) preparePublication?.(result)
      return runCheck()
    }
    return this.#execute(!probe, !probe && create && (expectedPointerId === undefined || expectedPointerId === null), (db, version, initializing) => {
      const current = check()
      if (!current) return fail('UNAVAILABLE')
      const result = mutate(db, version, ref, current, req, target => view.lookup(target), false, { probe, expectedPointerId, legacyPrivate })
      return (initializing ? runCheck() : publish(result)) ?? result
    }, false, { beforeAttempt: runCheck, beforePublish: publish, absent: () => {
      if (expectedPointerId !== undefined && (expectedPointerId !== null || !create)) return fail('CONFLICT')
      return probe && create ? { ok: true, pointerId: null } : fail('UNAVAILABLE')
    } })
  }

  async resolve(id, actor, lookup, options = {}) {
    const ref = parseRef(id, false)
    if (!ref) return fail('INVALID_REF')
    const identity = authorize(ref, actor, false)
    if (!identity) return fail('UNAVAILABLE')
    if (typeof lookup !== 'function') return fail('INVALID_ARGS')
    if (!plainObject(options) || Reflect.ownKeys(options).some((key) => !['limit', 'cursor'].includes(key))) return fail('INVALID_ARGS')
    const hasLimit = Object.hasOwn(options, 'limit')
    const hasCursor = Object.hasOwn(options, 'cursor')
    const limit = hasLimit ? options.limit : 10
    const cursor = options.cursor
    if (!Number.isInteger(limit) || limit < 1 || limit > 30 || (ref.key !== undefined && (hasLimit || hasCursor))) return fail('INVALID_ARGS')
    if (hasCursor && typeof cursor !== 'string') return fail('INVALID_CURSOR')
    return this.#execute(false, false, (db, version) => {
      if (authorize(ref, actor, false)?.sessionId !== identity.sessionId) return fail('UNAVAILABLE')
      const entity = readEntity(db, version, ref, identity)
      if (!entity) return fail('UNAVAILABLE')
      const { pointer, map, ref: resolved } = entity
      if (map) return resolved.key === undefined ? pageMap(db, resolved, map, lookup, { limit, cursor }) : resolveMapKey(db, resolved, map, lookup)
      if (!pointer) return fail('UNAVAILABLE')
      if (ref.key !== undefined) return fail('INVALID_REF')
      if (hasCursor) return fail('INVALID_CURSOR')
      if (hasLimit) return fail('INVALID_ARGS')
      return projected(resolved, pointer, lookup, db)
    })
  }
}
