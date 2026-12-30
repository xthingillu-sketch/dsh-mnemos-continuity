import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { MemoryStore } from '../src/store.js'
import { createWorkspaces } from '../src/workspaces.js'

const run = promisify(execFile)
const storeUrl = new URL('../src/store.js', import.meta.url).href
const worksUrl = new URL('../src/workspaces.js', import.meta.url).href
const cwd = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-workspaces-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file)
  const work = createWorkspaces({ store, busyMs: 4000 })
  return { dir, file, store, work }
}

function child(script, env, ms = 20000) {
  return run(process.execPath, ['--input-type=module', '-e', script], {
    cwd, env: { ...process.env, ...env }, timeout: ms, maxBuffer: 1024 * 1024,
  })
}

test('parallel processes racing current() create exactly one default work', async (t) => {
  const { file, work } = await fixture(t)
  const script = [
    'import { MemoryStore } from ' + JSON.stringify(storeUrl),
    'import { createWorkspaces } from ' + JSON.stringify(worksUrl),
    'const store = new MemoryStore(process.env.WS_MEMORY_FILE)',
    'const work = createWorkspaces({ store, busyMs: 4000 })',
    'const out = await work.current("race-session", 0)',
    'process.stdout.write(JSON.stringify(out))',
  ].join('\n')
  const env = { WS_MEMORY_FILE: file }
  const results = await Promise.all(Array.from({ length: 6 }, () => child(script, env)))
  const parsed = results.map((r) => JSON.parse(r.stdout))
  for (const r of parsed) assert.equal(r.ok, true, r.code)
  const ids = new Set(parsed.map((r) => r.workId))
  assert.equal(ids.size, 1)
  const list = work.list('race-session')
  assert.equal(list.total, 1)
  assert.deepEqual(work.segments('race-session', parsed[0].workId), [{ start: 0, end: null }])
})

test('parallel granted children append discussion without losing or duplicating seq', async (t) => {
  const { file, store, work } = await fixture(t)
  const w = work.create('owner', { title: 'race talk', seq: 0 })
  const children = []
  for (let i = 1; i <= 6; i++) {
    const sid = 'race-child-' + i
    const mem = await store.remember({ summary: 'race evidence ' + i, content: 'race evidence ' + i, sessionId: sid })
    assert.equal(work.grant('owner', w.workId, sid, true).ok, true)
    assert.equal(work.switch(sid, w.workId, 0).ok, true)
    children.push({ sid, mid: mem.id })
  }
  const script = [
    'import { MemoryStore } from ' + JSON.stringify(storeUrl),
    'import { createWorkspaces } from ' + JSON.stringify(worksUrl),
    'const store = new MemoryStore(process.env.WS_MEMORY_FILE)',
    'const work = createWorkspaces({ store, busyMs: 4000 })',
    'const out = await work.discuss(process.env.WS_SESSION, process.env.WS_WORK_ID, { memoryId: process.env.WS_MEMORY_ID, note: "parallel" })',
    'process.stdout.write(JSON.stringify(out))',
  ].join('\n')
  const results = await Promise.all(children.map((c) => child(script, {
    WS_MEMORY_FILE: file, WS_SESSION: c.sid, WS_WORK_ID: w.workId, WS_MEMORY_ID: c.mid,
  })))
  const parsed = results.map((r) => JSON.parse(r.stdout))
  for (const r of parsed) assert.equal(r.ok, true, r.code)
  const seqs = parsed.map((r) => r.seq).sort((a, b) => a - b)
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6])
  const page = work.discussion(w.workId, { after: 0, limit: 50 })
  assert.equal(page.total, 6)
  assert.equal(page.items.length, 6)
  assert.equal(new Set(page.items.map((p) => p.authorSessionId)).size, 6)
})

test('revocation in the parent is visible to a later child process immediately', async (t) => {
  const { file, store, work } = await fixture(t)
  const w = work.create('owner', { title: 'late write', seq: 0 })
  const mem = await store.remember({ summary: 'late', content: 'late', sessionId: 'late-child' })
  assert.equal(work.grant('owner', w.workId, 'late-child', true).ok, true)
  assert.equal(work.revoke('owner', w.workId, 'late-child').ok, true)
  const script = [
    'import { MemoryStore } from ' + JSON.stringify(storeUrl),
    'import { createWorkspaces } from ' + JSON.stringify(worksUrl),
    'const store = new MemoryStore(process.env.WS_MEMORY_FILE)',
    'const work = createWorkspaces({ store, busyMs: 4000 })',
    'const out = await work.discuss("late-child", process.env.WS_WORK_ID, { memoryId: process.env.WS_MEMORY_ID })',
    'process.stdout.write(JSON.stringify(out))',
  ].join('\n')
  const r = await child(script, { WS_MEMORY_FILE: file, WS_WORK_ID: w.workId, WS_MEMORY_ID: mem.id })
  const parsed = JSON.parse(r.stdout)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, 'FORBIDDEN')
  assert.equal(work.discussion(w.workId).total, 0)
})
