import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryStore } from '../src/store.js'
import { acquireLock, releaseLock } from '../src/store-lock.js'

const actor = 'synthetic-session'
const fields = { summary: 'attached', content: 'a local test note' }
const createdAt = 1766400000000
const invalid = { code: 'INVALID_ARGS' }
const unavailable = { code: 'STORE_UNAVAILABLE' }
const conflict = { code: 'CONFLICT' }
const absent = { code: 'ENOENT' }
const recordsOnDisk = async file => JSON.parse(await fs.readFile(file, 'utf8'))

async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'mnemos-attach-target-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const file = join(dir, 'memory.json')
  return { dir, file, store: new MemoryStore(file, { lockRetries: 0 }) }
}

test('missing main file may be probed without creating it and inserted once with the reserved metadata', async t => {
  const { file, dir, store } = await fixture(t)
  const id = randomUUID()
  let escapedCheck, escapedView, usedInsert, before
  await store.withAttachmentWrite(async ctx => {
    const { check, view } = ctx
    escapedCheck = check
    escapedView = view
    usedInsert = ctx.insert
    check()
    view.check()
    assert.equal(view.records.size, 0)
    assert.equal(view.lookup(id), undefined)
    assert.equal(view.tombstoned(id), false)
    await assert.rejects(fs.stat(file), absent)
  })
  assert.throws(escapedCheck, unavailable)
  assert.throws(escapedView.check, unavailable)
  await assert.rejects(usedInsert(fields, id, actor, createdAt), unavailable)
  assert.deepEqual(await fs.readdir(dir), [])

  const record = await store.withAttachmentWrite(async ctx => {
    before = ctx.view
    const check = ctx.check
    const actual = await ctx.insert({ ...fields, tags: ['sample', 'sample'], source: 'validation', salience: 'high' }, id, actor, createdAt)
    assert.throws(before.check, unavailable)
    check()
    ctx.view.check()
    assert.notEqual(ctx.view, before)
    assert.deepEqual(ctx.view.lookup(id), actual)
    await assert.rejects(ctx.insert(fields, randomUUID(), actor, createdAt), conflict)
    return actual
  })
  assert.deepEqual(record, {
    id, taskId: null, tags: ['sample'], summary: fields.summary, detail: fields.content, layer: 'short',
    salience: 'high', recency: createdAt, createdAt, version: 1, source: 'validation', dormIn: [], sessionId: actor,
  })
  assert.deepEqual(await recordsOnDisk(file), [record])
  assert.deepEqual(store.memories.get(id), record)
  assert.deepEqual((await store.readPointerView()).lookup(id), record)
  const cold = new MemoryStore(file)
  await cold.ensureLoaded()
  assert.deepEqual(cold.memories.get(id), record)
  assert.deepEqual(await fs.readdir(dir), ['memory.json'])
})

test('shared record construction preserves owner auto-tagging and plain remember rejects hidden attach', async t => {
  const { file, store } = await fixture(t)
  const { taskId } = await store.openTask({ sessionId: actor, goal: 'Synthetic task' })
  const taskFields = { ...fields, taskId, tags: ['sample', 'task=group', 'sample'] }
  const attached = await store.withAttachmentWrite(ctx => ctx.insert(taskFields, randomUUID(), actor, createdAt))
  const plain = await store.remember({ ...taskFields, sessionId: actor })
  const omitClock = ({ id, recency, createdAt, ...row }) => row
  assert.deepEqual(omitClock(attached), omitClock(plain))
  assert.deepEqual(attached.tags, ['sample', 'task:group', `task:${taskId}`])
  const participant = await store.withAttachmentWrite(ctx => ctx.insert(taskFields, randomUUID(), 'participant', createdAt))
  assert.deepEqual(participant.tags, ['sample', 'task:group'])
  const before = await fs.readFile(file)
  await assert.rejects(store.remember({ ...fields, attach: null }), invalid)
  await assert.rejects(store.remember({ ...fields, attach: {} }), invalid)
  await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert({ ...fields, sessionId: 'forged' }, randomUUID(), actor, createdAt)), invalid)
  await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert({ ...fields, source: 'deprecated' }, randomUUID(), actor, createdAt)), invalid)
  const syntheticSecret = 'Bearer ' + 'a'.repeat(24)
  await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert({ ...fields, content: syntheticSecret }, randomUUID(), actor, createdAt)),
    error => error.code === 'INVALID_ARGS' && !error.message.includes(syntheticSecret))
  assert.deepEqual(await fs.readFile(file), before)
})

test('strict target rejects duplicate IDs, persisted ghosts and tombstones without changing their bytes', async t => {
  const { file, store } = await fixture(t)
  const live = await store.remember(fields)
  const tomb = randomUUID()
  const ghost = { ...live, id: tomb }
  await fs.writeFile(file, JSON.stringify([live, ghost]))
  await fs.writeFile(store.tombstonePath, JSON.stringify({ [tomb]: createdAt }))
  const before = await fs.readFile(file)
  await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert(fields, live.id, actor, createdAt)), conflict)
  await assert.rejects(store.withAttachmentWrite(ctx => {
    assert.equal(ctx.view.lookup(tomb), undefined)
    assert.equal(ctx.view.tombstoned(tomb), true)
    return ctx.insert(fields, tomb, actor, createdAt)
  }), conflict)
  assert.deepEqual(await fs.readFile(file), before)
  const newRecord = await store.withAttachmentWrite(ctx => ctx.insert(fields, randomUUID(), actor, createdAt))
  assert.deepEqual(await recordsOnDisk(file), [live, ghost, newRecord])
  assert.equal(store.memories.has(tomb), false)
  assert.equal(store.tombstones.has(tomb), true)
})

test('bad main and tombstone bytes are not repaired or mistaken for an absent store', async t => {
  const { file, store } = await fixture(t)
  for (const raw of ['{', '{}', '[null]', '[{"id":"x"},{"id":"x"}]']) {
    await fs.writeFile(file, raw)
    const callback = t.mock.fn()
    await assert.rejects(store.withAttachmentWrite(callback), unavailable)
    assert.equal(callback.mock.callCount(), 0)
    assert.equal(await fs.readFile(file, 'utf8'), raw)
  }
  await fs.writeFile(file, '[]')
  for (const raw of ['{', '[]', '{"id":"bad-time"}', '{"id":null}']) {
    await fs.writeFile(store.tombstonePath, raw)
    const callback = t.mock.fn()
    await assert.rejects(store.withAttachmentWrite(callback), unavailable)
    assert.equal(callback.mock.callCount(), 0)
    assert.equal(await fs.readFile(store.tombstonePath, 'utf8'), raw)
    assert.equal(await fs.readFile(file, 'utf8'), '[]')
  }
  await fs.unlink(store.tombstonePath)
  const brokenUtf8 = Buffer.concat([Buffer.from('[{"id":"'), Buffer.of(0xff), Buffer.from('"}]')])
  await fs.writeFile(file, brokenUtf8)
  await assert.rejects(store.withAttachmentWrite(() => assert.fail()), unavailable)
  assert.deepEqual(await fs.readFile(file), brokenUtf8)
})

test('symlink-shaped main or tombstone files fail closed, including a dangling main link', async t => {
  const { file, dir, store } = await fixture(t)
  const borrowed = join(dir, 'another-memory.json')
  await fs.writeFile(borrowed, '[]')
  try { await fs.symlink(borrowed, file, 'file') } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOSYS') return t.skip(`symlink unavailable: ${error.code}`)
    throw error
  }
  const callback = t.mock.fn()
  await assert.rejects(store.withAttachmentWrite(callback), unavailable)
  assert.equal(await fs.readFile(borrowed, 'utf8'), '[]')
  assert((await fs.lstat(file)).isSymbolicLink())
  await fs.unlink(borrowed)
  await assert.rejects(store.withAttachmentWrite(callback), unavailable)
  await fs.unlink(file)
  await fs.writeFile(file, '[]')
  await fs.writeFile(borrowed, '{}')
  await fs.symlink(borrowed, store.tombstonePath, 'file')
  await assert.rejects(store.withAttachmentWrite(callback), unavailable)
  assert.equal(callback.mock.callCount(), 0)
  assert.equal(await fs.readFile(borrowed, 'utf8'), '{}')
})

test('a directory alias at a file path is rejected for the main file, tombstones and lease', async t => {
  const { file, dir, store } = await fixture(t)
  const directory = join(dir, 'existing-dir')
  await fs.mkdir(directory)
  const peer = join(directory, 'unrelated.json')
  await fs.writeFile(peer, '[]')
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  for (const location of [file, store.tombstonePath, store.lockPath]) {
    try { await fs.symlink(directory, location, kind) } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOSYS') return t.skip(`directory alias unavailable: ${error.code}`)
      throw error
    }
    await assert.rejects(store.withAttachmentWrite(() => assert.fail()),
      location === store.lockPath ? { code: 'BUSY' } : unavailable)
    assert((await fs.lstat(location)).isSymbolicLink())
    assert.equal(await fs.readFile(peer, 'utf8'), '[]')
    await fs.unlink(location)
  }
})

test('a contended lease cannot be bypassed; local saves wait for callback completion', async t => {
  const { file, store } = await fixture(t)
  const holder = await acquireLock(file)
  assert(holder.ok)
  try {
    const callback = t.mock.fn()
    await assert.rejects(store.withAttachmentWrite(callback), { code: 'BUSY' })
    assert.equal(callback.mock.callCount(), 0)
    await assert.rejects(fs.stat(file), absent)
  } finally { await releaseLock(file, holder) }
  const id = randomUUID()
  let save
  await store.withAttachmentWrite(async ctx => {
    const other = new MemoryStore(file, { lockRetries: 0 })
    await assert.rejects(other.withAttachmentWrite(() => assert.fail('simultaneous lock')), { code: 'BUSY' })
    await ctx.insert(fields, id, actor, createdAt)
    save = store.remember({ summary: 'queued', content: 'local save' })
    const fileRows = await recordsOnDisk(file)
    assert.deepEqual(fileRows.map(row => row.id), [id])
  })
  const queued = await save
  assert.deepEqual((await recordsOnDisk(file)).map(row => row.id), [id, queued.id])
})

test('ordinary in-flight staging survives attachment without piggybacking on its durable write', async t => {
  const { file, store } = await fixture(t)
  const edited = await store.remember({ summary: 'edit me' })
  const deleted = await store.remember({ summary: 'delete me' })
  const attachment = randomUUID()
  const peer = new MemoryStore(file)
  const peerRecord = await peer.remember({ summary: 'concurrent disk contribution' })
  let localCreate, localDelete, localEdit
  await store.withAttachmentWrite(async ctx => {
    assert(ctx.view.lookup(peerRecord.id))
    localCreate = store.remember({ summary: 'staged only' })
    localDelete = store.delete(deleted.id)
    localEdit = store.open(edited.id)
    await Promise.resolve()
    const oldRecency = ctx.view.lookup(edited.id).recency
    assert.equal(store.memories.has(deleted.id), false)
    assert.equal(ctx.view.tombstoned(deleted.id), false)
    assert(ctx.view.lookup(deleted.id))
    await assert.rejects(ctx.insert(fields, deleted.id, actor, createdAt), conflict)
    // A rejected conflict did not perform the write; use a separate callback to verify publishing below.
    assert.equal(ctx.view.lookup(edited.id).recency, oldRecency)
  })
  await Promise.all([localCreate, localDelete, localEdit])
  const reopened = await store.remember({ summary: 'pending delete during rename' })
  let stagedCreate, stagedDelete
  const stageInRename = fs.rename
  let injected = 0
  try {
    fs.rename = async function (from, to, ...args) {
      if (to === file && String(from).startsWith(`${file}.`) && from !== `${file}.tmp`) {
        injected++
        stagedCreate = store.remember({ summary: 'next queued save' })
        stagedDelete = store.delete(reopened.id)
        await Promise.resolve()
      }
      return stageInRename.call(this, from, to, ...args)
    }
    await store.withAttachmentWrite(async ctx => {
      const before = await recordsOnDisk(file)
      const record = await ctx.insert(fields, attachment, actor, createdAt)
      assert.equal(injected, 1)
      assert.deepEqual(await recordsOnDisk(file), [...before, record])
      assert(ctx.view.lookup(reopened.id))
      assert.equal(ctx.view.tombstoned(reopened.id), false)
      assert(!store.memories.has(reopened.id))
      assert.equal(store.tombstones.has(reopened.id), true)
      assert([...store.memories.values()].some(row => row.summary === 'next queued save'))
      assert.deepEqual(JSON.parse(store.baseline.get(attachment)), record)
      record.detail = 'mutating the receipt cannot change the cache or latest view'
      assert.equal(store.memories.get(attachment).detail, fields.content)
      assert.equal(ctx.view.lookup(attachment).detail, fields.content)
      ctx.view.records.delete(attachment)
      assert.equal(ctx.view.lookup(attachment).detail, fields.content)
      assert.throws(() => { ctx.view.lookup(attachment).tags.push('no mutation') }, TypeError)
    })
  } finally { fs.rename = stageInRename }
  const [saved] = await Promise.all([stagedCreate, stagedDelete])
  const finalRows = await recordsOnDisk(file)
  assert(finalRows.some(row => row.id === saved.id))
  assert(finalRows.some(row => row.id === attachment))
  assert(finalRows.some(row => row.id === peerRecord.id))
  assert(!finalRows.some(row => row.id === reopened.id))
})

test('a post-rename read failure reports uncertainty while the exact committed row is recoverable', async t => {
  const { file, store } = await fixture(t)
  const id = randomUUID()
  const original = '{"id":"legacy","value":1e400,"detail":"comma, bracket ]"}'
  await fs.writeFile(file, `[${original}]`)
  const readFile = fs.readFile
  const rename = fs.rename
  let committed = false, hits = 0
  try {
    fs.rename = async (from, to, ...args) => {
      await rename(from, to, ...args)
      if (to === file) committed = true
    }
    fs.readFile = async (name, ...args) => {
      if (name === file && committed) {
        hits++
        throw Object.assign(Error('synthetic post-commit failure'), { code: 'EIO' })
      }
      return readFile(name, ...args)
    }
    await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert(fields, id, actor, createdAt)), unavailable)
  } finally {
    fs.readFile = readFile
    fs.rename = rename
  }
  assert.equal(committed, true)
  assert.equal(hits, 1)
  assert((await fs.readFile(file, 'utf8')).startsWith(`[${original},`))
  assert.equal(store.memories.has(id), false)
  await store.withAttachmentWrite(ctx => {
    assert.equal(ctx.view.lookup(id).createdAt, createdAt)
    assert.equal(ctx.view.lookup(id).detail, fields.content)
    assert.equal(ctx.view.lookup('legacy').value, Infinity)
  })
  await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert(fields, id, actor, createdAt)), conflict)
  assert.equal((await recordsOnDisk(file)).filter(record => record.id === id).length, 1)
})

test('publish rechecks the main lease and tombstone signature after staging a private temp', async t => {
  const { file, dir, store } = await fixture(t)
  await store.remember(fields)
  const baseline = await fs.readFile(file)
  const writeFile = fs.writeFile
  for (const damage of ['lease', 'main', 'tombstone']) {
    let hits = 0
    try {
      fs.writeFile = async function (name, ...args) {
        const result = await writeFile.call(this, name, ...args)
        if (String(name).startsWith(`${file}.`) && String(name).endsWith('.tmp')) {
          hits++
          if (damage === 'lease') await writeFile(store.lockPath, 'invalid replacement')
          if (damage === 'main') await writeFile(file, '[]')
          if (damage === 'tombstone') await writeFile(store.tombstonePath, '{}')
        }
        return result
      }
      await assert.rejects(store.withAttachmentWrite(ctx => ctx.insert(fields, randomUUID(), actor, createdAt)), unavailable)
      assert.equal(hits, 1)
      assert.deepEqual(await fs.readFile(file), damage === 'main' ? Buffer.from('[]') : baseline)
      assert(!(await fs.readdir(dir)).some(name => name.endsWith('.tmp')))
    } finally {
      fs.writeFile = writeFile
      if (damage === 'lease') await fs.unlink(store.lockPath)
      if (damage === 'main') await fs.writeFile(file, baseline)
      if (damage === 'tombstone') await fs.unlink(store.tombstonePath)
    }
  }
  const good = await store.withAttachmentWrite(ctx => ctx.insert(fields, randomUUID(), actor, createdAt))
  assert((await recordsOnDisk(file)).some(row => row.id === good.id))
})

test('callback failures release the lock and leave the same-instance queue usable', async t => {
  const { file, store } = await fixture(t)
  const failure = Error('synthetic callback failure')
  await assert.rejects(store.withAttachmentWrite(() => { throw failure }), error => error === failure)
  await assert.rejects(fs.stat(store.lockPath), absent)
  const result = await store.remember({ ...fields, id: randomUUID(), createdAt: -1 })
  assert.notEqual(result.createdAt, -1)
  assert.deepEqual(await recordsOnDisk(file), [result])
})
