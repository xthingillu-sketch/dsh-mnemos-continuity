// test/map-races.test.js — P2 races 分工（DeepSeek）：Map 多进程键级竞态、删重建旧版、同号重发、首建竞态、锁与恢复（T04/T09）
// 只经公开接口：PointerStore(memoryFile,{busyMs}) / manage / resolve / pointerFileFor。
// 所有夹具都在 os.tmpdir() 的合成目录里；不读不写真实记忆库；不碰既有 P1 竞态文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const DEV_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_PATH = path.join(DEV_ROOT, 'test', 'map-worker.mjs')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const U = {
  A: '11111111-1111-4111-8111-111111111111',
  B: '22222222-2222-4222-8222-222222222222',
  C: '33333333-3333-4333-8333-333333333333',
  D: '44444444-4444-4444-8444-444444444444',
  E: '55555555-5555-4555-8555-555555555555',
  F: '66666666-6666-4666-8666-666666666666',
}
const MAINT = Object.freeze({ sessionId: 'map-race-maint', maintainer: true })
const MAINT2 = Object.freeze({ sessionId: 'map-race-maint-2', maintainer: true })
const READER = Object.freeze({ sessionId: 'map-race-reader', maintainer: false })
const MARKERS = {}

function makeRecords() {
  const out = []
  for (const [key, id] of Object.entries(U)) {
    const marker = `MAPRACE-SECRET-BODY-${key}-91c4d7`
    MARKERS[key] = marker
    out.push({ id, source: 'internal', summary: `map race fixture ${key}`, content: `${marker} body for ${key}`, tags: ['map-race-fixture'], createdAt: 1700000000000, updatedAt: 1700000000000 })
  }
  return out
}

function storeOf(fx, busyMs = 1500) { return new PointerStore(fx.memoryFile, { busyMs }) }

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mnemos-map-race-'))
  const memoryFile = path.join(dir, 'memory.json')
  const records = makeRecords()
  await fs.writeFile(memoryFile, JSON.stringify(records, null, 2) + '\n')
  const memoryBefore = await fs.readFile(memoryFile)
  const byId = new Map(records.map((r) => [r.id, r]))
  const fx = { dir, memoryFile, memoryBefore, records, byId, lookup: (id) => byId.get(id), pointerDb: pointerFileFor(memoryFile), workers: [] }
  t.after(async () => {
    // 断言失败提前退出时也要清掉仍存活/等 stdin 的子进程，避免测试运行器被管道挂住。
    for (const w of fx.workers) { try { if (w.child.exitCode === null) w.child.kill('SIGKILL') } catch {} }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
  })
  return fx
}

function assertFail(res, code) {
  assert.ok(res && typeof res === 'object', 'expected structured failure, got ' + JSON.stringify(res))
  assert.equal(res.ok, false, `expected failure${code ? ' ' + code : ''}, got ` + JSON.stringify(res))
  if (code) assert.equal(res.code, code, 'unexpected failure code: ' + JSON.stringify(res))
  return res
}

function rawUserVersion(fx) {
  const db = new DatabaseSync(fx.pointerDb, { readOnly: true })
  try { return db.prepare('PRAGMA user_version').get().user_version } finally { db.close() }
}

function assertNoStaging(fx) {
  const leftovers = fsSync.readdirSync(fx.dir).filter((f) => f.startsWith('.mnemos') || f.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '并发初始化/升级后不得残留 staging 临时文件: ' + leftovers.join(','))
}

async function assertNoBodies(fx) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    let buf
    try { buf = await fs.readFile(fx.pointerDb + suffix) } catch (e) { if (e.code === 'ENOENT') continue; throw e }
    for (const key of Object.keys(MARKERS)) {
      assert.equal(buf.includes(Buffer.from(MARKERS[key])), false, `指针库 ${path.basename(fx.pointerDb + suffix)} 不应含目标正文标记 ${key}`)
    }
  }
}

let jobSeq = 0
function startWorker(fx, job) {
  const jobFile = path.join(fx.dir, `.job-${process.pid}-${++jobSeq}.json`)
  fsSync.writeFileSync(jobFile, JSON.stringify(job))
  const child = spawn(process.execPath, [WORKER_PATH, jobFile], { cwd: DEV_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const events = []
  const waiters = []
  let stderr = ''
  let rest = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    rest += chunk
    let nl
    while ((nl = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, nl); rest = rest.slice(nl + 1)
      if (!line.startsWith('EVENT ')) continue
      let ev; try { ev = JSON.parse(line.slice(6)) } catch { continue }
      events.push(ev)
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(ev) }
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => { stderr += d })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  const waitEvent = (pred, timeoutMs = 20000, label = 'event') => {
    const found = events.find(pred)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.timer === timer)
        if (i >= 0) waiters.splice(i, 1)
        reject(new Error(`worker timeout waiting ${label}; stderr=${stderr}; events=${JSON.stringify(events)}`))
      }, timeoutMs)
      waiters.push({ pred, resolve, timer })
    })
  }
  const result = async (timeoutMs = 30000) => {
    const ev = await waitEvent((e) => e.event === 'result' || e.event === 'error', timeoutMs, 'result')
    if (ev.event === 'error') throw new Error('worker error: ' + (ev.error || JSON.stringify(ev)))
    return ev
  }
  const api = {
    child, events, exited, waitEvent, result,
    stderrText: () => stderr,
    send: (line) => child.stdin.write(line + '\n'),
    kill: () => { try { child.kill('SIGKILL') } catch {} },
  }
  fx.workers.push(api)
  return api
}

async function startGatedPair(fx, label, req1, req2, actor1 = MAINT, actor2 = MAINT2, busyMs = 8000) {
  const gateFile = path.join(fx.dir, `.gate-${label}`)
  const w1 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs, actor: actor1, gateFile, request: req1 })
  const w2 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs, actor: actor2, gateFile, request: req2 })
  await Promise.all([w1.waitEvent((e) => e.event === 'ready', 20000, `${label}-ready1`), w2.waitEvent((e) => e.event === 'ready', 20000, `${label}-ready2`)])
  await fs.writeFile(gateFile, 'go')
  const [e1, e2] = await Promise.all([w1.result(30000), w2.result(30000)])
  const [x1, x2] = await Promise.all([w1.exited, w2.exited])
  return { w1, w2, e1, e2, x1, x2 }
}

function assertPairExited(pair, label) {
  assert.equal(pair.x1.code, 0, `${label} w1 退出码 ${pair.x1.code}/${pair.x1.signal} stderr=${pair.w1.stderrText()}`)
  assert.equal(pair.x2.code, 0, `${label} w2 退出码 ${pair.x2.code}/${pair.x2.signal} stderr=${pair.w2.stderrText()}`)
  assert.ok(!pair.e1.result?.threw, `${label} w1 抛异常而非结构化返回: ` + pair.e1.result?.threw)
  assert.ok(!pair.e2.result?.threw, `${label} w2 抛异常而非结构化返回: ` + pair.e2.result?.threw)
}

// ───────────────────────── T04：首建竞态与 v1→v2 升级 ─────────────────────────
test('T04 Map 首建竞态：无库同名只建一次、异名都建成；v1 Ref 库双进程升级 v2、Ref 仍可读写重放且拒绝重名', { timeout: 180000 }, async (t) => {
  // A 无库、同名双进程并发 create type:map：仅一方成功。
  {
    const fx = await fixture(t)
    const name = 'ptr:global/races/create-same'
    assert.equal(fsSync.existsSync(fx.pointerDb), false, '前置：侧车不存在')
    const pair = await startGatedPair(fx, 'map-create-same',
      { action: 'create', id: name, type: 'map', opId: 'mc-same-a' },
      { action: 'create', id: name, type: 'map', opId: 'mc-same-b' })
    assertPairExited(pair, 'same-create')
    const r1 = pair.e1.result, r2 = pair.e2.result
    const winners = [[r1, 'mc-same-a', 'w1'], [r2, 'mc-same-b', 'w2']].filter(([r]) => r && r.ok === true)
    assert.equal(winners.length, 1, '同名并发 create map 只能有一个成功: ' + JSON.stringify({ r1, r2 }))
    const [win, winOpId] = winners[0]
    const lose = win === r1 ? r2 : r1
    assert.equal(win.rev, 1); assert.match(win.pointerId, UUID_RE, 'pointerId 应为内部不可复用 UUID: ' + win.pointerId)
    assert.equal(win.opId, winOpId, 'create 回执应回显 opId')
    assertFail(lose, 'CONFLICT'); assert.equal(lose.currentRev, 1, 'create 冲突败方应拿到胜者 currentRev=1')
    const fresh = storeOf(fx, 1500)
    const insp = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
    assert.equal(insp.ok, true, JSON.stringify(insp)); assert.equal(insp.type, 'map'); assert.equal(insp.rev, 1); assert.equal(insp.pointerId, win.pointerId)
    const listed = await fresh.manage({ action: 'list', id: name }, MAINT, fx.lookup)
    assert.equal(listed.ok, true, JSON.stringify(listed)); assert.equal(listed.kind, 'collection'); assert.equal(listed.mode, 'live'); assert.equal(listed.rev, 1); assert.deepEqual(listed.items, [], '新建 Map 应为空表'); assert.equal(listed.hasMore, false); assert.equal(listed.truncated, false)
    assert.equal(rawUserVersion(fx), 2, '首次成功建 Map 后 user_version 应为 2')
    assertNoStaging(fx)
    assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
  }
  // B 无库、异名双进程并发 create type:map：都成功且 pointerId 不同。
  {
    const fx = await fixture(t)
    const n1 = 'ptr:global/races/create-b1', n2 = 'ptr:global/races/create-b2'
    assert.equal(fsSync.existsSync(fx.pointerDb), false, '前置：侧车不存在')
    const pair = await startGatedPair(fx, 'map-create-diff',
      { action: 'create', id: n1, type: 'map', opId: 'mc-diff-1' },
      { action: 'create', id: n2, type: 'map', opId: 'mc-diff-2' })
    assertPairExited(pair, 'diff-create')
    const r1 = pair.e1.result, r2 = pair.e2.result
    assert.equal(r1?.ok, true, '异名 create map 双方都应成功: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r2?.ok, true, '异名 create map 双方都应成功: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r1.rev, 1); assert.equal(r2.rev, 1)
    assert.match(r1.pointerId, UUID_RE); assert.match(r2.pointerId, UUID_RE); assert.notEqual(r1.pointerId, r2.pointerId, '两个 Map 的 pointerId 必须不同')
    const fresh = storeOf(fx, 1500)
    for (const [n, p] of [[n1, r1.pointerId], [n2, r2.pointerId]]) {
      const insp = await fresh.manage({ action: 'inspect', id: n }, MAINT, fx.lookup)
      assert.equal(insp.ok, true, JSON.stringify(insp)); assert.equal(insp.type, 'map'); assert.equal(insp.rev, 1); assert.equal(insp.pointerId, p)
    }
    assert.equal(rawUserVersion(fx), 2)
    assertNoStaging(fx)
    assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
  }
  // C v1 Ref 库上双进程并发首建 Map：升级 v2 只发生一次，旧 Ref 的名称/历史/opId/写入全部保留。
  {
    const fx = await fixture(t)
    const legacy = 'ptr:global/races/legacy-ref'
    const s = storeOf(fx, 4000)
    const legacyCreate = { action: 'create', id: legacy, type: 'ref', target: U.A, opId: 'legacy-init' }
    const c = await s.manage(legacyCreate, MAINT, fx.lookup)
    assert.equal(c.ok, true, JSON.stringify(c)); assert.equal(c.rev, 1)
    assert.equal(rawUserVersion(fx), 1, '仅 Ref 的库应保持 v1（P2 仍不提前升级）')
    const m1 = 'ptr:global/races/upgrade-a', m2 = 'ptr:global/races/upgrade-b'
    const pair = await startGatedPair(fx, 'map-upgrade-race',
      { action: 'create', id: m1, type: 'map', opId: 'mg-up-1' },
      { action: 'create', id: m2, type: 'map', opId: 'mg-up-2' })
    assertPairExited(pair, 'upgrade-race')
    const r1 = pair.e1.result, r2 = pair.e2.result
    assert.equal(r1?.ok, true, 'v1 库上异名建 Map 应成功: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r2?.ok, true, 'v1 库上异名建 Map 应成功: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r1.rev, 1); assert.equal(r2.rev, 1); assert.notEqual(r1.pointerId, r2.pointerId)
    assert.equal(rawUserVersion(fx), 2, '首建 Map 后 v1→v2 升级应已提交')
    const fresh = storeOf(fx, 4000)
    const refLive = await fresh.resolve(legacy, READER, fx.lookup)
    assert.equal(refLive.ok, true, JSON.stringify(refLive)); assert.equal(refLive.rev, 1); assert.equal(refLive.targetId, U.A); assert.equal(refLive.pointerId, c.pointerId); assert.equal(refLive.mode, 'live')
    const set = await fresh.manage({ action: 'set', id: legacy, target: U.B, expectedRev: 1, opId: 'legacy-set' }, MAINT, fx.lookup)
    assert.equal(set.ok, true, JSON.stringify(set)); assert.equal(set.rev, 2); assert.equal(set.targetId, U.B); assert.equal(set.previousTarget, U.A)
    const replay = await fresh.manage(legacyCreate, MAINT, fx.lookup)
    assert.equal(replay.ok, true, JSON.stringify(replay)); assert.equal(replay.rev, 1); assert.equal(replay.pointerId, c.pointerId); assert.equal(replay.targetId, U.A)
    const refHist = await fresh.manage({ action: 'history', id: legacy, limit: 30 }, MAINT, fx.lookup)
    assert.equal(refHist.ok, true, JSON.stringify(refHist)); assert.deepEqual(refHist.items.map((i) => i.rev), [2, 1]); assert.deepEqual(refHist.items.map((i) => i.targetId), [U.B, U.A])
    // 禁止旧 Ref 与 Map 重名（双向）。
    const clash1 = await fresh.manage({ action: 'create', id: legacy, type: 'map', opId: 'clash-map-on-ref' }, MAINT, fx.lookup)
    assertFail(clash1, 'CONFLICT'); assert.equal(clash1.currentRev, 2)
    const clash2 = await fresh.manage({ action: 'create', id: m1, type: 'ref', target: U.C, opId: 'clash-ref-on-map' }, MAINT, fx.lookup)
    assertFail(clash2, 'CONFLICT'); assert.equal(clash2.currentRev, 1)
    for (const m of [m1, m2]) {
      const insp = await fresh.manage({ action: 'inspect', id: m }, MAINT, fx.lookup)
      assert.equal(insp.ok, true, JSON.stringify(insp)); assert.equal(insp.type, 'map'); assert.equal(insp.rev, 1)
    }
    assertNoStaging(fx)
    assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
  }
  // D 无库（或 v1 库）上同名双进程并发 create ref vs create map：仅一方成功，另一方 CONFLICT currentRev=1；败方不得留下半升级。
  {
    const fx = await fixture(t)
    const name = 'ptr:global/races/create-type-race'
    assert.equal(fsSync.existsSync(fx.pointerDb), false, '前置：侧车不存在')
    const pair = await startGatedPair(fx, 'map-vs-ref-create',
      { action: 'create', id: name, type: 'ref', target: U.A, opId: 'ct-ref' },
      { action: 'create', id: name, type: 'map', opId: 'ct-map' })
    assertPairExited(pair, 'type-create-race')
    const r1 = pair.e1.result, r2 = pair.e2.result
    const okRef = (r1 && r1.ok === true), okMap = (r2 && r2.ok === true)
    assert.equal([okRef, okMap].filter(Boolean).length, 1, '同名 ref/map 并发 create 只能一方成功: ' + JSON.stringify({ r1, r2 }))
    const lose = okRef ? r2 : r1
    assertFail(lose, 'CONFLICT'); assert.equal(lose.currentRev, 1, '类型首建竞态败方应拿到胜者 currentRev=1')
    const fresh = storeOf(fx, 1500)
    const insp = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
    assert.equal(insp.ok, true, JSON.stringify(insp)); assert.equal(insp.rev, 1)
    if (okRef) {
      assert.notEqual(insp.type, 'map', 'Ref inspect 应为 P1 形状（无 type:map）')
      assert.equal(insp.pointerId, r1.pointerId)
      assert.equal(rawUserVersion(fx), 1, 'Ref 胜出时败方 Map create 不得把库升级到 v2')
      const liveRef = await fresh.resolve(name, READER, fx.lookup)
      assert.equal(liveRef.ok, true, JSON.stringify(liveRef)); assert.equal(liveRef.rev, 1); assert.equal(liveRef.targetId, U.A); assert.equal(liveRef.mode, 'live')
    } else {
      assert.equal(insp.type, 'map'); assert.equal(insp.pointerId, r2.pointerId)
      assert.equal(rawUserVersion(fx), 2)
      const liveMap = await fresh.resolve(name, READER, fx.lookup, { limit: 10 })
      assert.equal(liveMap.ok, true, JSON.stringify(liveMap)); assert.equal(liveMap.kind, 'collection'); assert.equal(liveMap.mode, 'live'); assert.equal(liveMap.rev, 1); assert.deepEqual(liveMap.items, [])
    }
    assertNoStaging(fx)
    assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
  }
})

// ───────────────────────── T04：双真实进程同键争写 ─────────────────────────
test('T04 Map 双真实进程同键争写：首写 keyRev0 起每轮仅一方成功，败方 CONFLICT 带 currentKeyRev/currentRev，键史与对象史无丢写无跳号', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/races/same-key'
  const key = 'K1'
  const s = storeOf(fx, 4000)
  const created = await s.manage({ action: 'create', id: name, type: 'map', opId: 'sk-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created)); assert.equal(created.rev, 1)
  const pointerId = created.pointerId
  let objRev = 1, keyRev = 0, current = null
  const targetAt = new Map()
  const cycle = [U.A, U.B, U.C, U.D, U.E, U.F]
  for (let round = 1; round <= 4; round++) {
    const t1 = cycle[(round * 2 - 2) % cycle.length], t2 = cycle[(round * 2 - 1) % cycle.length]
    const req1 = { action: 'put', id: name, key, target: t1, expectedKeyRev: keyRev, opId: `sk-${round}-p1`, reason: '同键争写' }
    const req2 = { action: 'put', id: name, key, target: t2, expectedKeyRev: keyRev, opId: `sk-${round}-p2`, reason: '同键争写' }
    const pair = await startGatedPair(fx, `same-key-${round}`, req1, req2)
    assertPairExited(pair, 'same-key-r' + round)
    const r1 = pair.e1.result, r2 = pair.e2.result
    const winners = [[r1, t1, 'p1', req1.opId], [r2, t2, 'p2', req2.opId]].filter(([r]) => r && r.ok === true)
    assert.equal(winners.length, 1, `第${round}轮应恰好一方成功: ` + JSON.stringify({ r1, r2 }))
    const [win, winTarget, winLabel, winOpId] = winners[0]
    const lose = winLabel === 'p1' ? r2 : r1
    t.diagnostic(`同键 round ${round}: winner=${winLabel} rev=${win.rev} keyRev=${win.keyRev} loser=${lose.code}/currentRev=${lose.currentRev}/currentKeyRev=${lose.currentKeyRev}`)
    assert.equal(win.rev, objRev + 1, '胜者应得到下一个对象修订')
    assert.equal(win.keyRev, keyRev + 1, '胜者应得到下一个键版本')
    assert.equal(win.targetId, winTarget); assert.equal(win.key, key, 'put 回执应带 key')
    assert.equal(win.pointerId, pointerId)
    assert.equal(win.opId, winOpId)
    if (keyRev > 0) assert.equal(win.previousTarget, current, '更新键回执应带旧目标 previousTarget')
    assertFail(lose, 'CONFLICT')
    assert.equal(lose.currentKeyRev, win.keyRev, 'CONFLICT 必须带最新 currentKeyRev')
    assert.equal(lose.currentRev, win.rev, 'CONFLICT 必须带最新 currentRev')
    objRev += 1; keyRev += 1; current = winTarget; targetAt.set(objRev, { target: current, keyRev })
    const fresh = storeOf(fx, 1500)
    const liveKey = await fresh.resolve(`${name}#${key}`, READER, fx.lookup)
    assert.equal(liveKey.ok, true, JSON.stringify(liveKey)); assert.equal(liveKey.targetId, current); assert.equal(liveKey.keyRev, keyRev); assert.equal(liveKey.rev, objRev); assert.equal(liveKey.mode, 'live'); assert.equal(liveKey.key, key); assert.equal(liveKey.pointerId, pointerId)
    const insp = await fresh.manage({ action: 'inspect', id: name, key }, MAINT, fx.lookup)
    assert.equal(insp.ok, true, JSON.stringify(insp)); assert.equal(insp.targetId, current); assert.equal(insp.keyRev, keyRev); assert.equal(insp.rev, objRev); assert.equal(insp.pointerId, pointerId)
    const base = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
    assert.equal(base.ok, true, JSON.stringify(base)); assert.equal(base.type, 'map'); assert.equal(base.rev, objRev)
    const listed = await fresh.manage({ action: 'list', id: name }, MAINT, fx.lookup)
    assert.equal(listed.ok, true, JSON.stringify(listed)); assert.equal(listed.items.length, 1, '同键只有一个条目: ' + JSON.stringify(listed)); assert.equal(listed.hasMore, false)
    const item = listed.items[0]
    assert.equal(item.key, key); assert.equal(item.keyRev, keyRev); assert.equal(item.rev, objRev); assert.equal(item.targetId, current)
    const hist = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.ok, true, JSON.stringify(hist))
    assert.equal(hist.items.length, objRev, '历史条数应等于对象修订数（每版一事件）: ' + JSON.stringify(hist.items.map((i) => i.rev)))
    assert.deepEqual(hist.items.map((i) => i.rev), Array.from({ length: objRev }, (_, k) => objRev - k), 'history 应新→旧连续无重复')
    for (const it of hist.items) {
      if (it.rev === 1) { assert.equal(it.action, 'create'); continue }
      const exp = targetAt.get(it.rev)
      assert.equal(it.action, 'put'); assert.equal(it.key, key); assert.equal(it.keyRev, exp.keyRev); assert.equal(it.targetId, exp.target)
    }
  }
  const fresh = storeOf(fx, 1500)
  for (const [r, exp] of targetAt) {
    const pinned = await fresh.resolve(`${name}@${r}#${key}`, READER, fx.lookup)
    assert.equal(pinned.ok, true, JSON.stringify(pinned)); assert.equal(pinned.mode, 'pinned'); assert.equal(pinned.targetId, exp.target); assert.equal(pinned.keyRev, exp.keyRev); assert.equal(pinned.rev, r)
    const listPinned = await fresh.resolve(`${name}@${r}`, READER, fx.lookup, { limit: 10 })
    assert.equal(listPinned.ok, true, JSON.stringify(listPinned)); assert.equal(listPinned.kind, 'collection'); assert.equal(listPinned.mode, 'pinned'); assert.equal(listPinned.rev, r); assert.equal(listPinned.items.length, 1); assert.equal(listPinned.items[0].targetId, exp.target); assert.equal(listPinned.items[0].keyRev, exp.keyRev); assert.equal(listPinned.items[0].key, key)
  }
  await assertNoBodies(fx)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T04：双真实进程不同键并发保留 ─────────────────────────
test('T04 Map 双真实进程不同键并发：双方都成功且版本互不覆盖，固定旧快照不随新写漂移，跨进程无陈旧缓存', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/races/diff-keys'
  const s = storeOf(fx, 4000)
  const created = await s.manage({ action: 'create', id: name, type: 'map', opId: 'dk-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created)); assert.equal(created.rev, 1)
  // 阶段 A：两个进程同时首写不同键（expectedKeyRev=0）。
  const reqA1 = { action: 'put', id: name, key: 'K1', target: U.A, expectedKeyRev: 0, opId: 'dk-a-1' }
  const reqB1 = { action: 'put', id: name, key: 'K2', target: U.B, expectedKeyRev: 0, opId: 'dk-b-1' }
  const pa = await startGatedPair(fx, 'diff-keys-1', reqA1, reqB1)
  assertPairExited(pa, 'diff-keys-1')
  const a1 = pa.e1.result, b1 = pa.e2.result
  assert.equal(a1?.ok, true, '异键并发首写 K1 应成功: ' + JSON.stringify({ a1, b1 }))
  assert.equal(b1?.ok, true, '异键并发首写 K2 应成功: ' + JSON.stringify({ a1, b1 }))
  assert.deepEqual([a1.rev, b1.rev].sort((x, y) => x - y), [2, 3], '两次 put 各占一个对象修订，不得合并/丢写: ' + JSON.stringify({ a1, b1 }))
  assert.equal(a1.key, 'K1'); assert.equal(a1.keyRev, 1); assert.equal(a1.targetId, U.A)
  assert.equal(b1.key, 'K2'); assert.equal(b1.keyRev, 1); assert.equal(b1.targetId, U.B)
  assert.equal(a1.pointerId, created.pointerId); assert.equal(b1.pointerId, created.pointerId)
  assert.equal(a1.opId, 'dk-a-1'); assert.equal(b1.opId, 'dk-b-1')
  const a1Rev = a1.rev, b1Rev = b1.rev
  const fresh = storeOf(fx, 1500)
  let listed = await fresh.manage({ action: 'list', id: name, limit: 10 }, MAINT, fx.lookup)
  assert.equal(listed.ok, true, JSON.stringify(listed)); assert.equal(listed.kind, 'collection'); assert.equal(listed.mode, 'live'); assert.equal(listed.rev, 3); assert.equal(listed.hasMore, false); assert.equal(listed.truncated, false)
  assert.equal(listed.items.length, 2, '两个键都应保留: ' + JSON.stringify(listed.items))
  const byKey1 = new Map(listed.items.map((it) => [it.key, it]))
  for (const [k, target, rev] of [['K1', U.A, a1Rev], ['K2', U.B, b1Rev]]) {
    const it = byKey1.get(k); assert.ok(it, 'list 缺少键 ' + k + ': ' + JSON.stringify(listed.items))
    assert.equal(it.keyRev, 1); assert.equal(it.rev, rev, `键 ${k} 的 item.rev 应为该键最后变化的全局修订`); assert.equal(it.targetId, target)
  }
  // 固定快照 rev2：只含 rev2 时已存在的那个键，不随后写增加/改变。
  const keyAt2 = a1Rev === 2 ? 'K1' : 'K2'; const targetAt2 = keyAt2 === 'K1' ? U.A : U.B
  const pin2 = await fresh.resolve(`${name}@2`, READER, fx.lookup, { limit: 10 })
  assert.equal(pin2.ok, true, JSON.stringify(pin2)); assert.equal(pin2.kind, 'collection'); assert.equal(pin2.mode, 'pinned'); assert.equal(pin2.rev, 2); assert.equal(pin2.items.length, 1, 'rev2 快照应只有首写键: ' + JSON.stringify(pin2.items)); assert.equal(pin2.items[0].key, keyAt2); assert.equal(pin2.items[0].targetId, targetAt2); assert.equal(pin2.items[0].keyRev, 1); assert.equal(pin2.items[0].rev, 2)
  const liveResolved = await fresh.resolve(name, READER, fx.lookup, { limit: 10 })
  assert.equal(liveResolved.ok, true, JSON.stringify(liveResolved)); assert.equal(liveResolved.kind, 'collection'); assert.equal(liveResolved.mode, 'live'); assert.equal(liveResolved.rev, 3); assert.equal(liveResolved.items.length, 2)
  let hist = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 3, 'create+两次异键 put 应恰有 3 条事件'); assert.deepEqual(hist.items.map((i) => i.rev), [3, 2, 1])
  for (const it of hist.items) {
    if (it.rev === 1) { assert.equal(it.action, 'create'); continue }
    const exp = it.rev === a1Rev ? { key: 'K1', target: U.A } : { key: 'K2', target: U.B }
    assert.equal(it.action, 'put'); assert.equal(it.key, exp.key); assert.equal(it.keyRev, 1); assert.equal(it.targetId, exp.target)
  }
  // 阶段 B：两个进程同时更新不同键（各持 keyRev=1）。
  const reqA2 = { action: 'put', id: name, key: 'K1', target: U.C, expectedKeyRev: 1, opId: 'dk-a-2' }
  const reqB2 = { action: 'put', id: name, key: 'K2', target: U.D, expectedKeyRev: 1, opId: 'dk-b-2' }
  const pb = await startGatedPair(fx, 'diff-keys-2', reqA2, reqB2)
  assertPairExited(pb, 'diff-keys-2')
  const a2 = pb.e1.result, b2 = pb.e2.result
  assert.equal(a2?.ok, true, '异键并发更新 K1 应成功: ' + JSON.stringify({ a2, b2 }))
  assert.equal(b2?.ok, true, '异键并发更新 K2 应成功: ' + JSON.stringify({ a2, b2 }))
  assert.deepEqual([a2.rev, b2.rev].sort((x, y) => x - y), [4, 5], '两次更新各占一个对象修订: ' + JSON.stringify({ a2, b2 }))
  assert.equal(a2.key, 'K1'); assert.equal(a2.keyRev, 2); assert.equal(a2.targetId, U.C); assert.equal(a2.previousTarget, U.A)
  assert.equal(b2.key, 'K2'); assert.equal(b2.keyRev, 2); assert.equal(b2.targetId, U.D); assert.equal(b2.previousTarget, U.B)
  assert.equal(a2.pointerId, created.pointerId); assert.equal(b2.pointerId, created.pointerId)
  const fresh2 = storeOf(fx, 1500)
  listed = await fresh2.manage({ action: 'list', id: name, limit: 10 }, MAINT, fx.lookup)
  assert.equal(listed.ok, true, JSON.stringify(listed)); assert.equal(listed.rev, 5); assert.equal(listed.mode, 'live'); assert.equal(listed.items.length, 2)
  const byKey2 = new Map(listed.items.map((it) => [it.key, it]))
  assert.equal(byKey2.get('K1').keyRev, 2); assert.equal(byKey2.get('K1').targetId, U.C); assert.equal(byKey2.get('K1').rev, a2.rev)
  assert.equal(byKey2.get('K2').keyRev, 2); assert.equal(byKey2.get('K2').targetId, U.D); assert.equal(byKey2.get('K2').rev, b2.rev)
  hist = await fresh2.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 5); assert.deepEqual(hist.items.map((i) => i.rev), [5, 4, 3, 2, 1])
  // 固定旧快照 rev3（阶段 A 末）与 rev2 在阶段 B 之后仍不漂移。
  const pin3 = await fresh2.resolve(`${name}@3`, READER, fx.lookup, { limit: 10 })
  assert.equal(pin3.ok, true, JSON.stringify(pin3)); assert.equal(pin3.kind, 'collection'); assert.equal(pin3.mode, 'pinned'); assert.equal(pin3.rev, 3); assert.equal(pin3.items.length, 2)
  const pin3ByKey = new Map(pin3.items.map((it) => [it.key, it]))
  assert.equal(pin3ByKey.get('K1').targetId, U.A); assert.equal(pin3ByKey.get('K1').keyRev, 1); assert.equal(pin3ByKey.get('K1').rev, a1Rev)
  assert.equal(pin3ByKey.get('K2').targetId, U.B); assert.equal(pin3ByKey.get('K2').keyRev, 1); assert.equal(pin3ByKey.get('K2').rev, b1Rev)
  const pin2b = await fresh2.resolve(`${name}@2`, READER, fx.lookup, { limit: 10 })
  assert.equal(pin2b.ok, true, JSON.stringify(pin2b)); assert.equal(pin2b.items.length, 1); assert.equal(pin2b.items[0].key, keyAt2); assert.equal(pin2b.items[0].targetId, targetAt2)
  // 阶段 C：常驻读者先读 rev5/keyRev2；另一进程提交 rev6 后同实例复读必须见新值。
  const reader = startWorker(fx, { mode: 'stale-reader', memoryFile: fx.memoryFile, busyMs: 2000, actor: READER, mapId: name, key: 'K1' })
  const r1 = await reader.waitEvent((e) => e.event === 'read1', 20000, 'read1')
  assert.equal(r1.result.ok, true, JSON.stringify(r1.result)); assert.equal(r1.result.rev, 5); assert.equal(r1.result.keyRev, 2); assert.equal(r1.result.targetId, U.C)
  const writer = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 4000, actor: MAINT, request: { action: 'put', id: name, key: 'K1', target: U.E, expectedKeyRev: 2, opId: 'dk-a-3' } })
  const we = await writer.result(30000); const wx = await writer.exited
  assert.equal(wx.code, 0, writer.stderrText()); assert.equal(we.result.ok, true, JSON.stringify(we.result)); assert.equal(we.result.rev, 6); assert.equal(we.result.keyRev, 3); assert.equal(we.result.targetId, U.E)
  reader.send('go')
  const r2 = await reader.waitEvent((e) => e.event === 'read2', 20000, 'read2')
  assert.equal(r2.result.ok, true, JSON.stringify(r2.result)); assert.equal(r2.result.rev, 6, '常驻进程不得返回陈旧缓存'); assert.equal(r2.result.keyRev, 3); assert.equal(r2.result.targetId, U.E); assert.equal(r2.result.mode, 'live')
  await reader.exited
  const final = storeOf(fx, 1500)
  const liveK1 = await final.resolve(`${name}#K1`, READER, fx.lookup)
  assert.equal(liveK1.ok, true, JSON.stringify(liveK1)); assert.equal(liveK1.rev, 6); assert.equal(liveK1.keyRev, 3); assert.equal(liveK1.targetId, U.E)
  const finalList = await final.manage({ action: 'list', id: name }, MAINT, fx.lookup)
  assert.equal(finalList.ok, true, JSON.stringify(finalList)); assert.equal(finalList.rev, 6); assert.equal(finalList.items.length, 2)
  const flByKey = new Map(finalList.items.map((it) => [it.key, it]))
  assert.equal(flByKey.get('K1').targetId, U.E); assert.equal(flByKey.get('K1').keyRev, 3); assert.equal(flByKey.get('K1').rev, 6); assert.equal(flByKey.get('K2').targetId, U.D); assert.equal(flByKey.get('K2').keyRev, 2); assert.equal(flByKey.get('K2').rev, b2.rev)
  hist = await final.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 6); assert.deepEqual(hist.items.map((i) => i.rev), [6, 5, 4, 3, 2, 1])
  await assertNoBodies(fx)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T04：删除与重建，旧版不可复活 ─────────────────────────
test('T04 Map 删除与重建：同版并发 remove 只删一次；删后旧版 put/remove 均 CONFLICT 不复活；重建竞态下旧版被拒且固定历史不漂移', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/races/del-recreate'
  const key = 'k'
  const s = storeOf(fx, 4000)
  assert.equal((await s.manage({ action: 'create', id: name, type: 'map', opId: 'dr-init' }, MAINT, fx.lookup)).ok, true)
  const p1 = await s.manage({ action: 'put', id: name, key, target: U.A, expectedKeyRev: 0, opId: 'dr-put-1' }, MAINT, fx.lookup)
  assert.equal(p1.ok, true, JSON.stringify(p1)); assert.equal(p1.rev, 2); assert.equal(p1.keyRev, 1); assert.equal(p1.targetId, U.A)
  const p2 = await s.manage({ action: 'put', id: name, key, target: U.B, expectedKeyRev: 1, opId: 'dr-put-2' }, MAINT, fx.lookup)
  assert.equal(p2.ok, true, JSON.stringify(p2)); assert.equal(p2.rev, 3); assert.equal(p2.keyRev, 2); assert.equal(p2.targetId, U.B); assert.equal(p2.previousTarget, U.A)
  // 同版并发 remove：仅一方成功，败方 CONFLICT currentRev=4/currentKeyRev=3。
  const rd = await startGatedPair(fx, 'delete-race',
    { action: 'remove', id: name, key, expectedKeyRev: 2, opId: 'dr-rm-p1' },
    { action: 'remove', id: name, key, expectedKeyRev: 2, opId: 'dr-rm-p2' })
  assertPairExited(rd, 'delete-race')
  const d1 = rd.e1.result, d2 = rd.e2.result
  const delWinners = [[d1, 'dr-rm-p1', 'p1'], [d2, 'dr-rm-p2', 'p2']].filter(([r]) => r && r.ok === true)
  assert.equal(delWinners.length, 1, '同版并发 remove 只能有一方成功: ' + JSON.stringify({ d1, d2 }))
  const [delWin, delOpId] = delWinners[0]
  const delLose = delWin === d1 ? d2 : d1
  assert.equal(delWin.rev, 4, '删除应占下一个对象修订'); assert.equal(delWin.keyRev, 3, '删除应保留并推进键版本'); assert.equal(delWin.key, key)
  if (delWin.opId !== undefined) assert.equal(delWin.opId, delOpId)
  assertFail(delLose, 'CONFLICT'); assert.equal(delLose.currentRev, 4, 'remove 冲突败方应得 currentRev=4'); assert.equal(delLose.currentKeyRev, 3, 'remove 冲突败方应得 currentKeyRev=3')
  // 删后：inspect 已删键 → KEY_MISSING + currentKeyRev=3；从未出现键 → currentKeyRev=0。
  const fresh = storeOf(fx, 1500)
  const missing = await fresh.manage({ action: 'inspect', id: name, key }, MAINT, fx.lookup)
  assertFail(missing, 'KEY_MISSING'); assert.equal(missing.currentKeyRev, 3, '已删键 KEY_MISSING 应带删后版 currentKeyRev=3'); assert.equal(missing.currentRev, 4)
  const never = await fresh.manage({ action: 'inspect', id: name, key: 'never-seen' }, MAINT, fx.lookup)
  assertFail(never, 'KEY_MISSING'); assert.equal(never.currentKeyRev, 0, '从未出现键 KEY_MISSING 应带 currentKeyRev=0'); assert.equal(never.currentRev, 4)
  const base4 = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
  assert.equal(base4.ok, true, JSON.stringify(base4)); assert.equal(base4.type, 'map'); assert.equal(base4.rev, 4)
  // 已删键不在 list 出现，也不得泄露旧目标 UUID/标题/正文。
  const listedAfterDel = await fresh.manage({ action: 'list', id: name }, MAINT, fx.lookup)
  assert.equal(listedAfterDel.ok, true, JSON.stringify(listedAfterDel)); assert.equal(listedAfterDel.rev, 4)
  assert.equal(listedAfterDel.items.some((it) => it.key === key), false, '已删键不应出现在 list: ' + JSON.stringify(listedAfterDel.items))
  const liveDel = await fresh.resolve(`${name}#${key}`, READER, fx.lookup)
  assertFail(liveDel, 'KEY_MISSING'); assert.equal(liveDel.currentKeyRev, 3); assert.equal(liveDel.currentRev, 4)
  // 删后持旧版（expectedKeyRev=2）写/删都必须 CONFLICT，不得复活或消耗修订。
  const stalePut = await fresh.manage({ action: 'put', id: name, key, target: U.C, expectedKeyRev: 2, opId: 'dr-stale-put' }, MAINT, fx.lookup)
  assertFail(stalePut, 'CONFLICT'); assert.equal(stalePut.currentKeyRev, 3); assert.equal(stalePut.currentRev, 4)
  const staleRm = await fresh.manage({ action: 'remove', id: name, key, expectedKeyRev: 2, opId: 'dr-stale-rm' }, MAINT, fx.lookup)
  assertFail(staleRm, 'CONFLICT'); assert.equal(staleRm.currentKeyRev, 3); assert.equal(staleRm.currentRev, 4)
  const stillMissing = await fresh.manage({ action: 'inspect', id: name, key }, MAINT, fx.lookup)
  assertFail(stillMissing, 'KEY_MISSING'); assert.equal(stillMissing.currentKeyRev, 3, '旧版 put/remove 被拒后键必须仍为已删且版本不变')
  const stillBase = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
  assert.equal(stillBase.rev, 4, '被拒写入不得消耗对象修订')
  // 重建竞态：新进程用删后版 expectedKeyRev=3 重建 → D；另一进程仍持删前版 expectedKeyRev=2 想写 → E，必须被拒。
  const rr = await startGatedPair(fx, 'recreate-race',
    { action: 'put', id: name, key, target: U.D, expectedKeyRev: 3, opId: 'dr-recreate' },
    { action: 'put', id: name, key, target: U.E, expectedKeyRev: 2, opId: 'dr-late-old' },
    MAINT, MAINT2)
  assertPairExited(rr, 'recreate-race')
  const r1 = rr.e1.result, r2 = rr.e2.result
  assert.equal(r1?.ok, true, '删后版 expectedKeyRev=3 的重建应成功（无论先后，旧版写都会被拒）: ' + JSON.stringify({ r1, r2 }))
  assert.equal(r1.rev, 5); assert.equal(r1.keyRev, 4); assert.equal(r1.key, key); assert.equal(r1.targetId, U.D)
  assertFail(r2, 'CONFLICT')
  assert.ok((r2.currentRev === 4 && r2.currentKeyRev === 3) || (r2.currentRev === 5 && r2.currentKeyRev === 4), '旧版重建竞态败方应拿到一致的 currentRev/currentKeyRev: ' + JSON.stringify(r2))
  const fresh2 = storeOf(fx, 1500)
  const recreated = await fresh2.manage({ action: 'inspect', id: name, key }, MAINT, fx.lookup)
  assert.equal(recreated.ok, true, JSON.stringify(recreated)); assert.equal(recreated.targetId, U.D, '最终重建值应为 D，不得被旧版 E 复活覆盖'); assert.equal(recreated.keyRev, 4); assert.equal(recreated.rev, 5)
  // 重建后：旧版（2=更早，3=删除版）写/删仍 CONFLICT；键状态不变。
  const oldPut3 = await fresh2.manage({ action: 'put', id: name, key, target: U.F, expectedKeyRev: 3, opId: 'dr-stale-del-version' }, MAINT, fx.lookup)
  assertFail(oldPut3, 'CONFLICT'); assert.equal(oldPut3.currentKeyRev, 4); assert.equal(oldPut3.currentRev, 5)
  const oldRm2 = await fresh2.manage({ action: 'remove', id: name, key, expectedKeyRev: 2, opId: 'dr-stale-rm2' }, MAINT, fx.lookup)
  assertFail(oldRm2, 'CONFLICT'); assert.equal(oldRm2.currentKeyRev, 4); assert.equal(oldRm2.currentRev, 5)
  const after = await fresh2.manage({ action: 'inspect', id: name, key }, MAINT, fx.lookup)
  assert.equal(after.ok, true, JSON.stringify(after)); assert.equal(after.targetId, U.D); assert.equal(after.keyRev, 4); assert.equal(after.rev, 5)
  // 固定历史：旧快照仍返回原目标/原键版本，绝不重解现行指针冒充原证据。
  for (const [r, expTarget, expKeyRev] of [[2, U.A, 1], [3, U.B, 2], [5, U.D, 4]]) {
    const pinned = await fresh2.resolve(`${name}@${r}#${key}`, READER, fx.lookup)
    assert.equal(pinned.ok, true, JSON.stringify(pinned)); assert.equal(pinned.mode, 'pinned'); assert.equal(pinned.targetId, expTarget); assert.equal(pinned.keyRev, expKeyRev); assert.equal(pinned.rev, r)
  }
  const liveFinal = await fresh2.resolve(`${name}#${key}`, READER, fx.lookup)
  assert.equal(liveFinal.ok, true, JSON.stringify(liveFinal)); assert.equal(liveFinal.mode, 'live'); assert.equal(liveFinal.targetId, U.D); assert.equal(liveFinal.keyRev, 4); assert.equal(liveFinal.rev, 5)
  const pin3 = await fresh2.resolve(`${name}@3`, READER, fx.lookup, { limit: 10 })
  assert.equal(pin3.ok, true, JSON.stringify(pin3)); assert.equal(pin3.kind, 'collection'); assert.equal(pin3.mode, 'pinned'); assert.equal(pin3.rev, 3); assert.equal(pin3.items.length, 1); assert.equal(pin3.items[0].key, key); assert.equal(pin3.items[0].keyRev, 2); assert.equal(pin3.items[0].rev, 3); assert.equal(pin3.items[0].targetId, U.B)
  const hist = await fresh2.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 5, 'create+put+put+remove+put 应恰有 5 条事件: ' + JSON.stringify(hist.items))
  assert.deepEqual(hist.items.map((i) => i.rev), [5, 4, 3, 2, 1])
  const histByRev = new Map(hist.items.map((it) => [it.rev, it]))
  assert.equal(histByRev.get(5).action, 'put'); assert.equal(histByRev.get(5).key, key); assert.equal(histByRev.get(5).keyRev, 4); assert.equal(histByRev.get(5).targetId, U.D)
  assert.equal(histByRev.get(4).action, 'remove'); assert.equal(histByRev.get(4).key, key); assert.equal(histByRev.get(4).keyRev, 3); assert.equal(histByRev.get(4).targetId, undefined, 'remove 历史项不应带 targetId')
  assert.equal(histByRev.get(3).action, 'put'); assert.equal(histByRev.get(3).key, key); assert.equal(histByRev.get(3).keyRev, 2); assert.equal(histByRev.get(3).targetId, U.B)
  assert.equal(histByRev.get(2).action, 'put'); assert.equal(histByRev.get(2).key, key); assert.equal(histByRev.get(2).keyRev, 1); assert.equal(histByRev.get(2).targetId, U.A)
  assert.equal(histByRev.get(1).action, 'create')
  await assertNoBodies(fx)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T04：同号重发（幂等 / OP_REUSED / 丢回执） ─────────────────────────
test('T04 Map 同号重发：同请求原回执不追加历史，变参 OP_REUSED；双进程并发同号只提交一次、同号异参败者 OP_REUSED；丢回执跨进程可查回', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/races/idem'
  const key = 'K'
  const s = storeOf(fx, 4000)
  // create 重放
  const createReq = { action: 'create', id: name, type: 'map', opId: 'idem-create' }
  const c1 = await s.manage(createReq, MAINT, fx.lookup)
  assert.equal(c1.ok, true, JSON.stringify(c1)); assert.equal(c1.rev, 1); assert.equal(c1.opId, 'idem-create')
  const c1b = await s.manage(createReq, MAINT, fx.lookup)
  assert.equal(c1b.ok, true, JSON.stringify(c1b)); assert.equal(c1b.rev, 1); assert.equal(c1b.pointerId, c1.pointerId); assert.equal(c1b.opId, 'idem-create')
  let hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 1, 'create 重放不得追加历史')
  const createOther = await s.manage({ ...createReq, id: 'ptr:global/races/idem-other' }, MAINT, fx.lookup)
  assertFail(createOther, 'OP_REUSED')
  const otherInspect = await s.manage({ action: 'inspect', id: 'ptr:global/races/idem-other' }, MAINT, fx.lookup)
  assertFail(otherInspect, 'UNAVAILABLE')
  // put 重放
  const putReq = { action: 'put', id: name, key, target: U.A, expectedKeyRev: 0, opId: 'idem-put', reason: 'first' }
  const p1 = await s.manage(putReq, MAINT, fx.lookup)
  assert.equal(p1.ok, true, JSON.stringify(p1)); assert.equal(p1.rev, 2); assert.equal(p1.keyRev, 1); assert.equal(p1.key, key); assert.equal(p1.targetId, U.A)
  const p1b = await s.manage(putReq, MAINT, fx.lookup)
  assert.equal(p1b.ok, true, JSON.stringify(p1b)); assert.equal(p1b.rev, 2); assert.equal(p1b.keyRev, 1); assert.equal(p1b.key, key); assert.equal(p1b.targetId, U.A)
  hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 2, 'put 重放不得追加历史'); assert.deepEqual(hist.items.map((i) => i.rev), [2, 1])
  // 变参：目标/版本/键/动作/宿主名/reason 任一不同都必须 OP_REUSED 且不产生新版本。
  const variants = [
    ['换目标', { ...putReq, target: U.B }],
    ['换 expectedKeyRev', { ...putReq, expectedKeyRev: 1 }],
    ['换 key', { ...putReq, key: 'K2' }],
    ['换动作 remove', { action: 'remove', id: name, key, expectedKeyRev: 0, opId: 'idem-put', reason: 'first' }],
    ['换 reason', { ...putReq, reason: 'changed' }],
    ['换 map 名', { ...putReq, id: 'ptr:global/races/idem-other-map' }],
  ]
  for (const [label, bad] of variants) {
    const r = await s.manage(bad, MAINT, fx.lookup)
    assertFail(r, 'OP_REUSED')
    const live = await s.resolve(`${name}#${key}`, READER, fx.lookup)
    assert.equal(live.ok, true, `${label}: 指针键不应被破坏 ${JSON.stringify(live)}`); assert.equal(live.rev, 2, `${label}: 对象版本不得改变`); assert.equal(live.keyRev, 1, `${label}: 键版本不得改变`); assert.equal(live.targetId, U.A, `${label}: 目标不得改变`); assert.equal(live.mode, 'live')
    hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.items.length, 2, `${label}: 历史不得追加`)
  }
  // 缺前置 → PRECONDITION_REQUIRED；map 不存在时 put → UNAVAILABLE。
  const noRev = await s.manage({ action: 'put', id: name, key, target: U.B, opId: 'idem-norev' }, MAINT, fx.lookup)
  assertFail(noRev, 'PRECONDITION_REQUIRED')
  const noRevRm = await s.manage({ action: 'remove', id: name, key, opId: 'idem-norev-rm' }, MAINT, fx.lookup)
  assertFail(noRevRm, 'PRECONDITION_REQUIRED')
  const noMap = await s.manage({ action: 'put', id: 'ptr:global/races/no-map', key, target: U.B, expectedKeyRev: 0, opId: 'idem-nomap' }, MAINT, fx.lookup)
  assertFail(noMap, 'UNAVAILABLE')
  const live0 = await s.resolve(`${name}#${key}`, READER, fx.lookup)
  assert.equal(live0.ok, true, JSON.stringify(live0)); assert.equal(live0.rev, 2); assert.equal(live0.keyRev, 1); assert.equal(live0.targetId, U.A)
  const base0 = await s.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
  assert.equal(base0.ok, true, JSON.stringify(base0)); assert.equal(base0.rev, 2)
  // 双进程同时投递同一 opId 同一载荷：双方拿到同一回执，只提交一次。
  const reqSame = { action: 'put', id: name, key, target: U.B, expectedKeyRev: 1, opId: 'idem-dup-same', reason: 'same-op' }
  const ps = await startGatedPair(fx, 'idem-same', reqSame, reqSame, MAINT, MAINT)
  assertPairExited(ps, 'idem-same')
  for (const [label, ev] of [['w1', ps.e1], ['w2', ps.e2]]) {
    assert.equal(ev.result.ok, true, `${label} 应成功或幂等返回原回执: ` + JSON.stringify(ev.result))
    assert.equal(ev.result.rev, 3, `${label} 应返回同一修订`); assert.equal(ev.result.keyRev, 2); assert.equal(ev.result.key, key); assert.equal(ev.result.targetId, U.B)
    if (ev.result.previousTarget !== undefined) assert.equal(ev.result.previousTarget, U.A)
    if (ev.result.opId !== undefined) assert.equal(ev.result.opId, 'idem-dup-same')
  }
  const fresh = storeOf(fx, 1500)
  let h = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(h.ok, true, JSON.stringify(h)); assert.equal(h.items.length, 3, '同 opId 并发只允许一个修订'); assert.deepEqual(h.items.map((i) => i.rev), [3, 2, 1])
  let live = await fresh.resolve(`${name}#${key}`, READER, fx.lookup)
  assert.equal(live.ok, true, JSON.stringify(live)); assert.equal(live.rev, 3); assert.equal(live.keyRev, 2); assert.equal(live.targetId, U.B)
  // 双进程同时投递同一 opId、不同载荷：一方成功，败方 OP_REUSED（不是 CONFLICT），只提交一次。
  const reqC = { action: 'put', id: name, key, target: U.C, expectedKeyRev: 2, opId: 'idem-dup-diff' }
  const reqD = { action: 'put', id: name, key, target: U.D, expectedKeyRev: 2, opId: 'idem-dup-diff' }
  const pd = await startGatedPair(fx, 'idem-diff', reqC, reqD, MAINT, MAINT)
  assertPairExited(pd, 'idem-diff')
  const c = pd.e1.result, d = pd.e2.result
  const oks = [[c, U.C, 'w1'], [d, U.D, 'w2']].filter(([r]) => r && r.ok === true)
  assert.equal(oks.length, 1, '同 opId 异载荷并发：恰一方成功: ' + JSON.stringify({ c, d }))
  const [win, winTarget, winLabel] = oks[0]
  const lose = winLabel === 'w1' ? d : c
  assertFail(lose, 'OP_REUSED')
  assert.equal(win.rev, 4); assert.equal(win.keyRev, 3); assert.equal(win.targetId, winTarget); assert.equal(win.key, key)
  if (win.opId !== undefined) assert.equal(win.opId, 'idem-dup-diff')
  live = await fresh.resolve(`${name}#${key}`, READER, fx.lookup)
  assert.equal(live.ok, true, JSON.stringify(live)); assert.equal(live.rev, 4, '同号异参只允许提交一次'); assert.equal(live.keyRev, 3); assert.equal(live.targetId, winTarget)
  h = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(h.ok, true, JSON.stringify(h)); assert.equal(h.items.length, 4, '同号异参不得产生两条修订'); assert.deepEqual(h.items.map((i) => i.rev), [4, 3, 2, 1]); assert.equal(h.items[0].targetId, winTarget)
  // 另一真实进程提交成功但不回传回执；随后原 opId 重放应查回同一回执，不重复提交。
  const reqLost = { action: 'put', id: name, key, target: U.E, expectedKeyRev: 3, opId: 'idem-lost', reason: 'silent' }
  const wl = startWorker(fx, { mode: 'write-silent', memoryFile: fx.memoryFile, busyMs: 4000, actor: MAINT, request: reqLost })
  const xl = await wl.exited
  assert.equal(xl.code, 0, `丢回执写入进程应已成功提交: code=${xl.code} stderr=${wl.stderrText()}`)
  const cold = storeOf(fx, 3000)
  const recovered = await cold.manage(reqLost, MAINT, fx.lookup)
  assert.equal(recovered.ok, true, JSON.stringify(recovered)); assert.equal(recovered.rev, 5); assert.equal(recovered.keyRev, 4); assert.equal(recovered.key, key); assert.equal(recovered.targetId, U.E)
  if (recovered.previousTarget !== undefined) assert.equal(recovered.previousTarget, winTarget)
  const recoveredAgain = await cold.manage(reqLost, MAINT, fx.lookup)
  assert.equal(recoveredAgain.ok, true, JSON.stringify(recoveredAgain)); assert.equal(recoveredAgain.rev, 5); assert.equal(recoveredAgain.keyRev, 4); assert.equal(recoveredAgain.targetId, U.E)
  h = await cold.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(h.ok, true, JSON.stringify(h)); assert.equal(h.items.length, 5, '丢回执后重放只允许已提交的那一版'); assert.deepEqual(h.items.map((i) => i.rev), [5, 4, 3, 2, 1])
  const baseFinal = await cold.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
  assert.equal(baseFinal.ok, true, JSON.stringify(baseFinal)); assert.equal(baseFinal.rev, 5)
  // 已提交旧 put 的 opId 在后来删除之后重发：仍只返回原回执（不复活、不推进版本）；remove 重放同样幂等。
  const rmReq = { action: 'remove', id: name, key, expectedKeyRev: 4, opId: 'idem-remove-1', reason: 'cleanup' }
  const rm1 = await cold.manage(rmReq, MAINT, fx.lookup)
  assert.equal(rm1.ok, true, JSON.stringify(rm1)); assert.equal(rm1.rev, 6); assert.equal(rm1.keyRev, 5); assert.equal(rm1.key, key); assert.equal(rm1.previousTarget, U.E); assert.equal(rm1.pointerId, c1.pointerId); assert.equal(rm1.opId, 'idem-remove-1'); assert.equal(rm1.targetId, undefined)
  const rm1b = await cold.manage(rmReq, MAINT, fx.lookup)
  assert.equal(rm1b.ok, true, JSON.stringify(rm1b)); assert.equal(rm1b.rev, 6); assert.equal(rm1b.keyRev, 5); assert.equal(rm1b.key, key); assert.equal(rm1b.pointerId, c1.pointerId); assert.equal(rm1b.opId, 'idem-remove-1')
  const afterDel = await cold.resolve(`${name}#${key}`, READER, fx.lookup)
  assertFail(afterDel, 'KEY_MISSING'); assert.equal(afterDel.currentKeyRev, 5); assert.equal(afterDel.currentRev, 6)
  const oldAgain = await cold.manage(reqLost, MAINT, fx.lookup)
  assert.equal(oldAgain.ok, true, '旧 put opId 重发仍应返回原回执: ' + JSON.stringify(oldAgain)); assert.equal(oldAgain.rev, 5, '旧回执修订是原提交修订'); assert.equal(oldAgain.keyRev, 4); assert.equal(oldAgain.key, key); assert.equal(oldAgain.targetId, U.E); assert.equal(oldAgain.previousTarget, winTarget); assert.equal(oldAgain.pointerId, c1.pointerId)
  const stillDel = await cold.resolve(`${name}#${key}`, READER, fx.lookup)
  assertFail(stillDel, 'KEY_MISSING'); assert.equal(stillDel.currentKeyRev, 5, '旧 put opId 重发不得复活已删键'); assert.equal(stillDel.currentRev, 6)
  const hFinal = await cold.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hFinal.ok, true, JSON.stringify(hFinal)); assert.deepEqual(hFinal.items.map((i) => i.rev), [6, 5, 4, 3, 2, 1]); assert.equal(hFinal.items[0].action, 'remove'); assert.equal(hFinal.items[0].key, key); assert.equal(hFinal.items[0].keyRev, 5); assert.equal(hFinal.items[0].targetId, undefined)
  await assertNoBodies(fx)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T09：Map 持锁 BUSY 与释放/被杀后恢复 ─────────────────────────
test('T09 Map 外力持锁：busyMs 预算内严格 BUSY 不落状态；释放/持锁进程被杀后同 opId 重试只提交一次；活读见旧版', { timeout: 180000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/races/busy'
  const key = 'busy-key'
  const s = storeOf(fx, 4000)
  assert.equal((await s.manage({ action: 'create', id: name, type: 'map', opId: 'busy-init' }, MAINT, fx.lookup)).ok, true)
  const p0 = await s.manage({ action: 'put', id: name, key, target: U.A, expectedKeyRev: 0, opId: 'busy-put-0' }, MAINT, fx.lookup)
  assert.equal(p0.ok, true, JSON.stringify(p0)); assert.equal(p0.rev, 2); assert.equal(p0.keyRev, 1)
  // 外部进程持写锁（BEGIN IMMEDIATE，ROLLBACK 释放）。
  const holder = startWorker(fx, { mode: 'hold-lock', memoryFile: fx.memoryFile, pointerDb: fx.pointerDb })
  await holder.waitEvent((e) => e.event === 'locked', 20000, 'locked')
  const busyMs = 350
  const sb = storeOf(fx, busyMs)
  const req = { action: 'put', id: name, key, target: U.B, expectedKeyRev: 1, opId: 'busy-put-1' }
  const t0 = performance.now()
  const busyRes = await sb.manage(req, MAINT, fx.lookup)
  const elapsed = performance.now() - t0
  assertFail(busyRes, 'BUSY')
  t.diagnostic(`held BEGIN IMMEDIATE: busyMs=${busyMs} elapsed=${elapsed.toFixed(1)}ms code=${busyRes.code}`)
  assert.ok(elapsed >= busyMs - 60, `BUSY 应在 busyMs=${busyMs} 预算附近返回，实测 ${elapsed.toFixed(1)}ms`)
  assert.ok(elapsed < busyMs + 900, `BUSY 应受 busyMs 预算约束（不是默认 1500ms），实测 ${elapsed.toFixed(1)}ms`)
  // 持锁期间读仍见旧版；BUSY 失败未落任何状态。
  const whileLocked = await sb.resolve(`${name}#${key}`, READER, fx.lookup)
  assert.equal(whileLocked.ok, true, JSON.stringify(whileLocked)); assert.equal(whileLocked.rev, 2); assert.equal(whileLocked.keyRev, 1); assert.equal(whileLocked.targetId, U.A); assert.equal(whileLocked.mode, 'live')
  const inspLocked = await sb.manage({ action: 'inspect', id: name, key }, MAINT, fx.lookup)
  assert.equal(inspLocked.ok, true, JSON.stringify(inspLocked)); assert.equal(inspLocked.keyRev, 1); assert.equal(inspLocked.targetId, U.A); assert.equal(inspLocked.rev, 2)
  holder.send('release')
  await holder.waitEvent((e) => e.event === 'released', 10000, 'released')
  await holder.exited
  // 同 opId 同载荷重试 → 提交一次；再重放同回执。
  const retried = await sb.manage(req, MAINT, fx.lookup)
  assert.equal(retried.ok, true, JSON.stringify(retried)); assert.equal(retried.rev, 3); assert.equal(retried.keyRev, 2); assert.equal(retried.key, key); assert.equal(retried.targetId, U.B)
  if (retried.previousTarget !== undefined) assert.equal(retried.previousTarget, U.A)
  const retriedAgain = await sb.manage(req, MAINT, fx.lookup)
  assert.equal(retriedAgain.ok, true, JSON.stringify(retriedAgain)); assert.equal(retriedAgain.rev, 3); assert.equal(retriedAgain.keyRev, 2); assert.equal(retriedAgain.targetId, U.B)
  let hist = await sb.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 3, 'BUSY 的失败请求不得留下版本或重复提交: ' + JSON.stringify(hist.items.map((i) => i.rev))); assert.deepEqual(hist.items.map((i) => i.rev), [3, 2, 1])
  // 持锁进程被 SIGKILL：不得留下陈旧锁/半截事务；重启后同 opId 可继续提交。
  const holder2 = startWorker(fx, { mode: 'hold-lock', memoryFile: fx.memoryFile, pointerDb: fx.pointerDb })
  await holder2.waitEvent((e) => e.event === 'locked', 20000, 'locked2')
  const req2 = { action: 'put', id: name, key, target: U.C, expectedKeyRev: 2, opId: 'busy-put-2' }
  const sb2 = storeOf(fx, 250)
  assertFail(await sb2.manage(req2, MAINT, fx.lookup), 'BUSY')
  holder2.kill()
  const killed = await holder2.exited
  assert.notEqual(killed.code, 0, 'holder2 应被强制终止，而不是自然退出: ' + JSON.stringify(killed))
  const afterCrash = await storeOf(fx, 4000).manage(req2, MAINT, fx.lookup)
  assert.equal(afterCrash.ok, true, JSON.stringify(afterCrash)); assert.equal(afterCrash.rev, 4); assert.equal(afterCrash.keyRev, 3); assert.equal(afterCrash.targetId, U.C)
  if (afterCrash.previousTarget !== undefined) assert.equal(afterCrash.previousTarget, U.B)
  const live = await storeOf(fx, 1500).resolve(`${name}#${key}`, READER, fx.lookup)
  assert.equal(live.ok, true, JSON.stringify(live)); assert.equal(live.rev, 4); assert.equal(live.keyRev, 3); assert.equal(live.targetId, U.C); assert.equal(live.mode, 'live')
  hist = await storeOf(fx, 1500).manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 4); assert.deepEqual(hist.items.map((i) => i.rev), [4, 3, 2, 1])
  assert.deepEqual(hist.items.map((i) => i.targetId), [U.C, U.B, U.A, undefined])
  await assertNoBodies(fx)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T09：Map 写循环中 SIGKILL 与恢复 ─────────────────────────
test('T09 Map 进程中断：多键写循环中 SIGKILL，重启后对象修订/键版本连续、已提交 opId 幂等可复核并续写，不存正文', { timeout: 300000 }, t => runMapCrashes(t))
test('T09 Map 定点：先写双键再只写 alpha，跨过 30 条历史', { timeout: 90000 }, t => runMapCrashes(t, [2, 1, 26, 1]))
test('T09 Map 定点：历史恰满、超限', { timeout: 90000 }, t => runMapCrashes(t, [1, 1, 27, 2, 1]))

async function runMapCrashes(t, stops) {
  const fx = await fixture(t)
  const name = 'ptr:global/races/crash'
  const keys = ['alpha', 'beta']
  const targets = [U.B, U.C, U.D, U.E, U.F]
  const s = storeOf(fx, 4000)
  const created = await s.manage({ action: 'create', id: name, type: 'map', opId: 'crash-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created)); assert.equal(created.rev, 1)
  let rev = 1
  const keyRevs = { alpha: 0, beta: 0 }
  const keyTargets = {}
  const lastEventRevs = {}
  const ROUNDS = stops?.length ?? 3
  const delays = [0, 4, 9]
  for (let round = 1; round <= ROUNDS; round++) {
    const startRev = rev
    const startKeyRevs = { ...keyRevs }
    const prefix = `crash${round}`
    const plan = (i) => {
      const key = keys[(i - 1) % keys.length]
      const slot = Math.floor((i - 1) / keys.length)
      const target = targets[(i - 1) % targets.length]
      return { key, keyRev: startKeyRevs[key] + slot + 1, target, rev: startRev + i, request: { action: 'put', id: name, key, target, expectedKeyRev: startKeyRevs[key] + slot, opId: `${prefix}-${i}`, reason: 'map hammer' } }
    }
    const stopAfter = stops?.[round - 1]
    const worker = startWorker(fx, { mode: 'hammer-map', stopAfter, memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, mapId: name, keys, startRev, startKeyRevs, targets, count: 5000, opPrefix: prefix, reason: 'map hammer' })
    const first = await worker.waitEvent((e) => e.event === 'done' || e.event === 'error', 30000, `first-done-r${round}`)
    assert.equal(first.event, 'done', 'hammer 首条应成功: ' + JSON.stringify(first)); assert.equal(first.ok, true, 'hammer 首条应成功: ' + JSON.stringify(first))
    if (stopAfter) {
      const parked = await worker.waitEvent(e => (e.event === 'done' && e.i === stopAfter) || e.event === 'error')
      assert.equal(parked.ok, true, JSON.stringify(parked))
    } else {
      await new Promise((r) => setTimeout(r, delays[round - 1]))
    }
    worker.kill()
    const exit = await worker.exited
    assert.ok(!worker.events.some((e) => e.event === 'finished'), '进程应在完成全部 5000 次写入前被终止（否则 kill 无效）')
    assert.ok(exit.code !== 0 || exit.signal, '被 SIGKILL 的进程不应正常退出: ' + JSON.stringify(exit))
    const observed = worker.events.filter((e) => e.event === 'done').map((e) => e.i)
    const lastObserved = observed.length ? Math.max(...observed) : 0
    assert.ok(lastObserved >= 1, '父进程在 kill 前应至少观察到一条已提交回执')
    const fresh = storeOf(fx, 4000)
    // 0) OS kill 可能留下 SQLite 热日志；先做一次合法写事务（重放最后一个已见回执的 opId，幂等），由 SQLite 自行回滚恢复；读不写恢复文件。
    const probePlan = plan(lastObserved)
    const probe = await fresh.manage(probePlan.request, MAINT, fx.lookup)
    assert.equal(probe.ok, true, `崩溃后重放已提交 opId ${prefix}-${lastObserved} 应返回原回执: ` + JSON.stringify(probe))
    assert.equal(probe.rev, probePlan.rev); assert.equal(probe.keyRev, probePlan.keyRev); assert.equal(probe.key, probePlan.key); assert.equal(probe.targetId, probePlan.target)
    // 1) 对象修订连续无重复；每条的键/键版本/目标与提交计划一致；history 新→旧连续。
    const base = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
    assert.equal(base.ok, true, JSON.stringify(base)); assert.equal(base.type, 'map')
    rev = base.rev
    assert.ok(rev >= startRev + lastObserved, `已见提交不得回退: base.rev=${rev} startRev=${startRev} lastObserved=${lastObserved}`)
    const committed = rev - startRev
    assert.ok(committed >= 1, '崩溃前应至少提交一版')
    if (stopAfter) assert.equal(committed, stopAfter, 'fixed prefix must match the actual durable revision')
    t.diagnostic(`round ${round}: observedMax=${lastObserved} committedRevs=${committed} rev=${rev}`)
    const hist = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.ok, true, JSON.stringify(hist))
    assert.equal(hist.items.length, Math.min(30, rev), 'history(limit=30) 条数应为 min(30, rev)')
    const expectedTop = Array.from({ length: Math.min(30, rev) }, (_, i) => rev - i)
    assert.deepEqual(hist.items.map((i) => i.rev), expectedTop, 'history(top30) 应为新→旧连续无重复')
    for (const it of hist.items) {
      if (it.rev === 1) { assert.equal(it.action, 'create'); continue }
      if (it.rev <= startRev) { assert.equal(it.action, 'put'); continue } // 前几轮已逐条核对过，plan 只描述本轮
      const p = plan(it.rev - startRev)
      assert.equal(it.action, 'put'); assert.equal(it.key, p.key, `rev ${it.rev} key`); assert.equal(it.keyRev, p.keyRev, `rev ${it.rev} keyRev`); assert.equal(it.targetId, p.target, `rev ${it.rev} targetId`)
    }
    const lastFor = (kk) => { for (let i = committed; i >= 1; i--) { if (plan(i).key === kk) return i } return 0 }
    const freshList = await fresh.manage({ action: 'list', id: name, limit: 10 }, MAINT, fx.lookup)
    assert.equal(freshList.ok, true, JSON.stringify(freshList)); assert.equal(freshList.rev, rev)
    for (const kk of keys) {
      const last = lastFor(kk)
      // lastFor only scans this round. Unchanged keys keep their previous
      // target, per-key revision and event revision, not the new map revision.
      if (!last && startKeyRevs[kk] === 0) {
        assert.equal(freshList.items.some(it => it.key === kk), false, `未写过的键 ${kk} 不应出现在 list`)
        continue
      }
      const pk = last ? plan(last) : { keyRev: startKeyRevs[kk], target: keyTargets[kk], rev: lastEventRevs[kk] }
      assert.equal(freshList.items.filter(it => it.key === kk).length, 1, `list 应且仅应保留一份 ${kk}`)
      const inspKey = await fresh.manage({ action: 'inspect', id: name, key: kk }, MAINT, fx.lookup)
      assert.equal(inspKey.ok, true, JSON.stringify(inspKey)); assert.equal(inspKey.targetId, pk.target); assert.equal(inspKey.keyRev, pk.keyRev); assert.equal(inspKey.rev, rev)
      const item = freshList.items.find((it) => it.key === kk)
      assert.ok(item, `list 缺少键 ${kk}`)
      assert.equal(item.keyRev, pk.keyRev); assert.equal(item.targetId, pk.target); assert.equal(item.rev, pk.rev)
      keyRevs[kk] = pk.keyRev; keyTargets[kk] = pk.target; lastEventRevs[kk] = pk.rev
    }
    // 2) 对每个已提交 opId 重放：必须返回原回执，不得追加新版本。
    for (let i = 1; i <= committed; i++) {
      const p = plan(i)
      const r = await fresh.manage(p.request, MAINT, fx.lookup)
      assert.equal(r.ok, true, `已提交 opId ${p.request.opId} 重放应返回原回执: ` + JSON.stringify(r))
      assert.equal(r.rev, p.rev, `重放 ${p.request.opId} 应返回原修订 ${p.rev}`); assert.equal(r.keyRev, p.keyRev); assert.equal(r.key, p.key); assert.equal(r.targetId, p.target)
    }
    const afterReplay = await fresh.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
    assert.equal(afterReplay.ok, true, JSON.stringify(afterReplay)); assert.equal(afterReplay.rev, rev, '重放不得推进当前版本')
    if (round === ROUNDS) {
      // 3) 第一个未提交 opId 按原参数提交：恰好推进一版；再次重放同回执。
      const nextI = committed + 1
      const np = plan(nextI)
      const cont = await fresh.manage(np.request, MAINT, fx.lookup)
      assert.equal(cont.ok, true, `未提交 opId 应可正常提交: ` + JSON.stringify(cont))
      assert.equal(cont.rev, np.rev); assert.equal(cont.keyRev, np.keyRev); assert.equal(cont.key, np.key); assert.equal(cont.targetId, np.target)
      const contReplay = await fresh.manage(np.request, MAINT, fx.lookup)
      assert.equal(contReplay.ok, true, JSON.stringify(contReplay)); assert.equal(contReplay.rev, np.rev); assert.equal(contReplay.keyRev, np.keyRev); assert.equal(contReplay.targetId, np.target)
      rev = np.rev; keyRevs[np.key] = np.keyRev; keyTargets[np.key] = np.target
    }
  }
  const final = storeOf(fx, 4000)
  const finalBase = await final.manage({ action: 'inspect', id: name }, MAINT, fx.lookup)
  assert.equal(finalBase.ok, true, JSON.stringify(finalBase)); assert.equal(finalBase.rev, rev)
  for (const kk of keys) {
    const liveKey = await final.resolve(`${name}#${kk}`, READER, fx.lookup)
    assert.equal(liveKey.ok, true, JSON.stringify(liveKey)); assert.equal(liveKey.keyRev, keyRevs[kk], `最终键 ${kk} keyRev`); assert.equal(liveKey.targetId, keyTargets[kk], `最终键 ${kk} target`); assert.equal(liveKey.rev, rev); assert.equal(liveKey.mode, 'live')
  }
  const raw = new DatabaseSync(fx.pointerDb, { readOnly: true })
  try { assert.equal(raw.prepare('PRAGMA quick_check(1)').get().quick_check, 'ok') } finally { raw.close() }
  await assertNoBodies(fx)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
}
