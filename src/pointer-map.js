import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { parsePointerRef } from './pointer-ref.js'
import { hasSecret } from './secret-patterns.js'

const MAX_REV = Number.MAX_SAFE_INTEGER
const ITEM_BUDGET = 10_000 // UTF-16 units in serialized items, including JSON escapes.
const SUMMARY_LIMIT = 160
const SOURCES = new Set(['internal', 'external', 'validation', 'autobiography', 'dormant'])
const NON_TOKEN = /[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u
const NON_REASON = /[\p{Cc}\p{Cf}\p{Cs}]/u
const isRev = (v) => Number.isSafeInteger(v) && v > 0
const isUuid = (v) => typeof v === 'string' && v.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v)
const invalidDb = () => new Error('Invalid Mnemos Map database')
const fail = (code, currentRev) => currentRev === undefined ? { ok: false, code } : { ok: false, code, currentRev }
const keyFailure = (code, currentRev, currentKeyRev) => ({ ok: false, code, currentRev, currentKeyRev })

// v2 extends, rather than rewrites, the exact v1 Ref tables. Names and opIds
// span the two types and are checked by both writers within BEGIN IMMEDIATE.
export const MAP_SCHEMA = `CREATE TABLE maps (
  scope TEXT NOT NULL CHECK (scope IN ('global','session')),
  owner TEXT NOT NULL CHECK ((scope='global' AND owner='') OR (scope='session' AND owner<>'')),
  name TEXT NOT NULL,
  pointer_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND ${MAX_REV}),
  cursor_key BLOB NOT NULL CHECK (length(cursor_key)=32),
  PRIMARY KEY (scope, owner, name),
  UNIQUE (pointer_id, scope),
  FOREIGN KEY (pointer_id, rev) REFERENCES map_events(pointer_id, rev) DEFERRABLE INITIALLY DEFERRED
) STRICT`
export const MAP_EVENT_SCHEMA = `CREATE TABLE map_events (
  pointer_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND ${MAX_REV}),
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  op_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','put','remove','close')),
  target TEXT,
  previous TEXT,
  reason TEXT,
  time INTEGER NOT NULL,
  key TEXT,
  key_rev INTEGER,
  PRIMARY KEY (pointer_id, rev),
  UNIQUE (scope, actor, op_id),
  UNIQUE (pointer_id, key, key_rev),
  FOREIGN KEY (pointer_id, scope) REFERENCES maps(pointer_id, scope),
  CHECK ((action IN ('create','close') AND key IS NULL AND key_rev IS NULL AND target IS NULL AND previous IS NULL
        AND ((action='create' AND rev=1) OR (action='close' AND rev>1)))
      OR (action IN ('put','remove') AND key IS NOT NULL AND key_rev IS NOT NULL AND key_rev BETWEEN 1 AND rev-1
        AND ((action='put' AND target IS NOT NULL AND (key_rev>1 OR previous IS NULL))
          OR (action='remove' AND target IS NULL AND previous IS NOT NULL AND key_rev>1))))
) STRICT`
export const MAP_KEY_INDEX = 'CREATE INDEX map_events_by_key ON map_events(pointer_id, key, rev DESC)'

export function mapKey(id, key) {
  // Reserve room for all committed revisions, not only today's short @rev.
  if (typeof key !== 'string' || key.length > 4096) return null
  const ref = parsePointerRef(`${id}@${MAX_REV}#${key}`)
  return ref?.ok ? ref.key : null
}

export function getMap(db, ref, identity) {
  const row = db.prepare('SELECT pointer_id, rev, cursor_key FROM maps WHERE scope=? AND owner=? AND name=?').get(ref.scope, identity.owner, ref.id)
  if (row && (!isUuid(row.pointer_id) || !isRev(row.rev) || !(row.cursor_key instanceof Uint8Array) || row.cursor_key.length !== 32)) throw invalidDb()
  if (row) {
    // Without a contiguous history the snapshot query can resurrect a lost
    // tombstone or present the wrong historical target as a successful read.
    const { n, first, last } = db.prepare('SELECT count(*) AS n, min(rev) AS first, max(rev) AS last FROM map_events WHERE pointer_id=?').get(row.pointer_id)
    if (n !== row.rev || first !== 1 || last !== row.rev) throw invalidDb()
  }
  return row
}

function validateEvent(row, ref) {
  // Shape constraints in the exact schema guard writes; check non-SQL invariants on reads.
  if (!row || !isUuid(row.pointer_id) || !isRev(row.rev) || !isRev(row.time) || row.scope !== ref.scope ||
      typeof row.actor !== 'string' || !row.actor || row.actor.length > 256 || NON_TOKEN.test(row.actor) ||
      typeof row.op_id !== 'string' || !row.op_id || row.op_id.length > 128 || NON_TOKEN.test(row.op_id) ||
      (row.reason !== null && (typeof row.reason !== 'string' || row.reason.length > 512 || NON_REASON.test(row.reason))) ||
      (row.target !== null && !isUuid(row.target)) || (row.previous !== null && !isUuid(row.previous)) ||
      (row.key !== null && (mapKey(ref.id, row.key) !== row.key || !isRev(row.key_rev))) ||
      [row.key, row.actor, row.op_id, row.reason].some((v) => v !== null && hasSecret(v))) throw invalidDb()
  return row
}

function getEvent(db, ref, map, rev = map.rev) {
  return validateEvent(db.prepare('SELECT * FROM map_events WHERE pointer_id=? AND rev=?').get(map.pointer_id, rev), ref)
}

function getKey(db, ref, map, key, rev = map.rev) {
  const row = db.prepare('SELECT * FROM map_events WHERE pointer_id=? AND key=? AND rev<=? ORDER BY rev DESC LIMIT 1').get(map.pointer_id, key, rev)
  return row && validateKeyEvent(db, row, ref)
}

function validateKeyEvent(db, row, ref) {
  validateEvent(row, ref)
  if (row.key_rev > 1) {
    const prior = db.prepare('SELECT rev,target FROM map_events WHERE pointer_id=? AND key=? AND key_rev=?').get(row.pointer_id, row.key, row.key_rev - 1)
    if (!prior || prior.rev >= row.rev || row.previous !== prior.target) throw invalidDb()
  }
  return row
}

export function getMapReplay(db, ref, identity, opId) {
  return db.prepare(`SELECT e.*, m.name FROM map_events AS e JOIN maps AS m
    ON m.pointer_id=e.pointer_id AND m.scope=e.scope WHERE e.scope=? AND e.actor=? AND e.op_id=?`).get(ref.scope, identity.sessionId, opId)
}

function receipt(row) {
  const out = { ok: true, pointerId: row.pointer_id, rev: row.rev, opId: row.op_id }
  if (row.key !== null) Object.assign(out, { key: row.key, keyRev: row.key_rev })
  if (row.target !== null) out.targetId = row.target
  if (row.previous !== null) out.previousTarget = row.previous
  return out
}

export function replayMap(row, ref, req) {
  if (row.name !== ref.id || row.action !== req.action || req.type === 'ref' || row.target !== req.target || row.reason !== req.reason ||
      row.key !== req.key || (row.key !== null && row.key_rev - 1 !== req.expectedKeyRev) ||
      (row.action === 'close' && row.rev - 1 !== req.expectedRev)) return fail('OP_REUSED')
  return receipt(validateEvent(row, ref))
}

function targetRecord(target, lookup) {
  const item = lookup(target)
  if (!item || typeof item !== 'object' || typeof item.then === 'function' || item.id !== target) return { code: 'TARGET_MISSING' }
  return { code: item.source === 'deprecated' || item.supersededBy ? 'TARGET_DEPRECATED' : null, item }
}

export function mutateMap(db, ref, map, identity, req, lookup, upgrade, probe = false) {
  const head = map && getEvent(db, ref, map)
  if (head?.action === 'close') return fail('CLOSED', head.rev)
  let keyRev = null, previous = null
  if (req.action === 'create') {
    if (head) return fail('CONFLICT', head.rev)
    upgrade()
  } else if (req.action === 'close') {
    if (head.rev !== req.expectedRev || head.rev === MAX_REV) return fail('CONFLICT', head.rev)
  } else {
    const old = getKey(db, ref, map, req.key)
    const current = old?.key_rev ?? 0
    if (current !== req.expectedKeyRev || head.rev === MAX_REV) return keyFailure('CONFLICT', head.rev, current)
    if (req.action === 'remove' && !old?.target) return keyFailure('KEY_MISSING', head.rev, current)
    // Only put enters this branch from an attachment probe. It uses the same
    // normalized key and key CAS as a real write, without touching the target.
    if (probe) return { ok: true, pointerId: map.pointer_id }
    if (req.target !== null) {
      const { code } = targetRecord(req.target, lookup)
      if (code) return fail(code)
    }
    keyRev = current + 1
    previous = old?.target ?? null
  }
  const pointerId = map?.pointer_id ?? randomUUID()
  const rev = (head?.rev ?? 0) + 1
  if (map) db.prepare('UPDATE maps SET rev=? WHERE pointer_id=? AND scope=?').run(rev, pointerId, ref.scope)
  else db.prepare('INSERT INTO maps (scope,owner,name,pointer_id,rev,cursor_key) VALUES (?,?,?,?,?,?)').run(ref.scope, identity.owner, ref.id, pointerId, rev, randomBytes(32))
  db.prepare(`INSERT INTO map_events (pointer_id,rev,scope,actor,op_id,action,target,previous,reason,time,key,key_rev)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(pointerId, rev, ref.scope, identity.sessionId, req.opId, req.action, req.target, previous, req.reason, Date.now(), req.key, keyRev)
  return receipt({ pointer_id: pointerId, rev, op_id: req.opId, target: req.target, previous, key: req.key, key_rev: keyRev })
}

export function historyMap(db, ref, map, limit, lookup) {
  const rows = db.prepare('SELECT * FROM map_events WHERE pointer_id=? AND rev<=? ORDER BY rev DESC LIMIT ?').all(map.pointer_id, map.rev, limit)
  if (rows.length !== Math.min(map.rev, limit)) throw invalidDb()
  const items = rows.map((raw, i) => {
    const row = validateKeyEvent(db, raw, ref)
    if (row.rev !== map.rev - i) throw invalidDb()
    const out = { rev: row.rev, action: row.action, time: row.time, actorSessionId: row.actor, opId: row.op_id }
    if (row.reason !== null) out.reason = row.reason
    if (row.key !== null) Object.assign(out, { key: row.key, keyRev: row.key_rev })
    if (row.target !== null) {
      const { code } = targetRecord(row.target, lookup)
      if (code) out.code = code
      else out.targetId = row.target
    }
    return out
  })
  return { ok: true, pointerId: map.pointer_id, rev: map.rev, items }
}

function snapshot(db, ref, map, cursorRev) {
  const rev = cursorRev ?? ref.rev ?? map.rev
  if (rev > map.rev) return fail('REV_UNAVAILABLE')
  const pinned = ref.rev !== undefined
  if (getEvent(db, ref, map, rev).action === 'close') return pinned ? fail('REV_UNAVAILABLE') : fail('CLOSED', rev)
  return { ok: true, pointerId: map.pointer_id, rev, mode: pinned ? 'pinned' : 'live' }
}

export function resolveMapKey(db, ref, map, lookup) {
  const snap = snapshot(db, ref, map)
  if (!snap.ok) return snap
  const row = getKey(db, ref, map, ref.key, snap.rev)
  if (!row?.target) return keyFailure('KEY_MISSING', snap.rev, row?.key_rev ?? 0)
  const { code } = targetRecord(row.target, lookup)
  if (code && (snap.mode === 'live' || code === 'TARGET_MISSING')) return fail(code)
  return { ...snap, key: row.key, keyRev: row.key_rev, targetId: row.target }
}

export function inspectMap(db, ref, map) {
  const snap = snapshot(db, ref, map)
  return snap.ok ? { ok: true, pointerId: snap.pointerId, rev: snap.rev, type: 'map' } : snap
}

function cursorMac(map, requestRev, payload) {
  return createHmac('sha256', map.cursor_key).update(`map-page/1:${map.pointer_id}:${requestRev ?? 'live'}:${payload}`).digest()
}

function encodeCursor(map, requestRev, rev, last) {
  const payload = Buffer.from(`${rev}:${last}`, 'ascii').toString('base64url')
  return `${payload}.${cursorMac(map, requestRev, payload).toString('base64url')}`
}

function decodeCursor(map, requestRev, cursor) {
  if (typeof cursor !== 'string' || cursor.length > 100 || !/^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}$/.test(cursor)) return null
  const [payload, tag] = cursor.split('.')
  const mac = Buffer.from(tag, 'base64url')
  if (mac.toString('base64url') !== tag || !timingSafeEqual(mac, cursorMac(map, requestRev, payload))) return null
  const plain = Buffer.from(payload, 'base64url').toString('ascii')
  if (!/^[1-9][0-9]*:[1-9][0-9]*$/.test(plain)) return null
  const [rev, last] = plain.split(':').map(Number)
  if (!isRev(rev) || !isRev(last) || rev > map.rev || last > rev || (requestRev !== undefined && requestRev !== rev)) return null
  return { rev, last }
}

// The host can refresh an earlier projection against a second strict snapshot.
// A failed item has no target ID, so it cannot turn into a success on refresh.
export function projectCollectionItem(row, lookup) {
  const out = { key: row.key, keyRev: row.keyRev, rev: row.rev }
  if (row.code) return { item: { ...out, code: row.code }, clipped: false }
  const { code, item } = targetRecord(row.targetId, lookup)
  if (code) return { item: { ...out, code }, clipped: false }
  out.targetId = row.targetId
  if (SOURCES.has(item.source)) out.source = item.source
  let clipped = false
  if (typeof item.summary === 'string' && !hasSecret(item.summary)) {
    const safe = item.summary.toWellFormed()
    clipped = safe.length > SUMMARY_LIMIT
    // Remove an incomplete supplementary code point at the clipping edge.
    out.summary = safe.slice(0, SUMMARY_LIMIT).replace(/[\uD800-\uDBFF]$/, '')
  }
  return { item: out, clipped }
}

export function pageMap(db, ref, map, lookup, { limit, cursor }) {
  const anchor = cursor === undefined ? null : decodeCursor(map, ref.rev, cursor)
  if (cursor !== undefined && !anchor) return fail('INVALID_CURSOR')
  const snap = snapshot(db, ref, map, anchor?.rev)
  if (!snap.ok) return snap
  // A put is visible only if it is the last event for that key at the fixed
  // revision; remove rows are tombstones, never extra items on another page.
  const rows = db.prepare(`SELECT e.* FROM map_events AS e
    WHERE e.pointer_id=? AND e.rev<=? AND e.action='put' AND e.rev=(SELECT max(k.rev) FROM map_events AS k
      WHERE k.pointer_id=e.pointer_id AND k.key=e.key AND k.rev<=?) ORDER BY e.rev DESC LIMIT ?`)
    .all(map.pointer_id, anchor ? anchor.last - 1 : snap.rev, snap.rev, limit + 1)
  const items = []
  let truncated = false, units = 2
  for (const raw of rows.slice(0, limit)) {
    const row = validateKeyEvent(db, raw, ref)
    const { item: out, clipped } = projectCollectionItem({ key: row.key, keyRev: row.key_rev, rev: row.rev, targetId: row.target }, lookup)
    const cost = JSON.stringify(out).length + (items.length ? 1 : 0)
    if (units + cost > ITEM_BUDGET) { truncated = true; break }
    units += cost
    items.push(out)
    truncated ||= clipped
  }
  const hasMore = rows.length > items.length
  const out = { ...snap, kind: 'collection', items, hasMore, truncated }
  if (hasMore) out.nextCursor = encodeCursor(map, ref.rev, snap.rev, items.at(-1).rev)
  return out
}
