import { closeSync, linkSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { pointerFileFor } from './pointer-store.js'

const APP_ID = 0x4d4e4c47 // MNLG; never open a Ref/Map SQLite file as a Log.
const PRIVATE_VERSION = 1
const VERSION = 2
const MAX = Number.MAX_SAFE_INTEGER
const PREFIX = Buffer.from('SQLite format 3\0')

const LOGS = `CREATE TABLE logs (
  task_id TEXT NOT NULL PRIMARY KEY,
  graph_id TEXT NOT NULL UNIQUE,
  pointer_id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND ${MAX}),
  through_seq INTEGER NOT NULL CHECK (through_seq>=0),
  closed INTEGER NOT NULL CHECK (closed IN (0,1)),
  cursor_key BLOB NOT NULL CHECK (length(cursor_key)=32),
  CHECK (rev=through_seq+1+closed)
) STRICT`
// Presence grants same-store reads. No historical row is backfilled.
const SHARING = `CREATE TABLE log_sharing (
  task_id TEXT NOT NULL PRIMARY KEY REFERENCES logs(task_id)
) STRICT`
const OPS = `CREATE TABLE log_ops (
  task_id TEXT NOT NULL REFERENCES logs(task_id),
  actor TEXT NOT NULL,
  op_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','append','close')),
  target_id TEXT,
  reply_to INTEGER,
  expected_rev INTEGER,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND ${MAX}),
  seq INTEGER,
  time INTEGER NOT NULL CHECK (time>0),
  PRIMARY KEY (task_id, actor, op_id),
  UNIQUE (task_id, seq),
  UNIQUE (task_id, rev),
  FOREIGN KEY (task_id, reply_to) REFERENCES log_ops(task_id, seq),
  CHECK (reply_to IS NULL OR (seq IS NOT NULL AND reply_to BETWEEN 1 AND seq-1)),
  CHECK ((action='create' AND target_id IS NULL AND expected_rev IS NULL AND seq IS NULL AND rev=1)
      OR (action='append' AND target_id IS NOT NULL AND expected_rev IS NULL AND seq IS NOT NULL AND seq>0 AND rev=seq+1)
      OR (action='close' AND target_id IS NULL AND expected_rev IS NOT NULL AND seq IS NULL AND expected_rev=rev-1 AND rev>1))
) STRICT`

let sqliteModule
export const badLogStore = () => new Error('Invalid Mnemos task log database')
export const fail = (code) => ({ ok: false, code })
export const sqliteBusy = (error) => error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255)

export function taskLogFileFor(memoryFile) {
  // Same canonical memory data path as the established Ref/Map sidecar.
  return pointerFileFor(memoryFile).slice(0, -'.pointers.sqlite'.length) + '.task-logs.sqlite'
}

export function taskLogMainLockFile(memoryFile) {
  // Directory aliases share a lock. A link at the *file* itself does not:
  // MemoryStore writes by rename and would hold a different sibling lock.
  // Refuse that topology rather than claiming a lock we don't share.
  if (lstatSync(resolve(memoryFile), { throwIfNoEntry: false })?.isSymbolicLink()) throw badLogStore()
  return join(realpathSync.native(dirname(resolve(memoryFile))), basename(memoryFile))
}

export function hasTaskLogFile(file) {
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st) return false
  // A crash between link and stage cleanup can leave a second link to a
  // completely committed file; the committed filename remains authoritative.
  if (!st.isFile() || st.size < 100) throw badLogStore()
  const fd = openSync(file, 'r')
  try {
    const b = Buffer.alloc(100)
    if (readSync(fd, b, 0, b.length, 0) !== b.length || !b.subarray(0, 16).equals(PREFIX) ||
        b[18] !== 1 || b[19] !== 1 || ![PRIVATE_VERSION, VERSION].includes(b.readUInt32BE(60)) ||
        b.readUInt32BE(68) !== APP_ID) throw badLogStore()
  } finally { closeSync(fd) }
  return true
}

export async function logSQLite() {
  // The legacy UUID/Ref/Map paths must not load node:sqlite on our behalf.
  return (await (sqliteModule ??= import('node:sqlite'))).DatabaseSync
}

function openExistingOnly(file) {
  // Node 24 sqlite driver supports the mode=rw URL used by pointer-store.js.
  const url = pathToFileURL(file)
  url.searchParams.set('mode', 'rw')
  return url
}

function logVersion(db) { return db.prepare('PRAGMA user_version').get().user_version }

export function isSharedLog(db, taskId) {
  return logVersion(db) === VERSION && !!db.prepare('SELECT 1 FROM log_sharing WHERE task_id=?').get(taskId)
}

// Called only after a successful new log row and its receipt have been staged
// in the verified write transaction. A failed publication rolls back all three.
export function markSharedLog(db, taskId) {
  if (logVersion(db) === PRIVATE_VERSION) db.exec(`${SHARING}; PRAGMA user_version=${VERSION};`)
  db.prepare('INSERT INTO log_sharing (task_id) VALUES (?)').run(taskId)
}

function verify(db) {
  const version = logVersion(db)
  if (![PRIVATE_VERSION, VERSION].includes(version) ||
      db.prepare('PRAGMA application_id').get().application_id !== APP_ID ||
      db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw badLogStore()
  const schema = db.prepare('SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all()
  const expected = [['log_ops', OPS], ...(version === VERSION ? [['log_sharing', SHARING]] : []), ['logs', LOGS]]
  if (schema.length !== expected.length || expected.some(([name, sql], i) => schema[i].name !== name || schema[i].sql !== sql) ||
      db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw badLogStore()
}

export function logTransaction(DatabaseSync, file, write, body, initialize = false) {
  // A read after a crashed SQLite writer may need rollback-journal recovery.
  // Only a write holder is allowed to recover; a read fails closed meanwhile.
  const db = new DatabaseSync(write && !initialize ? openExistingOnly(file) : file, { readOnly: !write })
  let active = false
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    if (write) db.exec('PRAGMA synchronous=FULL;')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    active = true
    if (initialize) db.exec(`${LOGS}; ${OPS}; ${SHARING}; PRAGMA application_id=${APP_ID}; PRAGMA user_version=${VERSION};`)
    else verify(db)
    const result = body(db)
    db.exec(result.ok ? 'COMMIT' : 'ROLLBACK')
    active = false
    return result
  } finally {
    try { if (active) db.exec('ROLLBACK') } catch {} finally { db.close() }
  }
}

export function initializeLog(DatabaseSync, file, body, beforePublish) {
  // A successful first create is atomic, including the first op receipt.
  // Unique same-volume staging + exclusive publish never overwrites a winner.
  const stage = join(dirname(file), `.mnemos-log-${randomUUID()}.tmp`)
  const fd = openSync(stage, 'wx', 0o600)
  try {
    closeSync(fd)
    const result = logTransaction(DatabaseSync, stage, true, body, true)
    if (!result.ok) return result
    beforePublish()
    try { linkSync(stage, file) } catch (error) {
      if (error.code === 'EEXIST') return null
      throw error
    }
    return result
  } finally {
    try { unlinkSync(stage) } catch { /* Never open temp-name stages as database paths. */ }
  }
}
