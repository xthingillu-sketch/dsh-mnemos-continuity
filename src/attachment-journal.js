import { closeSync, fstatSync, linkSync, lstatSync, openSync, readdirSync, readSync, realpathSync, unlinkSync,
  fsyncSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parsePointerRef } from './pointer-ref.js'
import { hasSecret } from './secret-patterns.js'

const APP_ID = 0x4d4e4154 // MNAT; neither the pointer nor the task Log database.
// Version 1 candidates never recorded publication intent. Do not reinterpret
// their ambiguous saved rows as permission to create an entity.
const VERSION = 2
const MAX = Number.MAX_SAFE_INTEGER
const HEADER = Buffer.from('SQLite format 3\0')
const NEXT = new Map([['reserved', 'writing'], ['writing', 'saved'], ['publishing', 'done']])
const KEYS = ['scope', 'sessionId', 'opId']
const FIELDS = [...KEYS, 'requestHash', 'memoryId', 'createdAt', 'pointerId', 'stage', 'receipt']
const RECEIPT = ['ok', 'pointerId', 'opId', 'rev', 'targetId']
const NON_TOKEN = /[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
const STAGE = /^\.mnemos-attachment-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/u

const SCHEMA = `CREATE TABLE attachments (
  scope TEXT NOT NULL,
  session_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash)=64),
  memory_id TEXT NOT NULL CHECK (length(memory_id)=36),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 1 AND ${MAX}),
  pointer_id TEXT CHECK (pointer_id IS NULL OR length(pointer_id)=36),
  stage TEXT NOT NULL CHECK (stage IN ('reserved','writing','saved','publishing','done')),
  receipt TEXT,
  PRIMARY KEY (scope,session_id,op_id),
  CHECK ((stage IN ('publishing','done') AND receipt IS NOT NULL AND length(receipt)<=2048) OR
         (stage NOT IN ('publishing','done') AND receipt IS NULL))
) STRICT`

const missingOk = { throwIfNoEntry: false }
const identityStat = { ...missingOk, bigint: true }
const positive = n => Number.isSafeInteger(n) && n > 0
const uuid = v => typeof v === 'string' && v.length === 36 && UUID.test(v)
const token = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !NON_TOKEN.test(v) && !hasSecret(v)
const fail = code => Object.assign(new Error(`Attachment journal: ${code}`), { code })
const bad = () => fail('STORE_UNAVAILABLE')
const invalid = () => fail('INVALID_ARGS')
const conflict = () => fail('CONFLICT')
const sameFile = (a, b) => a?.isFile() && b?.isFile() && a.dev === b.dev && a.ino === b.ino
let sqliteModule

function plainFields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false
  const keys = Reflect.ownKeys(value)
  return required.every(k => Object.hasOwn(value, k)) && keys.every(k =>
    (required.includes(k) || optional.includes(k)) && isEnumerableValue(Object.getOwnPropertyDescriptor(value, k)))
}

function isEnumerableValue(desc) {
  return desc.enumerable && Object.hasOwn(desc, 'value')
}

function scopeOK(scope) {
  if (scope === 'session' || scope === 'global') return true
  if (typeof scope !== 'string' || !scope.startsWith('task:') || scope.length > 133 || hasSecret(scope)) return false
  const ref = parsePointerRef(`ptr:task/${scope.slice(5)}/discussion`)
  return ref?.ok && ref.path === `${scope.slice(5)}/discussion` && ref.path.split('/').length === 2
}

function keyOK(key) {
  return scopeOK(key.scope) && token(key.sessionId, 256) && token(key.opId, 128)
}

function receiptOK(row, receipt) {
  if (!plainFields(receipt, RECEIPT, ['key', 'keyRev', 'seq', 'replyTo', 'previousTarget']) ||
      receipt.ok !== true || !uuid(receipt.pointerId) || receipt.opId !== row.opId ||
      receipt.targetId !== row.memoryId || !positive(receipt.rev) ||
      (row.pointerId !== null && receipt.pointerId !== row.pointerId)) return false
  const { rev } = receipt
  const has = key => Object.hasOwn(receipt, key)
  if (row.scope.startsWith('task:')) return plainFields(receipt, [...RECEIPT, 'seq'], ['replyTo']) &&
    positive(receipt.seq) && rev === receipt.seq + 1 && (!has('replyTo') || (positive(receipt.replyTo) && receipt.replyTo < receipt.seq))
  if (row.pointerId === null) return plainFields(receipt, RECEIPT) && rev === 1
  if (!has('key')) return plainFields(receipt, [...RECEIPT, 'previousTarget']) && rev > 1 && uuid(receipt.previousTarget)
  if (!plainFields(receipt, [...RECEIPT, 'key', 'keyRev'], ['previousTarget']) ||
      !token(receipt.key, 128) || !positive(receipt.keyRev) || receipt.keyRev >= rev ||
      (has('previousTarget') && (receipt.keyRev === 1 || !uuid(receipt.previousTarget)))) return false
  const address = parsePointerRef(`ptr:${row.scope}/x@${MAX}#${receipt.key}`)
  return address?.ok && address.key === receipt.key
}

function rowOK(row) {
  return plainFields(row, FIELDS) && keyOK(row) &&
    typeof row.requestHash === 'string' && row.requestHash.length === 64 && /^[0-9a-f]+$/u.test(row.requestHash) &&
    uuid(row.memoryId) && positive(row.createdAt) &&
    (uuid(row.pointerId) || (row.pointerId === null && !row.scope.startsWith('task:'))) &&
    (row.stage === 'done' || row.stage === 'publishing' ? receiptOK(row, row.receipt)
      : (row.stage === 'saved' || NEXT.has(row.stage)) && row.receipt === null)
}

// Compare and emit one stable representation without copying arbitrary properties.
function receiptJSON(receipt) {
  const canonical = {}
  for (const key of [...RECEIPT, 'key', 'keyRev', 'seq', 'replyTo', 'previousTarget']) {
    if (Object.hasOwn(receipt, key)) canonical[key] = receipt[key]
  }
  return JSON.stringify(canonical)
}

function canonicalDir(dir) {
  const stat = lstatSync(dir, missingOk)
  if (stat) return realpathSync.native(dir)
  const parent = dirname(dir)
  if (parent === dir) throw bad()
  return join(canonicalDir(parent), basename(dir))
}

/** Follow directory aliases, but never relocate a primary that is written by rename. */
export function attachmentFileFor(dataFile) {
  if (typeof dataFile !== 'string' || !dataFile || dataFile.includes('\0')) throw invalid()
  try {
    const file = resolve(dataFile)
    const stat = lstatSync(file, missingOk)
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw bad()
    const actual = stat ? realpathSync.native(file) : join(canonicalDir(dirname(file)), basename(file))
    return `${actual}.attachments.sqlite`
  } catch { throw bad() }
}

function headerFor(file) {
  const stat = lstatSync(file, identityStat)
  if (!stat) return null
  if (!stat.isFile() || stat.size < 100n) throw bad()
  // A process can die just after link, leaving our one private name. Any
  // other hard-link topology could share a ledger with an unrelated main DB.
  if (stat.nlink !== 1n && (stat.nlink !== 2n || !readdirSync(dirname(file)).some(name =>
    STAGE.test(name) && sameFile(stat, lstatSync(join(dirname(file), name), identityStat))))) throw bad()
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(100)
    if (!sameFile(stat, fstatSync(fd, { bigint: true })) || readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, HEADER.length).equals(HEADER) || header[18] !== 1 || header[19] !== 1 ||
        header.readUInt32BE(60) !== VERSION || header.readUInt32BE(68) !== APP_ID) throw bad()
    return stat
  } finally { closeSync(fd) }
}

function checkSideFiles(file, stat) {
  if (stat && !sameFile(stat, lstatSync(file, identityStat))) throw bad()
  const rollback = lstatSync(`${file}-journal`, missingOk)
  if ((rollback && (!stat || !rollback.isFile() || rollback.nlink !== 1)) ||
      lstatSync(`${file}-wal`, missingOk) || lstatSync(`${file}-shm`, missingOk)) throw bad()
}

function verify(db) {
  const schema = db.prepare('SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL').all()
  if (schema.length !== 1 || schema[0].name !== 'attachments' || schema[0].sql !== SCHEMA ||
      db.prepare('PRAGMA application_id').get().application_id !== APP_ID ||
      db.prepare('PRAGMA user_version').get().user_version !== VERSION ||
      db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
      db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw bad()
}

function checkFence(check) {
  if (typeof check !== 'function') throw invalid()
  const result = check()
  if (typeof result?.then === 'function') {
    Promise.resolve(result).catch(() => {})
    throw invalid()
  }
}

// The ledger is append-only (no VACUUM, pruning or key reuse). Before any
// target can be inserted, publish a small witness of already committed
// reservations. An accidentally missing ledger, dropped row or older copy
// must not look like a pristine installation. This is not a tamper seal.
function readGuard(file) {
  const path = `${file}.guard`
  const st = lstatSync(path, missingOk)
  if (!st) return null
  if (!st.isFile() || st.nlink !== 1 || st.size > 256) throw bad()
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!plainFields(value, ['count','first','last']) || !positive(value.count) ||
      !uuid(value.first) || !uuid(value.last)) throw bad()
  return value
}

function verifyReservations(db, file, stat) {
  const guard = readGuard(file)
  if (!stat) { if (guard) throw bad(); return }
  const { count, last } = db.prepare(
    'SELECT count(*) AS count, max(rowid) AS last FROM attachments').get()
  if (!positive(count) || count !== last) throw bad()
  if (!guard) {
    // A crash between the first reservation and arming can leave only
    // reserved rows, without a witness and without any target.
    if (db.prepare("SELECT 1 FROM attachments WHERE stage<>'reserved' LIMIT 1").get()) throw bad()
    return
  }
  const id = db.prepare('SELECT memory_id FROM attachments WHERE rowid=?')
  if (guard.count > count || guard.first !== id.get(1)?.memory_id ||
      guard.last !== id.get(guard.count)?.memory_id) throw bad()
}

function coverReservations(db, file, check) {
  // Called only on reserved -> writing. All INSERTs we are guarding were
  // committed in earlier transactions. A rollback here leaves a valid guard.
  const count = db.prepare('SELECT count(*) AS n FROM attachments').get().n
  const id = db.prepare('SELECT memory_id FROM attachments WHERE rowid=?')
  const first = id.get(1)?.memory_id, last = id.get(count)?.memory_id
  if (!positive(count) || !uuid(first) || !uuid(last)) throw bad()
  const path = `${file}.guard`
  const stage = `${path}.${randomUUID()}.tmp`
  const fd = openSync(stage,'wx',0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify({count,first,last}), 'utf8')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    checkFence(check)
    renameSync(stage,path)
  } finally {
    try { unlinkSync(stage) } catch { /* published or private */ }
  }
}

function transaction(DatabaseSync, file, check, stat, body) {
  // A read after a real process crash can need rollback recovery. The caller
  // holds the main lease, so acquire an existing-only write handle even on get.
  // Same mode=rw and error fields as the Node 24 probe in pointer-store.js.
  const existing = stat && pathToFileURL(file)
  existing?.searchParams.set('mode', 'rw')
  checkFence(check)
  checkSideFiles(file, stat)
  const db = new DatabaseSync(existing ?? file)
  let active = false
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    active = true
    checkFence(check)
    if (stat) verify(db)
    else db.exec(`${SCHEMA}; PRAGMA application_id=${APP_ID}; PRAGMA user_version=${VERSION};`)
    verifyReservations(db, file, stat)
    const out = body(db, file)
    checkSideFiles(file, stat ?? lstatSync(file, identityStat))
    checkFence(check)
    db.exec('COMMIT')
    active = false
    return out
  } finally {
    try { if (active) db.exec('ROLLBACK') } finally { db.close() }
  }
}

function publish(DatabaseSync, file, check, body) {
  // A private same-volume stage can be left behind by a dead process. It is
  // never opened as the public DB. An exclusive hard link publishes only a
  // fully committed DB, and cannot overwrite an already published winner.
  const stage = join(dirname(file), `.mnemos-attachment-${randomUUID()}.tmp`)
  const fd = openSync(stage, 'wx', 0o600)
  try {
    closeSync(fd)
    const out = transaction(DatabaseSync, stage, check, null, body)
    checkSideFiles(file, headerFor(file))
    checkFence(check)
    try { linkSync(stage, file) } catch (error) {
      if (error.code === 'EEXIST') return null
      throw error
    }
    return out
  } finally {
    try { unlinkSync(stage) } catch { /* A private stage is never read or reused. */ }
  }
}

function readRow(db, { scope, sessionId, opId }) {
  const raw = db.prepare(`SELECT scope, session_id AS sessionId, op_id AS opId, request_hash AS requestHash,
    memory_id AS memoryId, created_at AS createdAt, pointer_id AS pointerId, stage, receipt
    FROM attachments WHERE scope=? AND session_id=? AND op_id=?`).get(scope, sessionId, opId)
  if (!raw) return null
  const row = { ...raw, receipt: raw.receipt === null ? null : JSON.parse(raw.receipt) }
  if (!rowOK(row) || (row.receipt !== null && receiptJSON(row.receipt) !== raw.receipt)) throw bad()
  return row
}

/** Private P4 metadata ledger. Its caller owns authorization and the main lock. */
export class AttachmentJournal {
  #dataFile
  #database

  constructor(dataFile) {
    if (typeof dataFile !== 'string' || !dataFile || dataFile.includes('\0')) throw invalid()
    this.#dataFile = resolve(dataFile)
  }

  async #run(check, body, { create = false, missing = null } = {}) {
    try {
      checkFence(check)
      const file = attachmentFileFor(this.#dataFile)
      let stat = headerFor(file)
      checkSideFiles(file, stat)
      if (!stat && readGuard(file)) throw bad()
      if (!stat && !create) return missing
      const { DatabaseSync } = await (sqliteModule ??= import('node:sqlite'))
      this.#database = DatabaseSync
      // Reopen after the async import, never creating a replacement for a DB
      // that was present when the operation started.
      if (attachmentFileFor(this.#dataFile) !== file) throw bad()
      const latest = headerFor(file)
      if (stat && !sameFile(stat, latest)) throw bad()
      stat = latest
      if (!stat) {
        const result = publish(DatabaseSync, file, check, body)
        if (result) return result
        stat = headerFor(file)
        if (!stat) throw bad()
      }
      return transaction(DatabaseSync, file, check, stat, body)
    } catch (error) {
      if (['BUSY', 'CONFLICT', 'INVALID_ARGS', 'STORE_UNAVAILABLE'].includes(error?.code)) throw fail(error.code)
      if (error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255)) throw fail('BUSY')
      throw bad()
    }
  }

  async get(key, check, { missingMain = false } = {}) {
    if (!plainFields(key, KEYS) || !keyOK(key)) throw invalid()
    const fields = { ...key }
    return this.#run(check, db => {
      const row = readRow(db, fields)
      // A first reservation can legitimately precede creation of the main
      // file. Do not start a new target after a previously used main vanished.
      if (missingMain && (!row || row.stage === 'reserved') &&
          db.prepare("SELECT 1 FROM attachments WHERE stage <> 'reserved' LIMIT 1").get()) throw bad()
      return row
    })
  }

  async reserve(row, check) {
    if (!rowOK(row) || row.stage !== 'reserved') throw invalid()
    const wanted = { ...row }
    return this.#run(check, db => {
      const present = readRow(db, wanted)
      if (present) return present
      db.prepare(`INSERT INTO attachments (scope,session_id,op_id,request_hash,memory_id,created_at,pointer_id,stage,receipt)
        VALUES (?,?,?,?,?,?,?,'reserved',NULL)`).run(wanted.scope, wanted.sessionId, wanted.opId, wanted.requestHash,
        wanted.memoryId, wanted.createdAt, wanted.pointerId)
      return readRow(db, wanted)
    }, { create: true })
  }

  // Prepared under the native writer lock (or immediately before linking
  // a private first database). No await or second native write is allowed
  // between this barrier and publication. The main lease fences both.
  preparePublication(row, receipt, check) {
    if (row?.stage !== 'saved' || !rowOK(row) || !receiptOK(row, receipt)) throw invalid()
    const DatabaseSync = this.#database
    if (!DatabaseSync) throw bad()
    const file = attachmentFileFor(this.#dataFile)
    const stat = headerFor(file)
    if (!stat) throw bad()
    return transaction(DatabaseSync, file, check, stat, db => {
      const current = readRow(db, row)
      if (!current || FIELDS.some(k => current[k] !== row[k])) throw conflict()
      const { changes } = db.prepare(`UPDATE attachments SET stage='publishing',receipt=?
        WHERE scope=? AND session_id=? AND op_id=? AND stage='saved'`).run(
        receiptJSON(receipt), row.scope, row.sessionId, row.opId)
      if (changes !== 1) throw conflict()
      return readRow(db,row)
    })
  }

  async advance(row, stage, receipt, check) {
    if (!rowOK(row) || !NEXT.has(row.stage) || NEXT.get(row.stage) !== stage) throw invalid()
    const expected = { ...row }
    if (!rowOK({ ...expected, stage, receipt })) throw invalid()
    const serial = receipt === null ? null : receiptJSON(receipt)
    if (stage === 'done' && serial !== receiptJSON(expected.receipt)) throw conflict()
    const result = await this.#run(check, (db, file) => {
      // The key, immutable reservation and previous stage must all still match.
      // Validate the existing durable row before the write, even on a mismatch.
      const current = readRow(db, expected)
      if (!current || FIELDS.some(k => k !== 'receipt' && current[k] !== expected[k]) ||
          (stage === 'done' ? receiptJSON(current.receipt) !== serial : current.receipt !== null)) throw conflict()
      const { changes } = db.prepare(`UPDATE attachments SET stage=?,receipt=?
        WHERE scope=? AND session_id=? AND op_id=? AND stage=?`).run(stage, serial, expected.scope,
        expected.sessionId, expected.opId, expected.stage)
      if (changes !== 1) throw conflict()
      if (stage === 'writing') coverReservations(db, file, check)
      return readRow(db, expected)
    })
    if (!result) throw conflict()
    return result
  }
}
