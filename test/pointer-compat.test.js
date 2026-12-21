// test/pointer-compat.test.js — compat 分工：P0 旧 UUID 兼容基线 + T02 固定提示稳定 + 同进程新实例重载 + 真实子进程重开 + 回滚。
// 只用合成临时库（mkdtemp），不触碰真实数据目录、真实记忆、真实身份，也不引入任何依赖。
// 断言走真实 MemoryStore / ConstitutionStore / buildSelfText / PointerStore / makeOpenTool / makePointerTool，
// 不以源码正则代替行为证据。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { MemoryStore } from '../src/store.js'
import { ConstitutionStore } from '../src/constitution.js'
import { buildSelfText } from '../src/self-text.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { parsePointerRef } from '../src/pointer-ref.js'

// index.js 顶层 import '@deepseek-ai/schemastery'（仅用于 Config schema 构造）。隔离 dev 树没有
// node_modules peer，普通 Node 加载不了。这里把该 peer 精确解析到 data: 模块的链式 Proxy 工厂 shim：
// Config 的构造表达式照常执行，结果只作声明；被断言的 open/pointer 行为全部来自真实 index.js 实现。
// 做法已在本机 Node 24.21.0 验证：import('./src/index.js') 成功，Config 构造不抛。
// shim 只在下面那一次 import 期间生效：import 完成后立刻 deregister，后续整个测试进程不再挂着解析钩子。
const SCHEMA_SHIM = [
  'const chain = () => { const f = () => p; const p = new Proxy(f, { get: (_t, k) => (k === "then" ? undefined : () => p), apply: () => p }); return p }',
  'const S = () => chain()',
  'export default { object: chain, string: chain, boolean: chain, number: chain, array: chain, any: chain, union: chain, dict: chain }',
].join('\n')
const schemaHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') {
      return { url: 'data:text/javascript,' + encodeURIComponent(SCHEMA_SHIM), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { makeOpenTool, makePointerTool } = await import('../src/index.js')
assert.equal(typeof schemaHook.deregister, 'function', 'registerHooks 应返回可解除的句柄')
schemaHook.deregister() // 永久解除本进程的临时解析 shim（不是 try/finally 包一层仍挂着的钩子）

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC_URL = (name) => pathToFileURL(join(PROJECT_ROOT, 'src', name)).href

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAINT = 'compat-maint-session'
const READER = 'compat-reader-session'
const READER2 = 'compat-reader-other-session'
const ownerExec = 'compat-owner-session'

const execFor = (sessionId) => ({ agent: { session: sessionId == null ? {} : { id: sessionId } } })
const maintActor = { sessionId: MAINT, maintainer: true }
const lookupOf = (store) => (id) => store.memories.get(id)
const textOf = (parts) => (Array.isArray(parts) ? parts : []).map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-pointer-compat-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
  return dir
}

function assertResolution(value, expected, label) {
  assert.ok(value && typeof value === 'object', label + ': 返回值必须是对象')
  assert.ok(value.resolution && typeof value.resolution === 'object', label + ': 指针成功读应带顶层 resolution')
  for (const key of ['pointerId', 'rev', 'mode', 'targetId']) {
    assert.equal(value.resolution[key], expected[key], label + ': resolution.' + key)
  }
}

test('T01 旧 UUID 契约（同工厂双传参对照，非历史版本二进制差分）：普通/外部/作废/任务图/缺失经指针版 open 与旧路径形状、渲染一致', async (t) => {
  // 对照口径如实标注：legacyOpen 与 ptrOpen 来自当前 dev 树同一个 makeOpenTool 工厂，只是
  // pointerStore/维护者名单传参不同（null vs 新 PointerStore）。这证明当前新代码的旧输入分支
  // 未被指针逻辑污染、与同版旧传参路径等价；它不是旧发布版归档二进制与新版的历史双版本差分
  // （历史归档双版本差分由 lead 另行独立执行，不在本文件结论内）。
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const store = new MemoryStore(memoryFile)
  const ok = await store.remember({ summary: '旧 UUID 正常条目', content: '正常正文 compat-old-uuid', tags: ['compat-normal'] })
  const ext = await store.remember({ summary: '外部来源旧条目', content: '外部正文 compat-external', tags: ['compat-external'], source: 'external' })
  const depOld = await store.remember({ summary: '将被作废的旧结论', content: '旧结论正文 compat-deprecated', tags: ['compat-deprecated'] })
  const depNew = await store.remember({ summary: '纠正后的新结论', content: '新结论正文', tags: ['compat-deprecated'], supersedes: [depOld.id] })
  const tg = await store.openTask({
    goal: 'compat 任务图投影基线',
    notes: '合成任务图夹具，只用于 T01 投影比对。',
    assignments: [{ id: 'a', task: '核对投影' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: '投影与旧 UUID 路径一致' }],
    sessionId: ownerExec,
  })
  assert.ok(tg && tg.ok === true && UUID_RE.test(tg.graphId))
  const missingId = randomUUID()
  assert.notEqual(missingId, ok.id)
  const brief = store.renderTaskBrief(tg.taskId)
  const graphDetailBefore = JSON.parse(await readFile(memoryFile, 'utf8')).find((r) => r.id === tg.graphId).detail

  const pointerStore = new PointerStore(memoryFile)
  const legacyOpen = makeOpenTool(store, null, null, [])
  const ptrOpen = makeOpenTool(store, null, pointerStore, [MAINT])
  const readerExec = execFor(READER)
  const stripVolatile = ({ recency, resolution, ...rest }) => rest

  // 旧输入一律不进解析器
  for (const oldId of [ok.id, ext.id, depOld.id, depNew.id, tg.graphId, missingId, 'skill:async-write-race-sweep']) {
    assert.equal(parsePointerRef(oldId), null, '旧输入不应被 ptr: 解析器接管: ' + oldId)
  }

  const cases = [
    ['普通 UUID', ok.id],
    ['外部来源', ext.id],
    ['作废旧条', depOld.id],
    ['纠正新条', depNew.id],
    ['任务图 UUID', tg.graphId],
    ['查无 UUID', missingId],
    ['skill: 非 UUID', 'skill:async-write-race-sweep'],
    ['普通未知字符串', 'legacy-unknown-id'],
  ]
  for (const [label, id] of cases) {
    const legacy = await legacyOpen.execute({ id }, readerExec)
    const live = await ptrOpen.execute({ id }, readerExec)
    assert.deepEqual(stripVolatile(live), stripVolatile(legacy), label + ': 指针版 open 返回形状/内容与同工厂旧传参路径一致')
    assert.equal(Object.hasOwn(live, 'resolution'), false, label + ': 旧输入不得附 resolution')
    const args = { id }
    assert.deepEqual(ptrOpen.output.render(args, live), legacyOpen.output.render(args, legacy), label + ': 渲染输出与同工厂旧传参路径一致')
    assert.deepEqual(legacyOpen.output.render(args, legacy), ptrOpen.output.render(args, legacy), label + ': 同一记录两种工具构造渲染一致')
  }

  // 逐类旧语义
  const okVal = await ptrOpen.execute({ id: ok.id }, readerExec)
  assert.equal(okVal.found, true)
  assert.equal(okVal.id, ok.id)
  assert.equal(okVal.summary, '旧 UUID 正常条目')
  assert.equal(okVal.detail, '正常正文 compat-old-uuid')
  assert.equal(okVal.source, 'internal')
  assert.deepEqual(okVal.tags, ['compat-normal'])
  assert.ok(textOf(ptrOpen.output.render({ id: ok.id }, okVal)).includes('[' + ok.id + '] 旧 UUID 正常条目'))

  const extVal = await ptrOpen.execute({ id: ext.id }, readerExec)
  assert.equal(extVal.found, true)
  assert.equal(extVal.source, 'external')
  assert.equal(extVal.detail, '外部正文 compat-external')
  assert.ok(textOf(ptrOpen.output.render({ id: ext.id }, extVal)).includes('信任提醒：这部分不是自己掌握的信息，未验证前不可直接采信。'))

  const depVal = await ptrOpen.execute({ id: depOld.id }, readerExec)
  assert.equal(depVal.found, true, '旧 UUID 取作废记录仍是透明可查（found:true, source:deprecated）')
  assert.equal(depVal.source, 'deprecated')
  assert.equal(depVal.supersededBy, depNew.id)
  assert.ok(depVal.detail.includes('旧结论正文 compat-deprecated'))
  assert.ok(textOf(ptrOpen.output.render({ id: depOld.id }, depVal)).includes('已被取代：supersededBy=' + depNew.id))

  const graphVal = await ptrOpen.execute({ id: tg.graphId }, readerExec)
  assert.equal(graphVal.found, true)
  assert.equal(graphVal.id, tg.graphId)
  assert.ok(graphVal.tags.includes('task-graph'))
  assert.equal(graphVal.detail, brief, '任务图读取时投影等于真实 renderTaskBrief')
  assert.ok(graphVal.detail.includes('compat 任务图投影基线'))
  assert.ok(graphVal.detail.includes('a［pending］核对投影'))
  const graphRender = textOf(ptrOpen.output.render({ id: tg.graphId }, graphVal))
  assert.ok(graphRender.includes('[' + tg.graphId + ']'))
  assert.ok(graphRender.includes(tg.taskId))
  assert.ok(graphRender.includes('compat 任务图投影基线'))

  const missVal = await ptrOpen.execute({ id: missingId }, readerExec)
  assert.deepEqual(missVal, { found: false }, '旧查无仍精确 {found:false}')
  assert.deepEqual(Object.keys(missVal), ['found'])
  assert.deepEqual(await ptrOpen.execute({ id: 'skill:async-write-race-sweep' }, readerExec), { found: false })
  assert.deepEqual(await ptrOpen.execute({ id: 'legacy-unknown-id' }, readerExec), { found: false })
  assert.equal(textOf(ptrOpen.output.render({ id: missingId }, missVal)).includes('未找到该记忆'), true)

  // 读时投影不写回：graph 在磁盘上的 detail 保持原写入内容
  const afterGraph = JSON.parse(await readFile(memoryFile, 'utf8')).find((r) => r.id === tg.graphId)
  assert.equal(afterGraph.detail, graphDetailBefore, '任务图读时投影不得写回磁盘 detail')
})

test('P1 指针 open：活读附 resolution、来源与投影不升级、目标作废重验、钉住旧版不追随', async (t) => {
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const store = new MemoryStore(memoryFile)
  const a = await store.remember({ summary: '窗口卡 A', content: 'A 正文 compat-window', tags: ['window'], sessionId: ownerExec })
  const b = await store.remember({ summary: '窗口卡 B', content: 'B 正文 compat-window', tags: ['window'], sessionId: ownerExec })
  const ext = await store.remember({ summary: '外部卡 E', content: 'E 外部正文 compat-external', tags: ['external'], source: 'external', sessionId: ownerExec })
  const depOld = await store.remember({ summary: '将被作废卡片 D', content: 'D 旧正文 compat-dep', tags: ['dep'], sessionId: ownerExec })
  const pointerStore = new PointerStore(memoryFile)
  const openTool = makeOpenTool(store, null, pointerStore, [MAINT])
  const pointerTool = makePointerTool(store, pointerStore, [MAINT])
  const maintExec = execFor(MAINT)
  const readerExec = execFor(READER)
  const liveId = 'ptr:global/window/compat-live'

  // 经真实管理工具由维护者创建 global Ref
  const created = await pointerTool.execute({ action: 'create', id: liveId, type: 'ref', target: a.id, opId: 'compat-c-1' }, maintExec)
  assert.equal(created.ok, true, '维护者 create 应成功: ' + JSON.stringify(created))
  assert.ok(UUID_RE.test(created.pointerId), 'pointerId 是内部不可复用 UUID: ' + created.pointerId)
  assert.notEqual(created.pointerId, a.id)
  assert.equal(created.rev, 1)
  assert.equal(created.targetId, a.id)
  assert.equal(created.opId, 'compat-c-1')

  // 非维护者（但已知会话）可读 global Ref：返回真实记忆，附 resolution
  const liveA = await openTool.execute({ id: liveId }, readerExec)
  assert.equal(liveA.found, true)
  assert.equal(liveA.id, a.id, '成功读返回实际记忆 id，不是地址名')
  assert.equal(liveA.summary, '窗口卡 A')
  assert.equal(liveA.detail, 'A 正文 compat-window')
  assert.equal(liveA.source, 'internal')
  assert.deepEqual(liveA.tags, ['window'])
  assertResolution(liveA, { pointerId: created.pointerId, rev: 1, mode: 'live', targetId: a.id }, 'global 活读 rev1')
  assert.ok(textOf(openTool.output.render({ id: liveId }, liveA)).includes('[' + a.id + '] 窗口卡 A'), '渲染展示实际记忆 id 与正文')
  assert.equal(parsePointerRef(liveId).id, liveId)

  // 外部来源经指针读取：来源仍是 external，渲染仍带信任提醒
  const extName = 'ptr:global/compat/external'
  const cExt = await pointerTool.execute({ action: 'create', id: extName, type: 'ref', target: ext.id, opId: 'compat-c-2' }, maintExec)
  assert.equal(cExt.ok, true)
  const liveExt = await openTool.execute({ id: extName }, readerExec)
  assert.equal(liveExt.found, true)
  assert.equal(liveExt.id, ext.id)
  assert.equal(liveExt.source, 'external')
  assert.equal(liveExt.detail, 'E 外部正文 compat-external')
  assert.equal(Object.hasOwn(liveExt, 'resolution'), true)
  assertResolution(liveExt, { pointerId: cExt.pointerId, rev: 1, mode: 'live', targetId: ext.id }, '外部目标活读')
  const extRendered = textOf(openTool.output.render({ id: extName }, liveExt))
  assert.ok(extRendered.includes('信任提醒：这部分不是自己掌握的信息，未验证前不可直接采信。'), '外部来源不能经指针升级为内部')

  // set 换址：活读跟随到 B；@1 钉住仍定位 A（pinned，不追随）
  const setRes = await pointerStore.manage({ action: 'set', id: liveId, target: b.id, expectedRev: 1, opId: 'compat-s-1', reason: '窗口滚动' }, maintActor, lookupOf(store))
  assert.equal(setRes.ok, true, 'set 应成功: ' + JSON.stringify(setRes))
  assert.equal(setRes.pointerId, created.pointerId, '同一 Ref 跨修订 pointerId 稳定')
  assert.equal(setRes.rev, 2)
  assert.equal(setRes.previousTarget, a.id)
  assert.equal(setRes.targetId, b.id)
  const liveB = await openTool.execute({ id: liveId }, readerExec)
  assert.equal(liveB.found, true)
  assert.equal(liveB.id, b.id)
  assert.equal(liveB.summary, '窗口卡 B')
  assertResolution(liveB, { pointerId: created.pointerId, rev: 2, mode: 'live', targetId: b.id }, 'live rev2')
  const pinnedA = await openTool.execute({ id: liveId + '@1' }, readerExec)
  assert.equal(pinnedA.found, true)
  assert.equal(pinnedA.id, a.id, '@1 返回第1版目标 A，不跟随后续换址')
  assert.equal(pinnedA.summary, '窗口卡 A')
  assertResolution(pinnedA, { pointerId: created.pointerId, rev: 1, mode: 'pinned', targetId: a.id }, 'pinned rev1')
  const pinnedA2 = await openTool.execute({ id: liveId + '@2' }, execFor(READER2))
  assert.equal(pinnedA2.found, true)
  assert.equal(pinnedA2.id, b.id)
  assertResolution(pinnedA2, { pointerId: created.pointerId, rev: 2, mode: 'pinned', targetId: b.id }, 'pinned rev2')

  // 目标作废：每次实际展开都重验目标；活读与钉住旧版都停止，不自动追 supersededBy
  const depName = 'ptr:global/compat/dep'
  const cDep = await pointerTool.execute({ action: 'create', id: depName, type: 'ref', target: depOld.id, opId: 'compat-c-3' }, maintExec)
  assert.equal(cDep.ok, true)
  const depCorrection = await store.remember({ summary: '替代 D 的新卡', content: '新卡正文', tags: ['dep'], sessionId: ownerExec, supersedes: [depOld.id] })
  assert.equal(store.memories.get(depOld.id).source, 'deprecated')
  assert.equal(store.memories.get(depOld.id).supersededBy, depCorrection.id)
  const depLive = await openTool.execute({ id: depName }, readerExec)
  assert.equal(depLive.found, false, '作废目标活读必须停止')
  assert.equal(depLive.code, 'TARGET_DEPRECATED')
  assert.equal(Object.hasOwn(depLive, 'resolution'), false, '失败不附 resolution')
  assert.notEqual(depLive.id, depCorrection.id, '不得悄悄改读纠正后的新卡')
  // 钉住旧修订：可查已作废但未硬删的对象本身（透明标记 deprecated），不自动追 supersededBy
  const depPinned = await openTool.execute({ id: depName + '@1' }, readerExec)
  assert.equal(depPinned.found, true, '旧修订可查已作废但未硬删的对象')
  assert.equal(depPinned.id, depOld.id, '返回的是当时映射的 D，不是纠正后的新卡')
  assert.equal(depPinned.summary, '将被作废卡片 D')
  assert.equal(depPinned.detail, 'D 旧正文 compat-dep')
  assert.equal(depPinned.source, 'deprecated', '历史取证保留真实作废状态，不伪装成现行内部记录')
  assert.equal(depPinned.supersededBy, depCorrection.id)
  assertResolution(depPinned, { pointerId: cDep.pointerId, rev: 1, mode: 'pinned', targetId: depOld.id }, '作废目标的钉住旧版')
  // inspect 走活读校验：目标作废即拒绝当前映射检查，不泄露目标；history 仍展示冻结映射与状态
  const inspect = await pointerStore.manage({ action: 'inspect', id: depName }, maintActor, lookupOf(store))
  assert.equal(inspect.ok, false, 'inspect 按活读校验目标状态：作废即拒绝')
  assert.equal(inspect.code, 'TARGET_DEPRECATED')
  const inspectViaTool = await pointerTool.execute({ action: 'inspect', id: depName }, maintExec)
  assert.equal(inspectViaTool.ok, false)
  assert.equal(inspectViaTool.code, 'TARGET_DEPRECATED')
  assert.equal(Object.hasOwn(inspectViaTool, 'targetId'), false)
  const hist = await pointerStore.manage({ action: 'history', id: depName, limit: 10 }, maintActor, lookupOf(store))
  assert.equal(hist.ok, true)
  assert.ok(Array.isArray(hist.items) && hist.items.length === 1)
  assert.equal(hist.items[0].rev, 1)
  assert.equal(hist.items[0].action, 'create')
  assert.equal(hist.items[0].targetId, depOld.id, '历史仍可查已作废但未硬删的目标 ID')
  assert.equal(hist.items[0].code, 'TARGET_DEPRECATED', '历史条目标明作废状态')
  assert.equal(hist.items.some((it) => it.targetId === depCorrection.id), false, '历史不得自动追踪 supersededBy')
})

test('作用域：已识别会话均可写全局；会话名按所有者隔离、分享地址只读，非法操作拒绝', async (t) => {
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const store = new MemoryStore(memoryFile)
  const m = await store.remember({ summary: '作用域目标卡', content: '作用域正文', tags: ['scope'], sessionId: ownerExec })
  const pointerStore = new PointerStore(memoryFile)
  const openTool = makeOpenTool(store, null, pointerStore, [MAINT])
  const pointerTool = makePointerTool(store, pointerStore, [MAINT])
  const maintExec = execFor(MAINT)

  const id = 'ptr:global/compat/shared'
  const created = await pointerTool.execute({ action: 'create', id, type: 'ref', target: m.id, opId: 'compat-global-1' }, execFor(READER))
  assert.equal(created.ok, true)
  const set = await pointerTool.execute({ action: 'set', id, target: m.id, expectedRev: 1, opId: 'compat-global-2' }, execFor(READER2))
  assert.equal(set.rev, 2)
  const stale = await pointerTool.execute({ action: 'close', id, expectedRev: 1, opId: 'compat-stale' }, maintExec)
  assert.equal(stale.code, 'CONFLICT')
  const still = await pointerStore.manage({ action: 'inspect', id }, maintActor, lookupOf(store))
  assert.equal(still.rev, 2)
  assert.equal(still.targetId, m.id)
  const protectedName = id

  // 未识别会话（无 sessionId）读 global 拒绝，不使用通用占位身份
  const noSession = await openTool.execute({ id: protectedName }, execFor(null))
  assert.equal(noSession.found, false, '未绑定会话读 global 应拒绝')
  assert.equal(noSession.code, 'UNAVAILABLE')

  // 会话短名只解析本会话；跨会话使用只读的指针 UUID 地址。
  const sessionName = 'ptr:session/compat/own'
  const ownCreate = await pointerTool.execute({ action: 'create', id: sessionName, type: 'ref', target: m.id, opId: 'compat-sess-1' }, execFor(READER))
  assert.equal(ownCreate.ok, true, '已知会话可在自己 session 作用域创建: ' + JSON.stringify(ownCreate))
  const ownRead = await openTool.execute({ id: sessionName }, execFor(READER))
  assert.equal(ownRead.found, true)
  assert.equal(ownRead.id, m.id)
  assertResolution(ownRead, { pointerId: ownCreate.pointerId, rev: 1, mode: 'live', targetId: m.id }, 'session 本会话读')
  const otherRead = await openTool.execute({ id: sessionName }, execFor(READER2))
  assert.equal(otherRead.found, false, '其它会话不得读该 session 指针')
  assert.equal(otherRead.code, 'UNAVAILABLE')
  const otherWrite = await pointerTool.execute({ action: 'set', id: sessionName, target: m.id, expectedRev: 1, opId: 'compat-sess-2' }, execFor(READER2))
  assert.equal(otherWrite.ok, false, '其它会话不得写该 session 指针')
  const maintRead = await openTool.execute({ id: sessionName }, maintExec)
  assert.equal(maintRead.found, false, '会话短名不串读')
  assert.equal(maintRead.code, 'UNAVAILABLE')
  const alias = 'ptr:session-id/' + ownCreate.pointerId
  const shared = await openTool.execute({ id: alias }, execFor(READER2))
  assert.equal(shared.id, m.id)
  assert.equal((await pointerTool.execute({ action:'set', id: alias, target:m.id, expectedRev:1, opId:'compat-foreign' }, maintExec)).code, 'UNAVAILABLE')

  // Task 仅开放任务讨论 Log，不能创建 Ref。
  const taskCreate = await pointerTool.execute({ action: 'create', id: 'ptr:task/t-compat/notes', type: 'ref', target: m.id, opId: 'compat-x-1' }, maintExec)
  assert.equal(taskCreate.ok, false, '任务域不接受 Ref')
  assert.equal(taskCreate.code, 'INVALID_REF')
  const keyCreate = await pointerTool.execute({ action: 'create', id: 'ptr:global/compat/keyed#k', type: 'ref', target: m.id, opId: 'compat-x-2' }, maintExec)
  assert.equal(keyCreate.ok, false, 'create 基名不接受 #key / 修订后缀')
  assert.equal(keyCreate.code, 'INVALID_REF')
  // 未知基名（从未建立过 ptr:global/window/recent）按图返回 UNAVAILABLE；#key 作为合法 Map 地址不再一律 INVALID_REF
  const keyOpen = await openTool.execute({ id: 'ptr:global/window/recent#mnemos' }, execFor(READER))
  assert.equal(keyOpen.found, false)
  assert.equal(keyOpen.code, 'UNAVAILABLE', '未知 Map 基名的 #key 读取为 UNAVAILABLE')
  // P2 适配：map 类型开放。维护者成功建表，rev=1 空表，inspect 报 type=map
  const mapId = 'ptr:global/compat/map'
  const mapCreate = await pointerTool.execute({ action: 'create', id: mapId, type: 'map', opId: 'compat-x-3' }, maintExec)
  assert.equal(mapCreate.ok, true, 'P2 接受 map 类型: ' + JSON.stringify(mapCreate))
  assert.equal(mapCreate.rev, 1)
  assert.equal(typeof mapCreate.pointerId, 'string')
  const mapInspect = await pointerTool.execute({ action: 'inspect', id: mapId }, maintExec)
  assert.equal(mapInspect.ok, true)
  assert.equal(mapInspect.type, 'map')
  assert.equal(mapInspect.rev, 1)
  const mapOpen = await openTool.execute({ id: mapId }, execFor(READER))
  assert.equal(mapOpen.found, true, 'Map 基名 open 返回集合')
  assert.equal(mapOpen.kind, 'collection')
  assert.deepEqual(mapOpen.items, [])
  assert.equal(mapOpen.rev, 1)
  assert.equal(mapOpen.mode, 'live')
  // 全局地址不能创建 Log；Ref 不能 append。
  const logCreate = await pointerTool.execute({ action: 'create', id: 'ptr:global/compat/log', type: 'log', opId: 'compat-x-4' }, maintExec)
  assert.equal(logCreate.ok, false, '全局作用域不接受 log')
  const appendAction = await pointerTool.execute({ action: 'append', id: protectedName, target: m.id, opId: 'compat-x-5' }, maintExec)
  assert.equal(appendAction.ok, false, 'Ref 不接受 append')
  const putAction = await pointerTool.execute({ action: 'put', id: protectedName, key: 'k', target: m.id, expectedKeyRev: 0, opId: 'compat-x-6' }, maintExec)
  assert.equal(putAction.ok, false, 'Ref 上 put 必须拒绝')
  assert.equal(putAction.code, 'TYPE_MISMATCH')
  const removeAction = await pointerTool.execute({ action: 'remove', id: protectedName, key: 'k', expectedKeyRev: 0, opId: 'compat-x-7' }, maintExec)
  assert.equal(removeAction.ok, false, 'Ref 上 remove 必须拒绝')
  assert.equal(removeAction.code, 'TYPE_MISMATCH')
  const putBadKey = await pointerTool.execute({ action: 'put', id: mapId, key: 'a b', target: m.id, expectedKeyRev: 0, opId: 'compat-x-8' }, maintExec)
  assert.equal(putBadKey.ok, false, '非法键仍是负例')
  const putForged = await pointerTool.execute({ action: 'put', id: mapId, key: 'k', target: m.id, expectedKeyRev: 0, opId: 'compat-x-9', maintainer: true }, maintExec)
  assert.equal(putForged.ok, false, '自造授权字段仍是负例')
  const frozen = await pointerStore.manage({ action: 'inspect', id: protectedName }, maintActor, lookupOf(store))
  assert.equal(frozen.ok, true)
  assert.equal(frozen.rev, 2, '被拒绝的动作不得改动现有映射版本')
  assert.equal((await pointerTool.execute({ action:'close', id, expectedRev:2, opId:'compat-close' }, execFor(READER))).ok, true)
  const mapEmpty = await pointerTool.execute({ action: 'inspect', id: mapId }, maintExec)
  assert.equal(mapEmpty.ok, true)
  assert.equal(mapEmpty.rev, 1, '被拒绝的 Map 非法操作不得改动 Map 版本')

  // 语法非法 / 非法修订号：不退回模糊搜索，错误经 open 工具稳定返回 INVALID_REF
  for (const bad of ['ptr:global', 'ptr:global/', 'ptr:global/a//b', 'ptr:global/a/../b', 'ptr:global/a b', 'ptr:global/compat/protected@0', 'ptr:global/compat/protected@old', 'ptr:unknown/x', 'ptr:global/a\\b']) {
    assert.equal(parsePointerRef(bad).ok, false, '非法地址: ' + bad)
    const r = await openTool.execute({ id: bad }, execFor(READER))
    assert.equal(r.found, false, '非法 ptr: 不得命中记忆: ' + bad)
    assert.equal(r.code, 'INVALID_REF', '非法 ptr: 返回 INVALID_REF: ' + bad)
    assert.equal(Object.hasOwn(r, 'resolution'), false)
  }
})

test('T02 固定提示：真实自传体身份含指针钩子，连续换址 100 次字节不变；同进程新实例重载与真实子进程重开都读第 100 个目标；真实改描述才变', async (t) => {
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const conFile = join(dir, 'constitution.json')
  const con = new ConstitutionStore(conFile)
  await con.initialize('宪法正文（合成夹具）：只读。', 'compat-pass', 'compat-test')
  await con.save()
  const readCon = new ConstitutionStore(conFile)
  await readCon.load()
  assert.ok(readCon.read().includes('宪法正文（合成夹具）'))

  const store = new MemoryStore(memoryFile)
  const hook = 'open:ptr:global/window/current'
  const portrait = await store.remember({
    source: 'autobiography', category: 'identity', tags: ['identity-portrait'],
    summary: '合成画像：我把窗口入口固定在 ' + hook + ' 这一条钩子上，只滚目标，不改这句描述。',
    content: '合成自传体自我画像（仅测试夹具）。',
  })
  const rule = await store.remember({
    source: 'autobiography', category: 'identity', tags: ['identity-rule'],
    summary: '[身份] 合成约束：跨会话找回旧能力时用 ' + hook + '。详细：' + hook,
    content: '合成自传体行为约束（仅测试夹具）。',
  })
  const decision = await store.remember({ source: 'autobiography', category: 'decision', tags: ['decision'], summary: '合成决策：窗口只保留一个稳定入口。', content: '合成决策详情。' })
  assert.equal(portrait.identityKind, 'portrait')
  assert.equal(rule.identityKind, 'rule')
  assert.equal(portrait.identityStatus, 'core')
  assert.equal(rule.identityStatus, 'core')
  assert.equal(portrait.inject.injected, true)
  assert.equal(rule.inject.injected, true)

  const budgets = { portraitBudget: 600, ruleBudget: 600 }
  const renderPrompt = (s) => buildSelfText(readCon, s, 2000, budgets)
  const base = renderPrompt(store)
  assert.ok(base.includes('【自传体 · 自我画像】'))
  assert.ok(base.includes('【自传体 · 行为约束（每轮必读）】'))
  assert.ok(base.includes('宪法正文（合成夹具）'))
  assert.ok(base.includes(hook), '固定提示里出现的是钩子原文')
  assert.ok(base.includes(portrait.summary))
  assert.ok(base.includes(rule.summary))
  assert.ok(base.includes(decision.summary))
  assert.equal(base.includes('窗口卡'), false, '固定提示不含窗口卡动态内容')
  const baseBuf = Buffer.from(base, 'utf8')

  const pointerFile = pointerFileFor(memoryFile)
  assert.notEqual(pointerFile, memoryFile, '指针库必须与记忆库分文件')
  assert.equal(dirname(pointerFile).toLowerCase(), dirname(memoryFile).toLowerCase(), '指针库与记忆库同目录')
  assert.ok(basename(pointerFile).endsWith('.pointers.sqlite'), '指针库文件名以 .pointers.sqlite 结尾: ' + basename(pointerFile))
  assert.equal(existsSync(pointerFile), false, 'create 之前没有指针库文件')
  const pointerStore = new PointerStore(memoryFile)
  const lookup = lookupOf(store)
  const card0 = await store.remember({ summary: '窗口卡 v0', content: '第 0 张窗口卡正文（合成夹具）', tags: ['window-card'], sessionId: ownerExec })
  const created = await pointerStore.manage({ action: 'create', id: hook.slice('open:'.length), type: 'ref', target: card0.id, opId: 'compat-roll-0' }, maintActor, lookup)
  assert.equal(created.ok, true, 'create 初始化指针库并挂第 0 版: ' + JSON.stringify(created))
  assert.equal(created.rev, 1)
  assert.ok(existsSync(pointerFile), 'create 后在记忆同目录生成指针库文件')
  assert.equal(Buffer.from(renderPrompt(store), 'utf8').equals(baseBuf), true, '建指针库 + 首址后提示字节不变')
  const expectedIds = [portrait.id, rule.id, decision.id, card0.id]
  let prev = card0
  for (let i = 1; i <= 100; i++) {
    const card = await store.remember({ summary: '窗口卡 v' + i, content: '第 ' + i + ' 张窗口卡正文（合成夹具）', tags: ['window-card'], sessionId: ownerExec })
    expectedIds.push(card.id)
    const rolled = await pointerStore.manage({ action: 'set', id: 'ptr:global/window/current', target: card.id, expectedRev: i, opId: 'compat-roll-' + i, reason: '窗口第 ' + i + ' 次滚动' }, maintActor, lookup)
    assert.equal(rolled.ok, true, '第 ' + i + ' 次换址应成功: ' + JSON.stringify(rolled))
    assert.equal(rolled.rev, i + 1)
    assert.equal(rolled.previousTarget, prev.id)
    assert.equal(rolled.targetId, card.id)
    assert.equal(rolled.pointerId, created.pointerId)
    const current = renderPrompt(store)
    assert.ok(Buffer.from(current, 'utf8').equals(baseBuf), '第 ' + i + ' 次换址后固定提示必须字节完全相同')
    prev = card
  }
  assert.equal(prev.summary, '窗口卡 v100')
  assert.equal(new Set(expectedIds).size, expectedIds.length)

  // 旧版兼容：memory.json 仍是旧版可读的普通记忆数组，指针写入不新增任何记忆记录
  const onDisk = JSON.parse(await readFile(memoryFile, 'utf8'))
  assert.ok(Array.isArray(onDisk))
  assert.equal(onDisk.length, expectedIds.length)
  assert.deepEqual(onDisk.map((r) => r.id).sort(), expectedIds.slice().sort(), '主记忆库记录集合只来自 remember：指针不写进 memory.json')
  assert.equal(onDisk.every((r) => UUID_RE.test(r.id)), true)
  assert.equal(onDisk.some((r) => r.id === created.pointerId), false)
  assert.equal(onDisk.some((r) => r.id === 'ptr:global/window/current'), false)
  assert.ok((await readFile(pointerFile)).length > 0, '指针映射独立落盘')

  // ── 真实子进程重开夹具：独立 OS 进程从磁盘重读，验证第 100 次换址后的 rev101 / 历史对应 / 固定提示不漂移 ──
  const childScript = `
import { registerHooks } from 'node:module'
const SHIM = ${JSON.stringify(SCHEMA_SHIM)}
const childHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') return { url: 'data:text/javascript,' + encodeURIComponent(SHIM), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
const { MemoryStore } = await import(${JSON.stringify(SRC_URL('store.js'))})
const { ConstitutionStore } = await import(${JSON.stringify(SRC_URL('constitution.js'))})
const { buildSelfText } = await import(${JSON.stringify(SRC_URL('self-text.js'))})
const { PointerStore, pointerFileFor } = await import(${JSON.stringify(SRC_URL('pointer-store.js'))})
const { makeOpenTool } = await import(${JSON.stringify(SRC_URL('index.js'))})
childHook.deregister()
const memoryFile = ${JSON.stringify(memoryFile)}
const conFile = ${JSON.stringify(conFile)}
const maintainer = ${JSON.stringify(MAINT)}
const expectedIds = ${JSON.stringify(expectedIds)}
const expectedPointerId = ${JSON.stringify(created.pointerId)}
const hookBase = ${JSON.stringify(hook.slice('open:'.length))}
const store = new MemoryStore(memoryFile)
await store.load()
const con = new ConstitutionStore(conFile)
await con.load()
const prompt = buildSelfText(con, store, 2000, { portraitBudget: 600, ruleBudget: 600 })
const pointerStore = new PointerStore(memoryFile)
const open = makeOpenTool(store, null, pointerStore, [maintainer])
const exec = { agent: { session: { id: 'compat-real-child-session' } } }
const live = await open.execute({ id: hookBase }, exec)
const pinned1 = await open.execute({ id: hookBase + '@1' }, exec)
const pinned100 = await open.execute({ id: hookBase + '@100' }, exec)
const oldVal = await open.execute({ id: expectedIds[expectedIds.length - 1] }, exec)
const lookup = (id) => store.memories.get(id)
const actor = { sessionId: maintainer, maintainer: true }
const history = await pointerStore.manage({ action: 'history', id: hookBase, limit: 30 }, actor, lookup)
const inspect = await pointerStore.manage({ action: 'inspect', id: hookBase }, actor, lookup)
const recalled = store.recall({ tags: ['window-card'], limit: 200 })
const UUID_RE_CHILD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
process.stdout.write(JSON.stringify({
  pid: process.pid, ppid: process.ppid, node: process.versions.node, execPath: process.execPath, electron: process.versions.electron || null,
  prompt, live, pinned1, pinned100, oldVal, history, inspect,
  pointerFile: pointerFileFor(memoryFile),
  memoryHasPointerName: store.memories.has(hookBase),
  memoryHasPointerId: store.memories.has(expectedPointerId),
  recalledCount: recalled.length,
  recalledAllUuid: recalled.every((r) => UUID_RE_CHILD.test(r.id)),
  recalledHasNewest: recalled.some((r) => r.id === expectedIds[expectedIds.length - 1]),
}))
`
  const childRun = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true,
  })
  assert.equal(childRun.error, undefined, '子进程应能启动: ' + (childRun.error && childRun.error.message))
  assert.equal(childRun.signal, null, '子进程不得被信号杀死')
  assert.equal(childRun.status, 0, '真实子进程重开夹具失败: ' + (childRun.stderr || childRun.stdout || ''))
  let childOut = null
  try { childOut = JSON.parse(childRun.stdout) } catch { assert.fail('子进程输出不是 JSON: ' + String(childRun.stdout).slice(0, 500)) }
  assert.ok(childOut && typeof childOut === 'object')
  assert.equal(childOut.pid, childRun.pid, '子进程自报 pid 应等于 spawnSync 返回的 pid')
  assert.notEqual(childOut.pid, process.pid, '必须是独立 OS 进程：子进程 pid 与测试进程不同')
  assert.equal(childOut.ppid, process.pid, '子进程的父 pid 应是测试进程 pid')
  assert.equal(childOut.node, process.versions.node)
  assert.equal(childOut.execPath, process.execPath)
  assert.equal(childOut.pointerFile, pointerFile)
  // 固定提示不漂移：子进程从磁盘重读宪法+自传体，重建提示与 100 次换址前基线逐字节相同
  assert.ok(Buffer.from(childOut.prompt, 'utf8').equals(baseBuf), '真实子进程重开夹具固定提示仍与基线逐字节相同')
  assert.ok(childOut.prompt.includes(hook))
  assert.ok(childOut.prompt.includes(portrait.summary))
  assert.ok(childOut.prompt.includes(rule.summary))
  // 第 100 次换址后的活读：rev101 → 窗口卡 v100
  assert.equal(childOut.live.found, true)
  assert.equal(childOut.live.id, expectedIds[103], '真实子进程活读目标是第 100 次换址后的窗口卡 v100')
  assert.equal(childOut.live.summary, '窗口卡 v100')
  assert.equal(childOut.live.detail, '第 100 张窗口卡正文（合成夹具）')
  assert.equal(Object.hasOwn(childOut.live, 'resolution'), true)
  assertResolution(childOut.live, { pointerId: created.pointerId, rev: 101, mode: 'live', targetId: expectedIds[103] }, '真实子进程活读 rev101')
  // 钉住历史版本：@1 → v0，@100 → v99
  assert.equal(childOut.pinned1.found, true)
  assert.equal(childOut.pinned1.id, card0.id)
  assert.equal(childOut.pinned1.summary, '窗口卡 v0')
  assertResolution(childOut.pinned1, { pointerId: created.pointerId, rev: 1, mode: 'pinned', targetId: card0.id }, '真实子进程钉住 rev1')
  assert.equal(childOut.pinned100.found, true)
  assert.equal(childOut.pinned100.id, expectedIds[102])
  assert.equal(childOut.pinned100.summary, '窗口卡 v99')
  assertResolution(childOut.pinned100, { pointerId: created.pointerId, rev: 100, mode: 'pinned', targetId: expectedIds[102] }, '真实子进程钉住 rev100')
  // inspect 当前头 = rev101 → v100
  assert.equal(childOut.inspect.ok, true)
  assert.equal(childOut.inspect.pointerId, created.pointerId)
  assert.equal(childOut.inspect.rev, 101)
  assert.equal(childOut.inspect.targetId, expectedIds[103])
  // history 新→旧、固定上限 30：最新 30 条覆盖 rev101..rev72，逐条与第 (rev-1) 次换址对应
  assert.equal(childOut.history.ok, true)
  assert.equal(childOut.history.pointerId, created.pointerId)
  assert.equal(childOut.history.rev, 101)
  assert.equal(childOut.history.items.length, 30, 'history 默认上限 30')
  for (let idx = 0; idx < 30; idx++) {
    const rev = 101 - idx
    const item = childOut.history.items[idx]
    assert.equal(item.rev, rev, 'history 新→旧第 ' + idx + ' 项 rev')
    assert.equal(item.action, 'set')
    assert.equal(item.opId, 'compat-roll-' + (rev - 1), 'rev ' + rev + ' 应来自第 ' + (rev - 1) + ' 次换址')
    assert.equal(item.reason, '窗口第 ' + (rev - 1) + ' 次滚动')
    assert.equal(item.targetId, expectedIds[3 + (rev - 1)], 'rev ' + rev + ' 冻结目标应为窗口卡 v' + (rev - 1))
  }
  // 子进程里旧 UUID 直读与普通召回不被指针污染
  assert.equal(childOut.oldVal.found, true)
  assert.equal(childOut.oldVal.id, expectedIds[103])
  assert.equal(childOut.oldVal.detail, '第 100 张窗口卡正文（合成夹具）')
  assert.equal(Object.hasOwn(childOut.oldVal, 'resolution'), false)
  assert.equal(childOut.memoryHasPointerName, false)
  assert.equal(childOut.memoryHasPointerId, false)
  assert.ok(childOut.recalledCount > 0 && childOut.recalledCount <= 101)
  assert.equal(childOut.recalledAllUuid, true)
  assert.equal(childOut.recalledHasNewest, true)

  // 同进程新实例重载（注意：这不是新进程——只新建 MemoryStore/PointerStore/open 工具，不共享前一实例内存态；
  // 真实独立 OS 子进程的冷重开已在上方断言）
  const coldStore = new MemoryStore(memoryFile)
  await coldStore.load()
  const coldPointer = new PointerStore(memoryFile)
  const coldOpen = makeOpenTool(coldStore, null, coldPointer, [MAINT])
  const coldExec = execFor('compat-same-process-reload-session')
  const coldText = buildSelfText(readCon, coldStore, 2000, budgets)
  assert.ok(Buffer.from(coldText, 'utf8').equals(baseBuf), '同进程新实例重载（非新进程）固定提示仍字节相同')
  const live = await coldOpen.execute({ id: 'ptr:global/window/current' }, coldExec)
  assert.equal(live.found, true)
  assert.equal(live.id, prev.id, '同进程新实例重载读到第 100 次换址后的目标（真实子进程见上）')
  assert.equal(live.summary, '窗口卡 v100')
  assert.equal(live.detail, '第 100 张窗口卡正文（合成夹具）')
  assertResolution(live, { pointerId: created.pointerId, rev: 101, mode: 'live', targetId: prev.id }, '同进程新实例活读 rev101')
  const pinned1 = await coldOpen.execute({ id: 'ptr:global/window/current@1' }, coldExec)
  assert.equal(pinned1.found, true)
  assert.equal(pinned1.id, card0.id)
  assert.equal(pinned1.summary, '窗口卡 v0')
  assertResolution(pinned1, { pointerId: created.pointerId, rev: 1, mode: 'pinned', targetId: card0.id }, '同进程新实例钉住 rev1')
  const pinned100 = await coldOpen.execute({ id: 'ptr:global/window/current@100' }, coldExec)
  assert.equal(pinned100.found, true)
  assert.equal(pinned100.id, expectedIds[3 + 99], '第 100 版对应窗口卡 v99')
  // rev k（k>=1）对应窗口卡 v(k-1)：rev100 → card99 → expectedIds[3+99]
  assertResolution(pinned100, { pointerId: created.pointerId, rev: 100, mode: 'pinned', targetId: expectedIds[102] }, '同进程新实例钉住 rev100')

  // 旧能力不退化：旧 UUID 仍可按原 id 打开；普通召回不返回指针映射/内部 pointerId
  const oldById = await coldOpen.execute({ id: prev.id }, coldExec)
  assert.equal(oldById.found, true)
  assert.equal(oldById.id, prev.id)
  assert.equal(oldById.detail, '第 100 张窗口卡正文（合成夹具）')
  assert.equal(Object.hasOwn(oldById, 'resolution'), false)
  assert.equal(coldStore.memories.has('ptr:global/window/current'), false)
  assert.equal(coldStore.memories.has(created.pointerId), false)
  const recalled = coldStore.recall({ tags: ['window-card'], limit: 200 })
  assert.ok(recalled.length > 0 && recalled.length <= 101, '普通召回只返回命中的记忆卡（有上限），实际 ' + recalled.length)
  assert.ok(recalled.some((r) => r.id === prev.id), '包含最新窗口卡')
  assert.equal(recalled.every((r) => UUID_RE.test(r.id)), true, '普通召回只返回真实记忆 UUID')
  assert.equal(recalled.some((r) => r.id === created.pointerId || r.id === 'ptr:global/window/current'), false)
  assert.equal(recalled.some((r) => String(r.detail).includes('compat-roll')), false, '指针映射不进入普通召回结果')

  // 真实修改一条身份描述（经 MemoryStore.remember + supersedes，持久层变化）：提示字节必须改变
  const revisedSummary = '合成约束（已修订）：身份描述确实更新了措辞，钩子仍为 ' + hook
  const revised = await coldStore.remember({ source: 'autobiography', category: 'identity', tags: ['identity-rule'], summary: revisedSummary, content: '合成自传体行为约束修订记录。', supersedes: [rule.id] })
  assert.equal(revised.identityStatus, 'core')
  assert.equal(revised.inject.injected, true)
  assert.equal(coldStore.memories.get(rule.id).source, 'deprecated')
  const afterReal = buildSelfText(readCon, coldStore, 2000, budgets)
  assert.equal(Buffer.from(afterReal, 'utf8').equals(baseBuf), false, '真实身份描述变化后提示字节必须改变')
  assert.ok(afterReal.includes('身份描述确实更新了措辞'))
  assert.ok(afterReal.includes(hook), '钩子本身没改')
  assert.equal(afterReal.includes(rule.summary), false, '被取代的旧身份条不再注入')
  const afterRealBuf = Buffer.from(afterReal, 'utf8')

  // 反向确认：真实变更之后再滚一次地址（含新写入的窗口卡），提示仍字节不变
  const card101 = await coldStore.remember({ summary: '窗口卡 v101', content: '第 101 张窗口卡正文（合成夹具）', tags: ['window-card'], sessionId: ownerExec })
  const rolled101 = await coldPointer.manage({ action: 'set', id: 'ptr:global/window/current', target: card101.id, expectedRev: 101, opId: 'compat-roll-101', reason: '真实变更后的又一次滚动' }, maintActor, lookupOf(coldStore))
  assert.equal(rolled101.ok, true)
  assert.equal(rolled101.rev, 102)
  const afterRoll = buildSelfText(readCon, coldStore, 2000, budgets)
  assert.ok(Buffer.from(afterRoll, 'utf8').equals(afterRealBuf), '真实变更后仅换址，提示字节仍不变')
  const hotNew = await coldOpen.execute({ id: 'ptr:global/window/current' }, coldExec)
  assert.equal(hotNew.id, card101.id)
  assertResolution(hotNew, { pointerId: created.pointerId, rev: 102, mode: 'live', targetId: card101.id }, '真实变更后活读 rev102')
})

test('T02/回滚：回滚旧目标生成新版本，活读/钉住/历史一致；作废旧目标不可回滚', async (t) => {
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const store = new MemoryStore(memoryFile)
  const cardA = await store.remember({ summary: '回滚卡 A', content: '回滚正文 A', tags: ['rollback'], sessionId: ownerExec })
  const cardB = await store.remember({ summary: '回滚卡 B', content: '回滚正文 B', tags: ['rollback'], sessionId: ownerExec })
  const cardC = await store.remember({ summary: '回滚卡 C', content: '回滚正文 C', tags: ['rollback'], sessionId: ownerExec })
  const pointerStore = new PointerStore(memoryFile)
  const openTool = makeOpenTool(store, null, pointerStore, [MAINT])
  const pointerTool = makePointerTool(store, pointerStore, [MAINT])
  const maintExec = execFor(MAINT)
  const readerExec = execFor(READER)
  const name = 'ptr:global/window/compat-rollback'
  const lookup = lookupOf(store)

  const c = await pointerTool.execute({ action: 'create', id: name, type: 'ref', target: cardA.id, opId: 'compat-rb-c' }, maintExec)
  assert.equal(c.ok, true)
  const s1 = await pointerStore.manage({ action: 'set', id: name, target: cardB.id, expectedRev: 1, opId: 'compat-rb-s1' }, maintActor, lookup)
  assert.equal(s1.ok, true)
  const s2 = await pointerStore.manage({ action: 'set', id: name, target: cardC.id, expectedRev: 2, opId: 'compat-rb-s2' }, maintActor, lookup)
  assert.equal(s2.ok, true)
  const atC = await openTool.execute({ id: name }, readerExec)
  assert.equal(atC.id, cardC.id)
  assertResolution(atC, { pointerId: c.pointerId, rev: 3, mode: 'live', targetId: cardC.id }, '回滚前 rev3')

  // 回滚 = 把仍可用的旧目标 A 重新设为新版本 rev4（不是改写历史）
  const rb = await pointerStore.manage({ action: 'set', id: name, target: cardA.id, expectedRev: 3, opId: 'compat-rb-rollback', reason: '回滚到 A' }, maintActor, lookup)
  assert.equal(rb.ok, true, '回滚应成功: ' + JSON.stringify(rb))
  assert.equal(rb.rev, 4)
  assert.equal(rb.previousTarget, cardC.id)
  assert.equal(rb.targetId, cardA.id)
  assert.equal(rb.pointerId, c.pointerId)

  // 同进程新实例重载验证（非新进程）：活读回到 A；每一版钉住仍是当时映射
  const coldStore = new MemoryStore(memoryFile)
  await coldStore.load()
  const coldPointer = new PointerStore(memoryFile)
  const coldOpen = makeOpenTool(coldStore, null, coldPointer, [MAINT])
  const coldExec = execFor('compat-cold-rollback')
  const live = await coldOpen.execute({ id: name }, coldExec)
  assert.equal(live.found, true)
  assert.equal(live.id, cardA.id, '回滚后活读取 A')
  assert.equal(live.summary, '回滚卡 A')
  assert.equal(live.detail, '回滚正文 A')
  assertResolution(live, { pointerId: c.pointerId, rev: 4, mode: 'live', targetId: cardA.id }, '回滚后活读 rev4')
  for (const [rev, card] of [[1, cardA], [2, cardB], [3, cardC], [4, cardA]]) {
    const pinned = await coldOpen.execute({ id: name + '@' + rev }, coldExec)
    assert.equal(pinned.found, true, '回滚后仍可钉住第 ' + rev + ' 版')
    assert.equal(pinned.id, card.id, '第 ' + rev + ' 版定位当时目标')
    assertResolution(pinned, { pointerId: c.pointerId, rev, mode: 'pinned', targetId: card.id }, '回滚后钉住 rev' + rev)
  }
  // 历史新→旧，4 条完整保留：回滚是追加新版本，不改写旧历史
  const hist = await coldPointer.manage({ action: 'history', id: name, limit: 10 }, maintActor, lookupOf(coldStore))
  assert.equal(hist.ok, true)
  assert.equal(hist.pointerId, c.pointerId)
  assert.equal(hist.rev, 4)
  assert.ok(Array.isArray(hist.items))
  assert.equal(hist.items.length, 4)
  assert.deepEqual(hist.items.map((it) => it.rev), [4, 3, 2, 1])
  assert.deepEqual(hist.items.map((it) => it.action), ['set', 'set', 'set', 'create'])
  assert.deepEqual(hist.items.map((it) => it.targetId), [cardA.id, cardC.id, cardB.id, cardA.id])
  const inspect = await coldPointer.manage({ action: 'inspect', id: name }, maintActor, lookupOf(coldStore))
  assert.equal(inspect.ok, true)
  assert.equal(inspect.rev, 4)
  assert.equal(inspect.targetId, cardA.id)

  // 回滚到已作废旧目标：拒绝，不覆盖当前映射，活读仍停在前一目标
  const oldD = await store.remember({ summary: '将被作废的旧目标 D', content: 'D 正文', tags: ['rollback'], sessionId: ownerExec })
  const cardE = await store.remember({ summary: '现行目标 E', content: 'E 正文', tags: ['rollback'], sessionId: ownerExec })
  const name2 = 'ptr:global/window/compat-rollback-dead'
  const c2 = await pointerTool.execute({ action: 'create', id: name2, type: 'ref', target: oldD.id, opId: 'compat-rb2-c' }, maintExec)
  assert.equal(c2.ok, true)
  const s3 = await pointerStore.manage({ action: 'set', id: name2, target: cardE.id, expectedRev: 1, opId: 'compat-rb2-s' }, maintActor, lookup)
  assert.equal(s3.ok, true)
  await store.deprecate([oldD.id], { reason: 'compat 合成的作废' })
  assert.equal(store.memories.get(oldD.id).source, 'deprecated')
  const badRollback = await pointerStore.manage({ action: 'set', id: name2, target: oldD.id, expectedRev: 2, opId: 'compat-rb2-bad', reason: '试图回滚到作废目标' }, maintActor, lookup)
  assert.equal(badRollback.ok, false, '作废目标不能作为回滚目标重新生效')
  assert.equal(badRollback.code, 'TARGET_DEPRECATED')
  const stillE = await openTool.execute({ id: name2 }, readerExec)
  assert.equal(stillE.found, true)
  assert.equal(stillE.id, cardE.id, '被拒绝的回滚不改变活读目标')
  assertResolution(stillE, { pointerId: c2.pointerId, rev: 2, mode: 'live', targetId: cardE.id }, '拒绝回滚后仍为 rev2→E')
  const inspect2 = await pointerStore.manage({ action: 'inspect', id: name2 }, maintActor, lookup)
  assert.equal(inspect2.ok, true)
  assert.equal(inspect2.rev, 2)
  assert.equal(inspect2.targetId, cardE.id)
  // 拒绝的写入不追加历史
  const hist2 = await pointerStore.manage({ action: 'history', id: name2 }, maintActor, lookup)
  assert.equal(hist2.items.filter((it) => it.action === 'set').length, 1)
  assert.equal(hist2.items.some((it) => it.targetId === oldD.id && it.rev > 1), false, '被拒绝的回滚不得写成历史')
})

test('兼容降级：指针库缺失或损坏时不拖累旧 UUID 读取，也不把损坏库当空库重建', async (t) => {
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const store = new MemoryStore(memoryFile)
  const m = await store.remember({ summary: '旧 UUID 独立可用卡', content: '正文 compat-degrade', tags: ['compat-degrade'] })
  const pointerFile = pointerFileFor(memoryFile)
  const liveId = 'ptr:global/compat/degrade'

  // 1) 指针库文件不存在：resolve 只读不创建，合法 ptr 返回 UNAVAILABLE；旧 UUID 正常
  const absentPointer = new PointerStore(memoryFile)
  const absentOpen = makeOpenTool(store, null, absentPointer, [MAINT])
  const oldVal = await absentOpen.execute({ id: m.id }, execFor(READER))
  assert.equal(oldVal.found, true, '无指针库时旧 UUID 照常读取')
  assert.equal(oldVal.id, m.id)
  assert.equal(oldVal.detail, '正文 compat-degrade')
  assert.equal(Object.hasOwn(oldVal, 'resolution'), false)
  const noDb = await absentOpen.execute({ id: liveId }, execFor(READER))
  assert.equal(noDb.found, false)
  assert.equal(noDb.code, 'UNAVAILABLE', '指针库不存在时合法 ptr 地址为 UNAVAILABLE')
  assert.equal(Object.hasOwn(noDb, 'resolution'), false)
  assert.equal(existsSync(pointerFile), false, 'resolve 不得因读取而创建指针库')
  const absentInspect = await absentPointer.manage({ action: 'inspect', id: liveId }, maintActor, lookupOf(store))
  assert.equal(absentInspect.ok, false)
  assert.equal(absentInspect.code, 'UNAVAILABLE')
  assert.equal(existsSync(pointerFile), false, 'inspect 也不得创建指针库')
  // 无指针库时旧工具构造（pointerStore=null）同样正常
  const pureLegacy = makeOpenTool(store)
  assert.equal((await pureLegacy.execute({ id: m.id }, execFor(READER))).found, true)

  // 2) 先正常创建指针库，再把库文件写坏：旧 UUID 仍可用；ptr 解析与维护一律 STORE_UNAVAILABLE 且不自动重建
  const pointerStore = new PointerStore(memoryFile)
  const created = await pointerStore.manage({ action: 'create', id: liveId, type: 'ref', target: m.id, opId: 'compat-degrade-c' }, maintActor, lookupOf(store))
  assert.equal(created.ok, true)
  assert.ok(existsSync(pointerFile))
  const garbage = 'this is not a sqlite database \u0000 compat-corrupt-fixture'
  await writeFile(pointerFile, garbage, 'utf8')
  const corruptPointer = new PointerStore(memoryFile)
  const corruptOpen = makeOpenTool(store, null, corruptPointer, [MAINT])
  const oldAfterCorrupt = await corruptOpen.execute({ id: m.id }, execFor(READER))
  assert.equal(oldAfterCorrupt.found, true, '指针库损坏时旧 UUID 读取独立可用')
  assert.equal(oldAfterCorrupt.id, m.id)
  assert.equal(oldAfterCorrupt.detail, '正文 compat-degrade')
  assert.equal(Object.hasOwn(oldAfterCorrupt, 'resolution'), false)
  const broken = await corruptOpen.execute({ id: liveId }, execFor(READER))
  assert.equal(broken.found, false, '损坏指针库不得当作未命中或空库')
  assert.equal(broken.code, 'STORE_UNAVAILABLE')
  assert.equal(Object.hasOwn(broken, 'resolution'), false)
  const brokenInspect = await corruptPointer.manage({ action: 'inspect', id: liveId }, maintActor, lookupOf(store))
  assert.equal(brokenInspect.ok, false)
  assert.equal(brokenInspect.code, 'STORE_UNAVAILABLE')
  const brokenSet = await corruptPointer.manage({ action: 'set', id: liveId, target: m.id, expectedRev: 1, opId: 'compat-degrade-s' }, maintActor, lookupOf(store))
  assert.equal(brokenSet.ok, false, '损坏指针库必须停止写')
  assert.equal(brokenSet.code, 'STORE_UNAVAILABLE')
  assert.equal(await readFile(pointerFile, 'utf8'), garbage, '损坏库文件不得被覆盖/当空库重建')
  const oldViaPure = await pureLegacy.execute({ id: m.id }, execFor(READER))
  assert.equal(oldViaPure.found, true)
})
