import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkMemoryIntegrity } from '../scripts/memory-integrity-check.mjs'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const CLI = fileURLToPath(new URL('../scripts/memory-integrity-check.mjs', import.meta.url))
const OLD = '00000000-0000-4000-8000-000000000001'
const NEW = '00000000-0000-4000-8000-000000000002'
const HOOK = '00000000-0000-4000-8000-000000000003'
const OTHER = '00000000-0000-4000-8000-000000000004'
const MISSING = '00000000-0000-4000-8000-000000000005'
const REF = 'ptr:global/window/current'
const ADMIN = { sessionId: 'session-test-maintainer', maintainer: true }
const win = (id, createdAt, tags = ['rolling-window']) => ({ id, createdAt, tags, source: 'autobiography', layer: 'permanent', category: 'other', summary: '最近窗口实体' })
const hook = (address = REF) => ({ id: HOOK, summary: `每轮开始先 open 最近窗口：open:${address}；收尾滚动。`, source: 'autobiography', layer: 'permanent', category: 'identity', tags: ['identity-pointer'] })
const fails = report => report.fails.map(item => item.code)
const warns = report => report.warns.map(item => item.code)

async function fixture(t, records) {
  const dir = await mkdtemp(fileURLToPath(new URL('./.pointer-integrity-', import.meta.url)))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
  const memory = join(dir, 'memory.json')
  const put = next => writeFile(memory, JSON.stringify(next))
  await put(records)
  const db = new PointerStore(memory)
  let sequence = 0
  const lookup = id => records.find(record => record.id === id)
  const create = (target = NEW, id = REF) => db.manage({ action: 'create', id, type: 'ref', target, opId: `create-${++sequence}` }, ADMIN, lookup)
  const audit = () => checkMemoryIntegrity(memory)
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', timeout: 10000 })
  return { dir, memory, db, put, create, audit, cli, lookup }
}

test('legacy UUID and live Ref can independently check the latest window', async t => {
  const records = [win(OLD, 10), win(NEW, 20, ['recent-window'])]
  const x = await fixture(t, [...records, hook(NEW)])
  const legacy = await x.audit()
  assert.deepEqual(fails(legacy), [])
  assert.deepEqual(warns(legacy), [])
  assert.deepEqual(await readdir(x.dir), ['memory.json'], 'UUID audit must not create a sidecar')
  await x.put([...records, hook()])
  assert.equal((await x.create()).ok, true)
  const map = pointerFileFor(x.memory)
  const before = await Promise.all([readFile(x.memory), readFile(map), readdir(x.dir)])
  const result = x.cli(x.memory, '--json')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(fails(report), [])
  assert.deepEqual(warns(report), [])
  assert.equal(report.pointerRefs, 1)
  assert.deepEqual(await Promise.all([readFile(x.memory), readFile(map), readdir(x.dir)]), before, 'check must not modify or add files')
})

test('T03: unconfigured ref is a failure; it cannot fall through to F-none', async t => {
  const x = await fixture(t, [win(NEW, 20), hook()])
  const result = x.cli(x.memory, '--json')
  assert.equal(result.status, 1, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(fails(report), ['A-ref', 'F-ref'])
  assert.deepEqual(warns(report), [])
  assert.deepEqual(await readdir(x.dir), ['memory.json'], 'a failed read cannot initialize SQLite')
})

test('T03: duplicate UUID and Ref window hooks remain duplicates across syntaxes', async t => {
  const second = { ...hook(NEW), id: OTHER, summary: `完全不同的措辞仍表示最近窗口 open:${NEW}。` }
  const x = await fixture(t, [win(NEW, 20), hook(), second])
  assert.equal((await x.create()).ok, true)
  assert.deepEqual(fails(await x.audit()), ['B-dup', 'F-multi'])
})

test('T03: malformed/unimplemented refs cannot resolve as a shorter working address', async t => {
  const records = [win(NEW, 20)]
  const x = await fixture(t, [...records, hook()])
  assert.equal((await x.create()).ok, true)
  for (const address of [`${REF}@0`, `${REF}；@0`, `${REF}；。@0`, `${REF}。#`, `${REF}。#key`, `${REF}#key`, 'ptr:global//window', 'ptr:task/t1/window']) {
    await x.put([...records, hook(address)])
    const report = await x.audit()
    assert.deepEqual(fails(report), ['A-ref', 'F-ref'], address)
    // Under P2, a key on an existing Ref is INVALID_REF, but a key on an
    // unknown base name (here the literal full stop is part of the name) is
    // still UNAVAILABLE. Either way it must not shorten to the working base.
    const expected = address === `${REF}。#key` ? /UNAVAILABLE/ : /INVALID_REF/
    assert.match(report.fails[0].msg, expected, address)
  }
  await x.put([...records, { ...hook(), summary: '每轮开始先 open 最近窗口' }])
  assert.deepEqual(fails(await x.audit()), ['F-noopen'])
  await x.put([...records, { ...hook(), summary: '这是最近窗口：`open:' + REF }])
  assert.deepEqual(fails(await x.audit()), ['A-ref', 'F-ref'], 'unclosed quote is not a valid delimiter')
})

test('bare Chinese prose delimiters and explicit punctuation literals are distinct', async t => {
  const records = [win(OLD, 10), win(NEW, 20)]
  const x = await fixture(t, records)
  assert.equal((await x.create(NEW)).ok, true)
  assert.equal((await x.create(OLD, `${REF}。`)).ok, true)
  assert.equal((await x.create(NEW, `${REF}；留痕。`)).ok, true)
  assert.equal((await x.create(NEW, REF + '`。')).ok, true)
  for (const summary of [
    `先 open:${REF}。最近窗口`,
    `先 open:${REF}；这是最近窗口`,
    '先 `open:' + REF + '；留痕。`；这是最近窗口',
    '先 ``open:' + REF + '`。``；这是最近窗口',
  ]) {
    await x.put([...records, { ...hook(), tags: ['identity-pointer', 'recent-window'], summary }])
    assert.deepEqual(fails(await x.audit()), [], summary)
  }
  await x.put([...records, { ...hook(), summary: '先 `open:' + REF + '。`；这是最近窗口' }])
  assert.deepEqual(fails(await x.audit()), ['F-stale'], 'backticks must preserve the full stop')
})

test('T03: deprecated, stale, pinned and closed Ref each fail the live hook', async t => {
  const records = [win(OLD, 10), win(NEW, 20)]
  const x = await fixture(t, [...records, hook()])
  assert.equal((await x.create(OLD)).ok, true)
  assert.deepEqual(fails(await x.audit()), ['F-stale'])
  await x.put([{ ...records[0], source: 'deprecated' }, records[1], hook()])
  assert.deepEqual(fails(await x.audit()), ['A-deprecated', 'F-deprecated'])
  await x.put([...records, hook(`${REF}@1`)])
  assert.deepEqual(fails(await x.audit()), ['F-pinned', 'F-stale'])
  await x.put([...records, hook()])
  const closed = await x.db.manage({ action: 'close', id: REF, expectedRev: 1, opId: 'close-1' }, ADMIN, x.lookup)
  assert.equal(closed.ok, true)
  const report = await x.audit()
  assert.deepEqual(fails(report), ['A-ref', 'F-ref'])
  assert.match(report.fails[0].msg, /CLOSED/)
})

test('snapshot hard-delete tombstones prevent reviving targets left in memory.json', async t => {
  const x = await fixture(t, [win(NEW, 20), hook()])
  assert.equal((await x.create()).ok, true)
  await writeFile(join(x.dir, 'memory-tombstones.json'), JSON.stringify({ [NEW]: 1234 }))
  const report = await x.audit()
  assert.deepEqual(fails(report), ['A-missing', 'F-missing'])
})

test('current windows require an active entry; a genuinely empty snapshot only warns', async t => {
  const current = win(NEW, 20, ['recent-window', 'identity-pointer'])
  const retired = { ...hook(NEW), source: 'deprecated' }
  const frozen = { ...hook(NEW), id: OTHER, tags: ['identity-pointer', 'window-archive'] }
  const x = await fixture(t, [current, retired, frozen])
  assert.deepEqual(fails(await x.audit()), ['F-none'])
  await x.put([current])
  assert.deepEqual(fails(await x.audit()), ['F-none'])
  await x.put([])
  const empty = await x.audit()
  assert.deepEqual(fails(empty), [])
  assert.deepEqual(warns(empty), ['F-none'])
})

test('audit refuses session-owned refs and corrupted pointer sidecars', async t => {
  const sessionRef = 'ptr:session/window/current'
  const x = await fixture(t, [win(NEW, 20), hook(sessionRef)])
  assert.equal((await x.create(NEW, sessionRef)).ok, true)
  const session = await x.audit()
  assert.deepEqual(fails(session), ['A-ref', 'F-ref'])
  assert.match(session.fails[0].msg, /UNAVAILABLE/)
  const sidecar = pointerFileFor(x.memory)
  const bad = Buffer.from('not a pointer database')
  await writeFile(sidecar, bad)
  await x.put([win(NEW, 20), hook()])
  const corrupt = await x.audit()
  assert.deepEqual(fails(corrupt), ['A-ref', 'F-ref'])
  assert.match(corrupt.fails[0].msg, /STORE_UNAVAILABLE/)
  assert.deepEqual(await readFile(sidecar), bad)
  await x.put([win(NEW, 20), hook(NEW)])
  assert.deepEqual(fails(await x.audit()), [], 'legacy UUID does not depend on SQLite')
})

test('a newer explicit rolling window with a wrong layer is visible and invalid', async t => {
  const records = [win(OLD, 10), { ...win(NEW, 20), layer: 'cold' }]
  const x = await fixture(t, [...records, hook(OLD)])
  assert.deepEqual(fails(await x.audit()), ['F-window-layer', 'F-stale'])
  await x.put([...records, hook(NEW)])
  const report = await x.audit()
  assert.deepEqual(fails(report), ['F-window-layer'])
  assert.deepEqual(warns(report), ['F-layer'])
})

test('legacy headroom and superseded chain warnings survive; frozen references do not fail', async t => {
  const records = [win(NEW, 20), hook(NEW),
    { id: OLD, source: 'deprecated', createdAt: 30, deprecatedAt: 99, summary: `留痕 open:${MISSING}`, supersededBy: MISSING, inject: { injected: true, usedChars: 45, budget: 100 } },
    { id: OTHER, createdAt: 31, source: 'autobiography', category: 'identity', tags: ['identity-pointer', 'window-archive'], summary: `最近窗口历史 open:${REF}`, inject: { usedChars: 20, budget: 100 } },
  ]
  const x = await fixture(t, records)
  const report = await x.audit()
  assert.deepEqual(fails(report), [])
  assert.deepEqual(warns(report), ['A-missing', 'D-dangling'])
  assert.equal(report.budget[0].headroom, 80)
  await x.put(records.slice(0, 3))
  assert.deepEqual(warns(await x.audit()), ['A-missing', 'C-budget', 'D-dangling'])
  await x.put([records[0], records[1], { ...records[2], inject: { usedChars: 100, budget: 100 } }])
  assert.deepEqual(fails(await x.audit()), ['C-budget'])
})

test('CLI requires explicit path and closes on unreadable or malformed inputs', async t => {
  const x = await fixture(t, [win(NEW, 20), hook(NEW)])
  for (const args of [[], ['--json'], ['no-such.json'], [x.memory, '--typo']]) {
    const result = x.cli(...args)
    assert.equal(result.status, 2, result.stderr || result.stdout)
    assert.equal(result.stdout, '')
  }
  await writeFile(join(x.dir, 'memory-tombstones.json'), '[]')
  assert.equal(x.cli(x.memory, '--json').status, 2)
  await x.put([win(NEW, 20), win(NEW, 21)])
  assert.equal(x.cli(x.memory, '--json').status, 2)
})
