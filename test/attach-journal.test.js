import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { AttachmentJournal, attachmentFileFor } from '../src/attachment-journal.js'

const noop = () => {}
const rejected = (call, code = 'INVALID_ARGS') => assert.rejects(call, { code })
const reserved = (scope = 'global', pointerId = null) => ({
  scope, sessionId: 'worker', opId: 'same', requestHash: 'a'.repeat(64),
  memoryId: randomUUID(), createdAt: Date.now(), pointerId, stage: 'reserved', receipt: null,
})
const keyOf = ({ scope, sessionId, opId }) => ({ scope, sessionId, opId })
const receiptOf = (row, extras = {}) => ({
  ok: true, pointerId: row.pointerId ?? randomUUID(), opId: row.opId, rev: 1, targetId: row.memoryId, ...extras,
})

async function setup(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'mnemos-attach-journal-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const memory = join(dir, 'memory # 合成.json')
  return { dir, memory, path: attachmentFileFor(memory), journal: new AttachmentJournal(memory) }
}

test('missing lookup does not build a sidecar; first reservation and scoped replay survive cold open', async t => {
  const { dir, memory, path, journal } = await setup(t)
  assert.equal(path, `${await fs.realpath(dir)}${process.platform === 'win32' ? '\\' : '/'}memory # 合成.json.attachments.sqlite`)
  const row = reserved(), key = keyOf(row)
  assert.equal(await journal.get(key, noop), null)
  await rejected(() => journal.advance(row, 'writing', null, noop), 'CONFLICT')
  assert.deepEqual(await fs.readdir(dir), [])
  assert.deepEqual(await journal.reserve(row, noop), row)
  const cold = new AttachmentJournal(memory)
  assert.deepEqual(await cold.get(key, noop), row)
  assert.deepEqual(await cold.reserve({ ...row, memoryId: randomUUID(), requestHash: 'b'.repeat(64) }, noop), row)
  assert.equal(await journal.get({ ...key, opId: 'absent' }, noop), null)
  for (const scope of ['session', 'task:t-graphexample-123']) {
    const other = reserved(scope, randomUUID())
    assert.deepEqual(await journal.reserve(other, noop), other)
    assert.deepEqual(await cold.get(keyOf(other), noop), other)
  }
  const other = { ...reserved(), sessionId: 'other-worker' }
  assert.deepEqual(await journal.reserve(other, noop), other)
  assert.deepEqual(await cold.get(key, noop), row)
  assert.equal((await fs.readdir(dir)).length, 1)
})

test('CAS advances only one stage, with original row identity and strict typed receipts', async t => {
  const { journal, memory, path } = await setup(t)
  const row = await journal.reserve(reserved(), noop)
  await rejected(() => journal.advance(row, 'saving', null, noop))
  await rejected(() => journal.advance(row, 'saved', null, noop))
  await rejected(() => journal.advance(row, 'writing', {}, noop))
  const writing = await journal.advance(row, 'writing', null, noop)
  assert.equal(writing.stage, 'writing')
  await rejected(() => journal.advance(row, 'writing', null, noop), 'CONFLICT')
  await rejected(() => journal.advance({ ...writing, memoryId: randomUUID() }, 'saved', null, noop), 'CONFLICT')
  const saved = await journal.advance(writing, 'saved', null, noop)
  const result = receiptOf(row)
  for (const malformed of [null, { ...result, ok: false }, { ...result, targetId: randomUUID() },
    { ...result, opId: 'wrong' }, { ...result, rev: 2 }, { ...result, reason: 'unknown receipt field' }]) {
    assert.throws(() => journal.preparePublication(saved, malformed, noop), {code:'INVALID_ARGS'})
  }
  await rejected(() => journal.advance(saved, 'done', result, noop))
  const pending = journal.preparePublication(saved, result, noop)
  assert.deepEqual(pending, { ...row, stage: 'publishing', receipt: result })
  await rejected(() => journal.advance(pending, 'done', { ...result, pointerId: randomUUID() }, noop), 'CONFLICT')
  const done = await journal.advance(pending, 'done', result, noop)
  assert.deepEqual(done, { ...row, stage: 'done', receipt: result })
  await rejected(() => journal.advance(pending, 'done', result, noop), 'CONFLICT')
  await rejected(() => journal.advance(done, 'reserved', null, noop))
  assert.deepEqual(await new AttachmentJournal(memory).get(keyOf(row), noop), done)
  assert.equal((await fs.readFile(path)).includes(Buffer.from('unknown receipt field')), false)
})

test('receipt distinguishes Ref set, Map put, and same-task Log append', async t => {
  const { journal } = await setup(t)
  const ref = { ...reserved('global', randomUUID()), opId: 'set' }
  const map = { ...reserved('session', randomUUID()), opId: 'put' }
  const log = { ...reserved('task:t-example-1', randomUUID()), opId: 'append' }
  for (const [row, fields, malformed] of [
    [ref, { rev: 2, previousTarget: randomUUID() }, { previousTarget: undefined }],
    [map, { rev: 4, key: 'é', keyRev: 2 }, { key: 'e\u0301' }],
    [log, { rev: 3, seq: 2, replyTo: 1 }, { replyTo: 2 }],
  ]) {
    await journal.reserve(row, noop)
    const writing = await journal.advance(row, 'writing', null, noop)
    const saved = await journal.advance(writing, 'saved', null, noop)
    const result = receiptOf(row, fields)
    assert.throws(() => journal.preparePublication(saved, { ...result, ...malformed }, noop), {code:'INVALID_ARGS'})
    assert.throws(() => journal.preparePublication(saved, { ...result, pointerId: randomUUID() }, noop), {code:'INVALID_ARGS'})
    const pending = journal.preparePublication(saved, result, noop)
    assert.deepEqual((await journal.advance(pending, 'done', result, noop)).receipt, result)
  }
})

test('invalid input and signed lock/view check failures cannot publish a stage', async t => {
  const { dir, journal } = await setup(t)
  const row = reserved(), key = keyOf(row)
  const lost = () => { throw Object.assign(new Error('lost'), { code: 'BUSY' }) }
  const hidden = { ...row }
  Object.defineProperty(hidden, 'memoryId', { enumerable: false })
  const accessor = { ...row }
  Object.defineProperty(accessor, 'memoryId', { get() { assert.fail('input accessor was evaluated') } })
  for (const malformed of [
    { ...row, scope: 'task:../else' }, { ...row, sessionId: 'with spaces' },
    { ...row, opId: 'sk-' + 'x'.repeat(30) }, { ...row, requestHash: 'A'.repeat(64) },
    { ...row, memoryId: 'not-a-uuid' }, { ...row, createdAt: NaN },
    { ...row, summary: 'canary must not enter SQLite' }, { ...row, stage: 'writing' },
    hidden, accessor,
  ]) await rejected(() => journal.reserve(malformed, noop))
  await rejected(() => journal.get({ ...key, unexpected: 1 }, noop))
  await rejected(() => journal.reserve(row, async () => { throw Error('asynchronous fence') }))
  await rejected(() => journal.get(key, lost), 'BUSY')
  await rejected(() => journal.reserve(row, lost), 'BUSY')
  let checks = 0
  await rejected(() => journal.reserve(row, () => { if (++checks === 4) lost() }), 'BUSY')
  assert.deepEqual(await fs.readdir(dir), [])
  await journal.reserve(row, noop)
  checks = 0
  await rejected(() => journal.advance(row, 'writing', null, () => { if (++checks === 3) lost() }), 'BUSY')
  assert.deepEqual(await journal.get(key, noop), row)
})

test('canonical sibling follows directory aliases, not primary or journal filename links', async t => {
  const { dir, memory, path, journal } = await setup(t)
  const targetDir = join(dir, 'real'), aliasDir = join(dir, 'alias')
  await fs.mkdir(targetDir)
  await fs.symlink(targetDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(attachmentFileFor(join(aliasDir, 'missing', 'memory.json')), attachmentFileFor(join(targetDir, 'missing', 'memory.json')))
  const linked = join(targetDir, 'foreign.json')
  await fs.writeFile(linked, '[]')
  try {
    await fs.symlink(linked, memory, 'file')
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      t.diagnostic('OS disallows file symlinks; inspect directory alias and non-file guards only')
    } else throw error
  }
  if (await fs.lstat(memory).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })) {
    await rejected(() => journal.get(keyOf(reserved()), noop), 'STORE_UNAVAILABLE')
    await fs.unlink(memory)
    await fs.symlink(linked, path, 'file')
    await rejected(() => journal.reserve(reserved(), noop), 'STORE_UNAVAILABLE')
    assert.equal(await fs.readFile(linked, 'utf8'), '[]')
    await fs.unlink(path)
  }
  await fs.mkdir(path)
  await rejected(() => journal.reserve(reserved(), noop), 'STORE_UNAVAILABLE')
  assert.equal((await fs.lstat(path)).isDirectory(), true)
})

test('unknown hard links and foreign side files fail closed without changing their targets', async t => {
  const { dir, memory, path, journal } = await setup(t)
  const peer = join(dir, 'peer')
  const row = reserved()
  await fs.writeFile(peer, '[]')
  await fs.link(peer, memory)
  await rejected(() => journal.get(keyOf(row), noop), 'STORE_UNAVAILABLE')
  await fs.unlink(memory)
  await journal.reserve(row, noop)
  const duplicate = join(dir, 'duplicate.sqlite')
  await fs.link(path, duplicate)
  await rejected(() => journal.get(keyOf(row), noop), 'STORE_UNAVAILABLE')
  await fs.unlink(duplicate)
  const stage = join(dir, `.mnemos-attachment-${randomUUID()}.tmp`)
  await fs.link(path, stage)
  assert.deepEqual(await journal.get(keyOf(row), noop), row)
  await fs.unlink(stage)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const foreign = `${path}${suffix}`
    await fs.link(peer, foreign)
    await rejected(() => journal.advance(row, 'writing', null, noop), 'STORE_UNAVAILABLE')
    assert.equal(await fs.readFile(peer, 'utf8'), '[]')
    await fs.unlink(foreign)
  }
  assert.deepEqual(await journal.get(keyOf(row), noop), row)
})

test('corrupt, wrong-app, wrong-schema, and malformed row records fail closed', async t => {
  const { journal, path } = await setup(t)
  const row = reserved()
  for (const garbage of ['', 'not sqlite']) {
    await fs.writeFile(path, garbage)
    await rejected(() => journal.get(keyOf(row), noop), 'STORE_UNAVAILABLE')
    await rejected(() => journal.reserve(row, noop), 'STORE_UNAVAILABLE')
    assert.equal(await fs.readFile(path, 'utf8'), garbage)
    await fs.unlink(path)
  }
  let db = new DatabaseSync(path)
  try { db.exec('CREATE TABLE ForeignData (id INTEGER);') } finally { db.close() }
  const foreign = await fs.readFile(path)
  await rejected(() => journal.reserve(row, noop), 'STORE_UNAVAILABLE')
  assert.deepEqual(await fs.readFile(path), foreign)
  await fs.unlink(path)
  await journal.reserve(row, noop)
  db = new DatabaseSync(path)
  try { db.exec('CREATE TABLE Unexpected (id INTEGER);') } finally { db.close() }
  await rejected(() => journal.get(keyOf(row), noop), 'STORE_UNAVAILABLE')
  db = new DatabaseSync(path)
  try {
    db.exec('DROP TABLE Unexpected;')
    db.prepare('UPDATE attachments SET request_hash=?').run('A'.repeat(64))
  } finally { db.close() }
  await rejected(() => journal.get(keyOf(row), noop), 'STORE_UNAVAILABLE')
  await rejected(() => journal.reserve(row, noop), 'STORE_UNAVAILABLE')
  await rejected(() => journal.advance(row, 'writing', null, noop), 'STORE_UNAVAILABLE')
})

test('active SQLite writer reports BUSY; the same row works after release', async t => {
  const { journal, path } = await setup(t)
  const row = await journal.reserve(reserved(), noop)
  const held = new DatabaseSync(path)
  try {
    held.exec('BEGIN IMMEDIATE')
    await rejected(() => journal.get(keyOf(row), noop), 'BUSY')
    await rejected(() => journal.reserve(row, noop), 'BUSY')
    await rejected(() => journal.advance(row, 'writing', null, noop), 'BUSY')
  } finally { held.close() }
  assert.deepEqual(await journal.get(keyOf(row), noop), row)
})

test('existing get recovers a genuinely hot rollback journal after forced process exit', async t => {
  const { journal, path, memory } = await setup(t)
  const row = await journal.reserve(reserved(), noop)
  const before = await fs.readFile(path)
  const child = spawnSync(process.execPath, ['-e', [
    "const { DatabaseSync } = require('node:sqlite')",
    "const db = new DatabaseSync(process.argv[1])",
    "db.exec('PRAGMA cache_size=1; BEGIN EXCLUSIVE')",
    "db.exec(\"UPDATE attachments SET stage='writing'\")",
    "const rows = db.prepare('INSERT INTO attachments SELECT scope,session_id,?,request_hash,memory_id,created_at,pointer_id,stage,receipt FROM attachments WHERE op_id=?')",
    "for (let i=0; i<180; i++) rows.run('spill-' + i + 'x'.repeat(100), 'same')",
    "process.exit(73)",
  ].join('\n'), path], { encoding: 'utf8' })
  assert.equal(child.error, undefined)
  assert.equal(child.status, 73, child.stderr)
  const rollback = await fs.readFile(`${path}-journal`)
  assert.equal(rollback.subarray(0, 8).toString('hex'), 'd9d505f920a163d7')
  assert.notDeepEqual(await fs.readFile(path), before)
  assert.deepEqual(await new AttachmentJournal(memory).get(keyOf(row), noop), row)
  await assert.rejects(fs.stat(`${path}-journal`), { code: 'ENOENT' })
  assert.deepEqual(await fs.readFile(path), before)
})

test('process exit immediately before first publication leaves no public ledger', async t => {
  const { dir, memory, path, journal } = await setup(t)
  const row = reserved()
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
    'const { AttachmentJournal } = await import(process.argv[1])',
    'const journal = new AttachmentJournal(process.argv[2])',
    'let checks = 0',
    'await journal.reserve(JSON.parse(process.argv[3]), () => { if (++checks === 5) process.exit(74) })',
  ].join('\n'), new URL('../src/attachment-journal.js', import.meta.url).href, memory, JSON.stringify(row)], { encoding: 'utf8' })
  assert.equal(child.error, undefined)
  assert.equal(child.status, 74, child.stderr)
  await assert.rejects(fs.lstat(path), { code: 'ENOENT' })
  const [privateStage] = await fs.readdir(dir)
  assert.match(privateStage, /^\.mnemos-attachment-.*\.tmp$/)
  const staged = new DatabaseSync(join(dir, privateStage), { readOnly: true })
  try {
    assert.equal(staged.prepare('SELECT memory_id FROM attachments').get().memory_id, row.memoryId)
  } finally { staged.close() }
  assert.equal(await journal.get(keyOf(row), noop), null)
  const retry = { ...row, memoryId: randomUUID() }
  assert.deepEqual(await journal.reserve(retry, noop), retry)
  assert.deepEqual(await journal.get(keyOf(row), noop), retry)
})

test('first publisher in another process wins the exclusive-link race without being replaced', async t => {
  const { memory, journal } = await setup(t)
  const contender = reserved()
  const winner = { ...contender, memoryId: randomUUID(), requestHash: 'b'.repeat(64) }
  let checks = 0, published = false
  const actual = await journal.reserve(contender, () => {
    if (++checks !== 5) return
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
      'const { AttachmentJournal } = await import(process.argv[1])',
      'const row = await new AttachmentJournal(process.argv[2]).reserve(JSON.parse(process.argv[3]), () => {})',
      'process.stdout.write(row.memoryId)',
    ].join('\n'), new URL('../src/attachment-journal.js', import.meta.url).href, memory, JSON.stringify(winner)], { encoding: 'utf8' })
    assert.equal(child.error, undefined)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, winner.memoryId)
    published = true
  })
  assert.equal(published, true)
  assert.deepEqual(actual, winner)
  assert.deepEqual(await new AttachmentJournal(memory).get(keyOf(contender), noop), winner)
})
