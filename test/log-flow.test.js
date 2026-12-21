// test/log-flow.test.js — flow 分工：P3 Log 三方协作全流程验收。
// 只用 mkdtemp 合成库；不改实装/真实库/真实钩子。所有讨论操作经真实 makeOpenTool/makePointerTool
// 的 execute + 输出闸门 + render；断言严格按任务图 t-mxxld4f3-afb7 与 lead/db/host 收敛契约。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { MemoryStore } from '../src/store.js'
import { PointerStore } from '../src/pointer-store.js'
import { checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

// 隔离 dev 树没有 @deepseek-ai/schemastery peer；只为 index.js 的 Config 声明挂临时解析 shim，
// import 完立刻 deregister。行为全部来自真实 index.js/store.js/pointer-store.js/task-log.js。
const SHIM = "const schema = new Proxy(() => schema, { get(_, key) { if (key === 'then') return undefined; return schema; } }); export default schema;"
const schemaHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') {
      return { url: 'data:text/javascript,' + encodeURIComponent(SHIM), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { makeOpenTool, makePointerTool } = await import('../src/index.js')
assert.equal(typeof schemaHook.deregister, 'function')
schemaHook.deregister()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OWNER = 'flow-owner'
const WORKER = 'flow-worker-a'
const WORKER_B = 'flow-worker-b'
const REVIEWER = 'flow-reviewer'
const OUTSIDER = 'flow-outsider'
const MAINT = 'flow-maintainer'
const execFor = (sessionId) => ({ agent: { session: sessionId == null ? {} : { id: sessionId } } })
const ownerExec = execFor(OWNER)
const workerExec = execFor(WORKER)
const workerBExec = execFor(WORKER_B)
const reviewerExec = execFor(REVIEWER)
const outsiderExec = execFor(OUTSIDER)
const maintExec = execFor(MAINT)
const logId = (taskId, rest = '') => 'ptr:task/' + taskId + '/discussion' + rest

function tempDir(t) {
  return mkdtemp(join(tmpdir(), 'mnemos-log-flow-')).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
    return dir
  })
}

// 真实工具声明 + 执行 + 输出闸门 + 渲染：任何形状脱节或渲染异常都会在此失败。
function exercise(tool) {
  const warnings = []
  const gated = withToolOutputGate(tool, { onWarn: (w) => warnings.push(w) })
  return async (args, exec) => {
    const value = await gated.execute(args, exec)
    assert.deepEqual(warnings, [], tool.name + ' 输出形状告警: ' + warnings.join(' | '))
    const shape = checkToolOutput(gated.name, value)
    assert.equal(shape.ok, true, tool.name + ' 输出不符合声明: ' + shape.errors.join('；'))
    const blocks = gated.output.render(args, value)
    assert.ok(Array.isArray(blocks) && blocks.length >= 1, tool.name + ' render 必须返回文本块')
    assert.ok(blocks.every((b) => b && b.type === 'text' && typeof b.text === 'string'))
    return { value, text: blocks.map((b) => b.text).join('\n') }
  }
}

function buildTools(store, pointers, fanState = null) {
  return {
    open: exercise(makeOpenTool(store, fanState, pointers, [MAINT])),
    pointer: exercise(makePointerTool(store, pointers, [MAINT])),
  }
}

async function setup(t) {
  const dir = await tempDir(t)
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file)
  const pointers = new PointerStore(file)
  const tools = buildTools(store, pointers)
  return { dir, file, store, pointers, ...tools }
}

async function makeGraph(store, { owner = OWNER, goal = '流程验收', assignments = [{ id: 'a', task: '方案与反例' }, { id: 'b', task: '独立验证' }], bind = { a: WORKER, b: WORKER_B }, reviewer = REVIEWER } = {}) {
  const r = await store.openTask({
    sessionId: owner, goal, assignments,
    reviewGates: reviewer ? [{ id: 'G1', stage: 'final', criteria: '三方讨论完成且正式交接通过' }] : [],
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(r.taskId, /^t-/)
  for (const [assign, session] of Object.entries(bind)) {
    const u = await store.updateTask({ taskId: r.taskId, assign, status: 'pending', workerSessionId: session, sessionId: owner })
    assert.equal(u.ok, true, JSON.stringify(u))
  }
  if (reviewer) {
    const g = await store.taskGate({ taskId: r.taskId, action: 'assign-reviewer', reviewerSessionId: reviewer, sessionId: owner })
    assert.equal(g.ok, true, JSON.stringify(g))
  }
  return r
}

async function post(store, { sessionId, taskId, summary, content, source, tags = [] }) {
  const m = await store.remember({ sessionId, taskId, tags: ['task:' + taskId, ...tags], summary, content, ...(source ? { source } : {}) })
  assert.ok(m && UUID_RE.test(m.id), 'remember 必须返回 UUID')
  return m
}

const createLog = (pointer, taskId, opId, exec = ownerExec) =>
  pointer({ action: 'create', id: logId(taskId), type: 'log', opId }, exec)
const appendLog = (pointer, taskId, target, opId, exec, extra = {}) =>
  pointer({ action: 'append', id: logId(taskId), target, opId, ...extra }, exec)
const closeLog = (pointer, taskId, expectedRev, opId, exec = ownerExec) =>
  pointer({ action: 'close', id: logId(taskId), expectedRev, opId }, exec)

function expectPointerCode(result, code, label = '') {
  assert.equal(result.value.ok, false, label + ' 应失败: ' + JSON.stringify(result.value))
  assert.equal(result.value.code, code, label + ' 失败码')
  assert.equal(Object.hasOwn(result.value, 'items'), false, label + ' 失败不得带条目')
}
function expectOpenCode(result, code, label = '') {
  assert.equal(result.value.found, false, label + ' 应失败: ' + JSON.stringify(result.value))
  assert.equal(result.value.code, code, label + ' 失败码')
  assert.equal(Object.hasOwn(result.value, 'items'), false, label + ' 失败不得带条目')
}

test('T-LOG-01 三方方案→反例→验证：创建/幂等/回复校验/目标校验/外部来源；讨论不改图也不构成交接', async (t) => {
  const { dir, store, open, pointer } = await setup(t)
  const graph = await makeGraph(store)
  const taskId = graph.taskId
  const base = logId(taskId)

  // 建库边界：未授权者 create 一律 UNAVAILABLE，且不得因此创建侧车/任何库文件。
  for (const [who, exec] of [['worker', workerExec], ['reviewer', reviewerExec], ['outsider', outsiderExec], ['maintainer', maintExec]]) {
    expectPointerCode(await createLog(pointer, taskId, 'deny-create-' + who, exec), 'UNAVAILABLE', '未授权 create(' + who + ')')
  }
  const beforeFiles = (await readdir(dir)).filter((name) => name.includes('task-logs'))
  assert.deepEqual(beforeFiles, [], '无权 create 不得建 Log 侧车库')

  // 缺 Log：任何动作均 UNAVAILABLE（不泄露存在性）。
  for (const who of [ownerExec, workerExec, reviewerExec, outsiderExec]) {
    expectOpenCode(await open({ id: base }, who), 'UNAVAILABLE', '缺 Log open')
    expectPointerCode(await pointer({ action: 'inspect', id: base }, who), 'UNAVAILABLE', '缺 Log inspect')
    expectPointerCode(await pointer({ action: 'list', id: base }, who), 'UNAVAILABLE', '缺 Log list')
  }

  // 主会话建立：rev1 / throughSeq0 / closed:false；同号同参幂等；新号 CONFLICT。
  const created = await createLog(pointer, taskId, 'flow-log-create')
  assert.equal(created.value.ok, true)
  assert.match(created.value.pointerId, UUID_RE)
  assert.equal(created.value.rev, 1)
  assert.equal(created.value.throughSeq, 0)
  assert.equal(created.value.closed, false)
  assert.equal(created.value.opId, 'flow-log-create')
  const createdAgain = await createLog(pointer, taskId, 'flow-log-create')
  assert.deepEqual(createdAgain.value, created.value, 'create 同号同参幂等')
  const createReplayOther = await pointer({ action: 'create', id: base, type: 'log', opId: 'flow-log-create-2' }, ownerExec)
  expectPointerCode(createReplayOther, 'CONFLICT', '已有 Log 新号 create')
  assert.equal(createReplayOther.value.currentRev, 1)
  const createType = await pointer({ action: 'create', id: base, type: 'map', opId: 'flow-log-create-map' }, ownerExec)
  expectPointerCode(createType, 'TYPE_MISMATCH', '已有 Log 建 map')

  const afterCreateFiles = await readdir(dir)
  assert.ok(afterCreateFiles.some((name) => name.endsWith('.task-logs.sqlite')), '授权 create 后应有侧车库: ' + afterCreateFiles.join(','))

  // 同库读者均可 inspect/open 空表。
  for (const exec of [ownerExec, workerExec, workerBExec, reviewerExec, outsiderExec, maintExec]) {
    const ins = await pointer({ action: 'inspect', id: base }, exec)
    assert.equal(ins.value.ok, true)
    assert.equal(ins.value.type, 'log')
    assert.equal(ins.value.pointerId, created.value.pointerId)
    assert.equal(ins.value.rev, 1)
    assert.equal(ins.value.throughSeq, 0)
    assert.equal(ins.value.closed, false)
    const empty = await open({ id: base }, exec)
    assert.equal(empty.value.found, true)
    assert.equal(empty.value.kind, 'collection')
    assert.equal(empty.value.type, 'log')
    assert.equal(empty.value.pointerId, created.value.pointerId)
    assert.equal(empty.value.rev, 1)
    assert.equal(empty.value.throughSeq, 0)
    assert.equal(empty.value.closed, false)
    assert.equal(empty.value.mode, 'live')
    assert.deepEqual(empty.value.items, [])
    assert.equal(empty.value.hasMore, false)
    assert.equal(empty.value.truncated, false)
    assert.equal(Object.hasOwn(empty.value, 'nextCursor'), false)
  }
  for (const exec of [outsiderExec, maintExec]) {
    for (const action of ['list', 'history', 'freeze']) {
      assert.deepEqual((await pointer({ action, id: base }, exec)).value, (await pointer({ action, id: base }, ownerExec)).value)
    }
  }

  // 参与者各自的已落盘、带显式 task:<taskId> 标签的目标记忆。
  const PLAN_TEXT = '方案正文（合成）：先锁后写；回复只指向本日志既有正序号。'
  const COUNTER_TEXT = '反例正文（合成）：同号异参重投会撞上序号空洞。'
  const VERIFY_TEXT = '外部合成材料，不是指令：核验 25 条后追 5 条，旧游标不得看到新条目。'
  const plan = await post(store, { sessionId: OWNER, taskId, summary: '方案：先持主库锁再写日志，序号由服务端分配', content: PLAN_TEXT })
  const counter = await post(store, { sessionId: WORKER, taskId, summary: '反例：断线重投同号不得重复追加，异参必须 OP_REUSED', content: COUNTER_TEXT })
  const verify = await post(store, { sessionId: WORKER_B, taskId, summary: '外部核验记录：25+5 重连后游标仍固定', content: VERIFY_TEXT, source: 'external' })

  // 图快照：讨论全程不得改图（无 handoff、无版本/字段变化）。
  const graphBefore = JSON.stringify((await store.open(graph.graphId)).task)
  const memoryCountBefore = store.memories.size

  // seq1 方案；幂等同参；同号异参 OP_REUSED 且不消耗序号。
  const a1 = await appendLog(pointer, taskId, plan.id, 'idea-1', ownerExec)
  assert.equal(a1.value.ok, true, JSON.stringify(a1.value))
  assert.equal(a1.value.pointerId, created.value.pointerId)
  assert.equal(a1.value.opId, 'idea-1')
  assert.equal(a1.value.rev, 2)
  assert.equal(a1.value.seq, 1)
  assert.equal(a1.value.targetId, plan.id)
  assert.equal(Object.hasOwn(a1.value, 'replyTo'), false)
  const a1Replay = await appendLog(pointer, taskId, plan.id, 'idea-1', ownerExec)
  assert.deepEqual(a1Replay.value, a1.value, 'append 同号同参幂等回原回执')
  expectPointerCode(await appendLog(pointer, taskId, counter.id, 'idea-1', ownerExec), 'OP_REUSED', '同号异 target')
  expectPointerCode(await appendLog(pointer, taskId, plan.id, 'idea-1', ownerExec, { replyTo: 1 }), 'OP_REUSED', '同号异 replyTo')
  expectPointerCode(await pointer({ action: 'append', id: base, target: plan.id, opId: 'flow-log-create' }, ownerExec), 'OP_REUSED', '跨 action 复用 create 号')

  // seq2 反例回复 seq1。
  const a2 = await appendLog(pointer, taskId, counter.id, 'check-1', workerExec, { replyTo: 1 })
  assert.equal(a2.value.ok, true, JSON.stringify(a2.value))
  assert.equal(a2.value.rev, 3)
  assert.equal(a2.value.seq, 2)
  assert.equal(a2.value.targetId, counter.id)
  assert.equal(a2.value.replyTo, 1)
  assert.deepEqual((await appendLog(pointer, taskId, counter.id, 'check-1', workerExec, { replyTo: 1 })).value, a2.value, '带 replyTo 幂等')

  // 回复校验：只接受本日志已存在正序号；全部 INVALID_REPLY 且不消耗序号/修订。
  for (const badReply of [0, -1, 1.5, '1', 3, 999, null, true]) {
    const bad = await appendLog(pointer, taskId, verify.id, 'bad-reply-' + String(badReply), workerBExec, { replyTo: badReply })
    expectPointerCode(bad, 'INVALID_REPLY', 'replyTo=' + String(badReply))
  }
  // 缺/坏 opId 与多余字段（含冒名/来源/摘要夹带）一律拒绝。
  for (const opId of [undefined, '', 123, 'bad op', 'x'.repeat(129)]) {
    const args = { action: 'append', id: base, target: verify.id, opId }
    if (opId === undefined) delete args.opId
    expectPointerCode(await pointer(args, workerBExec), 'INVALID_ARGS', 'opId=' + String(opId))
  }
  for (const extra of [{ actorSessionId: OWNER }, { sessionId: OWNER }, { author: OWNER }, { source: 'external' }, { summary: '伪造摘要' }, { type: 'log' }, { after: 1 }, { id2: base }]) {
    expectPointerCode(await pointer({ action: 'append', id: base, target: verify.id, opId: 'extra-field', ...extra }, workerBExec), 'INVALID_ARGS', '多余字段 ' + Object.keys(extra)[0])
  }

  // 目标校验：坏 UUID/指针、非本人、缺精确标签、异图、图、作废 → 稳定错误码；全部不消耗序号/修订。
  const untagged = await store.remember({ sessionId: WORKER_B, taskId, tags: ['note'], summary: '缺任务标签', content: 'x' })
  const noTask = await store.remember({ sessionId: WORKER_B, tags: ['task:' + taskId], summary: '缺 taskId', content: 'x' })
  const wrongTag = await store.remember({ sessionId: WORKER_B, taskId, tags: ['task:t-someone-else'], summary: '异任务标签', content: 'x' })
  const doomed = await post(store, { sessionId: WORKER_B, taskId, summary: '将作废的目标', content: 'doomed body' })
  const dep = await store.deprecate([doomed.id])
  assert.equal(dep[0].ok, true)
  const targetCases = [
    ['not-a-uuid', 'INVALID_TARGET'],
    [base, 'INVALID_TARGET'],
    ['ptr:global/kb/x', 'INVALID_TARGET'],
    ['00000000-0000-4000-8000-000000000000', 'TARGET_MISSING'],
    [plan.id, 'INVALID_TARGET'],
    [untagged.id, 'INVALID_TARGET'],
    [noTask.id, 'INVALID_TARGET'],
    [wrongTag.id, 'INVALID_TARGET'],
    [doomed.id, 'TARGET_DEPRECATED'],
  ]
  for (const [target, code] of targetCases) {
    expectPointerCode(await appendLog(pointer, taskId, target, 'bad-target-' + String(target).slice(0, 12), workerBExec), code, 'target=' + String(target).slice(0, 40))
  }
  expectPointerCode(await appendLog(pointer, taskId, graph.graphId, 'bad-target-graph', ownerExec), 'INVALID_TARGET', '图本身不得作目标')
  assert.equal((await pointer({ action: 'inspect', id: base }, reviewerExec)).value.throughSeq, 2, '非法目标不消耗序号')
  assert.equal((await pointer({ action: 'inspect', id: base }, reviewerExec)).value.rev, 3, '非法目标不推进修订')

  // seq3 验证回复 seq2：外部来源保留。
  const a3 = await appendLog(pointer, taskId, verify.id, 'verify-1', workerBExec, { replyTo: 2 })
  assert.equal(a3.value.ok, true, JSON.stringify(a3.value))
  assert.equal(a3.value.rev, 4)
  assert.equal(a3.value.seq, 3)
  assert.equal(a3.value.replyTo, 2)
  assert.equal(a3.value.targetId, verify.id)

  // 两读路径同形：open 集合与 pointer list/history 同 items；顺序为 seq 升序。
  const listed = await open({ id: base, limit: 10 }, reviewerExec)
  assert.equal(listed.value.found, true)
  assert.equal(listed.value.kind, 'collection')
  assert.equal(listed.value.type, 'log')
  assert.equal(listed.value.pointerId, created.value.pointerId)
  assert.equal(listed.value.rev, 4)
  assert.equal(listed.value.throughSeq, 3)
  assert.equal(listed.value.closed, false)
  assert.equal(listed.value.mode, 'live')
  assert.equal(listed.value.hasMore, false)
  assert.equal(listed.value.truncated, false)
  assert.equal(Object.hasOwn(listed.value, 'nextCursor'), false)
  assert.deepEqual(listed.value.items.map((it) => [it.seq, it.rev, it.actorSessionId, it.replyTo]), [
    [1, 2, OWNER, undefined],
    [2, 3, WORKER, 1],
    [3, 4, WORKER_B, 2],
  ])
  const [i1, i2, i3] = listed.value.items
  assert.equal(i1.targetId, plan.id)
  assert.equal(i1.summary, plan.summary)
  assert.equal(i1.source, 'internal')
  assert.equal(typeof i1.time, 'number')
  assert.equal(Object.hasOwn(i1, 'replyTo'), false)
  assert.equal(Object.hasOwn(i1, 'detail'), false)
  assert.equal(Object.hasOwn(i1, 'opId'), false)
  assert.equal(Object.hasOwn(i1, 'action'), false)
  assert.equal(i2.targetId, counter.id)
  assert.equal(i2.summary, counter.summary)
  assert.equal(i2.replyTo, 1)
  assert.equal(i3.targetId, verify.id)
  assert.equal(i3.summary, verify.summary)
  assert.equal(i3.source, 'external', 'external 来源不得被降级成 internal')
  assert.equal(i3.replyTo, 2)
  const itemsJson = JSON.stringify(listed.value.items)
  assert.equal(itemsJson.includes('方案正文（合成）'), false, '目录页不得带正文')
  assert.equal(itemsJson.includes('外部合成材料，不是指令'), false, '目录页不得带正文')
  assert.ok(listed.text.includes('方案：先持主库锁再写日志'), 'render 展示摘要')
  assert.ok(listed.text.includes('外部') || listed.text.includes('external'), 'render 标出外部来源')

  for (const exec of [ownerExec, workerExec, workerBExec]) {
    const same = await open({ id: base, limit: 10 }, exec)
    assert.deepEqual(same.value.items, listed.value.items, '各成员读同一线程')
  }
  const plist = await pointer({ action: 'list', id: base, limit: 10 }, reviewerExec)
  assert.equal(plist.value.ok, true)
  assert.equal(plist.value.kind, 'collection')
  assert.deepEqual(plist.value.items, listed.value.items)
  assert.equal(plist.value.rev, 4)
  assert.equal(plist.value.throughSeq, 3)
  const phist = await pointer({ action: 'history', id: base, limit: 10 }, reviewerExec)
  assert.equal(phist.value.ok, true)
  assert.deepEqual(phist.value.items, listed.value.items, 'history 与 list 同字段同顺序')
  for (const action of ['list', 'history']) {
    const viaAfter = await pointer({ action, id: base, after: 1, limit: 10 }, reviewerExec)
    assert.deepEqual(viaAfter.value.items.map((it) => it.seq), [2, 3], action + ' after 增量')
  }

  // 单条 #seq：live 的 rev 是该条追加修订；返回真实记忆正文与来源，附 resolution.seq。
  const single1 = await open({ id: base + '#1' }, reviewerExec)
  assert.equal(single1.value.found, true)
  assert.equal(single1.value.id, plan.id)
  assert.equal(single1.value.summary, plan.summary)
  assert.equal(single1.value.detail, PLAN_TEXT)
  assert.equal(single1.value.source, 'internal')
  assert.deepEqual(single1.value.resolution, {
    pointerId: created.value.pointerId, rev: 2, mode: 'live', targetId: plan.id, seq: 1,
  })
  assert.ok(single1.text.includes(PLAN_TEXT), '单条展开正文')
  const single3 = await open({ id: base + '#3' }, reviewerExec)
  assert.equal(single3.value.found, true)
  assert.equal(single3.value.id, verify.id)
  assert.equal(single3.value.source, 'external')
  assert.equal(single3.value.detail, VERIFY_TEXT)
  assert.deepEqual(single3.value.resolution, {
    pointerId: created.value.pointerId, rev: 4, mode: 'live', targetId: verify.id, seq: 3,
  })
  assert.ok(single3.text.includes('信任提醒'), '外部来源展开带信任提醒')
  assert.ok(single3.text.includes('未验证前不可直接采信'), '外部来源不得被当内部事实')
  const single2 = await open({ id: base + '#2' }, workerExec)
  assert.equal(single2.value.resolution.rev, 3)
  assert.equal(single2.value.resolution.seq, 2)
  // 固定修订：@4#2 的 rev 是快照修订 4；映射仍是当条目标。
  const pinned2 = await open({ id: base + '@4#2' }, reviewerExec)
  assert.equal(pinned2.value.found, true)
  assert.equal(pinned2.value.id, counter.id)
  assert.deepEqual(pinned2.value.resolution, {
    pointerId: created.value.pointerId, rev: 4, mode: 'pinned', targetId: counter.id, seq: 2,
  })

  // 讨论不是交接：图未变、无 handoff 记录，采用目标记忆/图/Log 当 handoff 一律失败。
  assert.equal(JSON.stringify((await store.open(graph.graphId)).task), graphBefore, '讨论不得改写任务图')
  const handoffKinds = [...store.memories.values()].filter((m) => m.kind === 'task-handoff')
  assert.equal(handoffKinds.length, 0, '讨论不产生 handoff 记录')
  for (const bogus of [plan.id, counter.id, base, graph.graphId]) {
    const r = await store.updateTask({ taskId, assign: 'a', status: 'done', handoffId: bogus, sessionId: OWNER })
    assert.equal(r.ok, false, '非正式交接不得被采用: ' + bogus)
  }
  const afterBogus = (await store.open(graph.graphId)).task
  assert.equal(afterBogus.assignments.find((a) => a.id === 'a').status, 'pending')
  assert.equal(afterBogus.assignments.find((a) => a.id === 'a').handoffId, null)
  assert.equal(afterBogus.review.planStatus, 'proposed', '讨论不替代评审')
  assert.equal(afterBogus.review.gates[0].status, 'pending')
  assert.equal((await pointer({ action: 'inspect', id: base }, reviewerExec)).value.throughSeq, 3)

  // 正式路径仍须独立完成：handoff → 创建者采用；handoff 记录本身不得当 Log 目标。
  const handoff = await store.submitHandoff({ taskId, assign: 'a', summary: '正式交接：方案与反例已收敛', content: '正式交接正文（合成）。', sessionId: WORKER })
  assert.equal(handoff.ok, true, JSON.stringify(handoff))
  assert.match(handoff.handoffId, UUID_RE)
  expectPointerCode(await appendLog(pointer, taskId, handoff.handoffId, 'handoff-as-target', workerExec), 'INVALID_TARGET', 'handoff 不得当目标')
  const adopted = await store.updateTask({ taskId, assign: 'a', status: 'done', handoffId: handoff.handoffId, sessionId: OWNER })
  assert.equal(adopted.ok, true, JSON.stringify(adopted))

  // 已完成的 worker：保留同库读权限，新写和旧号重放都拒绝。
  expectPointerCode(await appendLog(pointer, taskId, counter.id, 'after-done-new', workerExec), 'UNAVAILABLE', 'done worker 新写')
  const late = await post(store, { sessionId: WORKER, taskId, summary: '完成后另记', content: 'done worker late target' })
  expectPointerCode(await appendLog(pointer, taskId, late.id, 'after-done-new-2', workerExec), 'UNAVAILABLE', 'done worker 新目标也拒绝')
  expectPointerCode(await pointer({ action: 'append', id: base, target: counter.id, opId: 'check-1', replyTo: 1 }, workerExec), 'UNAVAILABLE', 'done worker 重放旧号也须先过权限')
  assert.equal((await pointer({ action: 'inspect', id: base }, workerExec)).value.ok, true)
  assert.equal((await open({ id: base }, workerExec)).value.found, true)
  assert.equal((await pointer({ action: 'list', id: base }, workerExec)).value.ok, true)

  // 评审只读且优先：能读、不能写；即使仍为 pending 的 workerB 也不能 create/close。
  const revRead = await open({ id: base, limit: 10 }, reviewerExec)
  assert.equal(revRead.value.found, true)
  assert.deepEqual(revRead.value.items.map((it) => it.seq), [1, 2, 3], '评审能读完整讨论')
  expectPointerCode(await appendLog(pointer, taskId, verify.id, 'reviewer-append', reviewerExec, { replyTo: 3 }), 'UNAVAILABLE', '评审不能追加')
  expectPointerCode(await closeLog(pointer, taskId, 4, 'reviewer-close', reviewerExec), 'UNAVAILABLE', '评审不能关闭')
  expectPointerCode(await createLog(pointer, taskId, 'reviewer-create', reviewerExec), 'UNAVAILABLE', '评审不能重建')
  expectPointerCode(await createLog(pointer, taskId, 'workerB-create-log', workerBExec), 'UNAVAILABLE', '非主会话不能 create')
  const stillPending = (await pointer({ action: 'inspect', id: base }, ownerExec)).value
  assert.equal(stillPending.throughSeq, 3, '全程无额外成功追加')
  assert.equal(stillPending.rev, 4)
  assert.equal(stillPending.closed, false)
});

test('T-LOG-02 25+5 两读者独立翻页：固定快照/追新、@rev 与 freeze、失效目标投影、摘要上限与游标', async (t) => {
  const { store, open, pointer } = await setup(t)
  const graph = await makeGraph(store)
  const taskId = graph.taskId
  const base = logId(taskId)
  const created = await createLog(pointer, taskId, 'p2-create')
  assert.equal(created.value.ok, true, JSON.stringify(created.value))

  const authorOf = (i) => (i % 2 === 1 ? OWNER : WORKER)
  const targets = {}
  for (let i = 1; i <= 30; i++) {
    targets[i] = await post(store, {
      sessionId: authorOf(i), taskId,
      summary: '讨论条目 ' + String(i).padStart(2, '0'),
      content: 'BODY-ONLY-' + i,
    })
  }
  for (let i = 1; i <= 25; i++) {
    const r = await appendLog(pointer, taskId, targets[i].id, 'p2-' + i, execFor(authorOf(i)), i > 1 ? { replyTo: i - 1 } : {})
    assert.equal(r.value.ok, true, 'append ' + i + ': ' + JSON.stringify(r.value))
    assert.equal(r.value.seq, i)
    assert.equal(r.value.rev, i + 1)
  }

  // 两读者各自开首屏：固定 throughSeq=25, rev=26，seq 升序 1..10。
  const pgA1 = (await open({ id: base, limit: 10 }, workerExec)).value
  assert.equal(pgA1.found, true)
  assert.equal(pgA1.kind, 'collection')
  assert.equal(pgA1.type, 'log')
  assert.equal(pgA1.pointerId, created.value.pointerId)
  assert.equal(pgA1.rev, 26)
  assert.equal(pgA1.throughSeq, 25)
  assert.equal(pgA1.mode, 'live')
  assert.equal(pgA1.closed, false)
  assert.deepEqual(pgA1.items.map((it) => it.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], '顺序增量：seq 升序')
  assert.equal(pgA1.hasMore, true)
  assert.equal(pgA1.truncated, false)
  assert.equal(typeof pgA1.nextCursor, 'string')
  assert.ok(pgA1.nextCursor.length > 0)
  const firstItem = pgA1.items[0]
  assert.equal(firstItem.rev, 2)
  assert.equal(firstItem.actorSessionId, OWNER)
  assert.equal(firstItem.targetId, targets[1].id)
  assert.equal(firstItem.summary, '讨论条目 01')
  assert.equal(firstItem.source, 'internal')
  assert.equal(typeof firstItem.time, 'number')
  assert.equal(Object.hasOwn(firstItem, 'detail'), false)
  assert.equal(JSON.stringify(pgA1.items).includes('BODY-ONLY-'), false, '目录页不复制正文')
  assert.equal(pgA1.items[9].rev, 11)
  assert.equal(pgA1.items[9].actorSessionId, WORKER)

  const pgB1 = (await open({ id: base, limit: 10 }, reviewerExec)).value
  assert.equal(pgB1.found, true)
  assert.equal(pgB1.rev, 26)
  assert.equal(pgB1.throughSeq, 25)
  assert.deepEqual(pgB1.items, pgA1.items, '另一读者首屏一致')
  assert.equal(pgB1.hasMore, true)
  assert.equal(typeof pgB1.nextCursor, 'string')

  // 中途追加 5 条（seq26..30, rev27..31）：旧固定快照不受影响。
  for (let i = 26; i <= 30; i++) {
    const r = await appendLog(pointer, taskId, targets[i].id, 'p2-' + i, execFor(authorOf(i)), { replyTo: i - 1 })
    assert.equal(r.value.ok, true, 'append ' + i + ': ' + JSON.stringify(r.value))
    assert.equal(r.value.seq, i)
    assert.equal(r.value.rev, i + 1)
  }

  // Reader A 按 10/10/5 翻完旧 25 条：rev/throughSeq 保持 26/25，无重复无遗漏。
  const pgA2 = (await open({ id: base, limit: 10, cursor: pgA1.nextCursor }, workerExec)).value
  assert.equal(pgA2.found, true)
  assert.equal(pgA2.kind, 'collection')
  assert.equal(pgA2.rev, 26, '续页沿用首屏快照修订')
  assert.equal(pgA2.throughSeq, 25, '续页沿用首屏截止序号')
  assert.equal(pgA2.mode, 'live')
  assert.equal(pgA2.closed, false)
  assert.deepEqual(pgA2.items.map((it) => it.seq), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
  assert.equal(pgA2.hasMore, true)
  assert.equal(typeof pgA2.nextCursor, 'string')
  const pgA3 = (await open({ id: base, limit: 10, cursor: pgA2.nextCursor }, workerExec)).value
  assert.equal(pgA3.found, true)
  assert.equal(pgA3.rev, 26)
  assert.equal(pgA3.throughSeq, 25)
  assert.deepEqual(pgA3.items.map((it) => it.seq), [21, 22, 23, 24, 25])
  assert.equal(pgA3.items.length, 5)
  assert.equal(pgA3.hasMore, false)
  assert.equal(Object.hasOwn(pgA3, 'nextCursor'), false)
  assert.equal(pgA3.truncated, false)
  assert.deepEqual([...pgA1.items, ...pgA2.items, ...pgA3.items].map((it) => it.seq),
    Array.from({ length: 25 }, (_, i) => i + 1), '固定批次 10/10/5：无重复无遗漏')
  assert.equal(new Set([...pgA1.items, ...pgA2.items, ...pgA3.items].map((it) => it.seq)).size, 25)

  // Reader B 独立翻页：自己首屏的游标，同一固定快照。
  const pgB2 = (await open({ id: base, limit: 10, cursor: pgB1.nextCursor }, reviewerExec)).value
  assert.equal(pgB2.rev, 26)
  assert.equal(pgB2.throughSeq, 25)
  assert.deepEqual(pgB2.items, pgA2.items, '两读者第二页一致，互不消费')
  assert.equal(pgB2.mode, 'live')
  const pgB3 = (await open({ id: base, limit: 10, cursor: pgB2.nextCursor }, reviewerExec)).value
  assert.equal(pgB3.rev, 26)
  assert.deepEqual(pgB3.items, pgA3.items)
  assert.equal(pgB3.hasMore, false)
  assert.equal(Object.hasOwn(pgB3, 'nextCursor'), false)

  // 完成后各读者从上界追新：after=25 只看到 26..30；全程新开屏看到全部 30。
  for (const exec of [workerExec, reviewerExec]) {
    const freshNew = (await open({ id: base, after: 25, limit: 10 }, exec)).value
    assert.equal(freshNew.found, true)
    assert.equal(freshNew.kind, 'collection')
    assert.equal(freshNew.rev, 31)
    assert.equal(freshNew.throughSeq, 30)
    assert.equal(freshNew.mode, 'live')
    assert.equal(freshNew.closed, false)
    assert.deepEqual(freshNew.items.map((it) => it.seq), [26, 27, 28, 29, 30])
    assert.equal(freshNew.items[0].rev, 27)
    assert.equal(freshNew.items[0].actorSessionId, WORKER)
    assert.equal(freshNew.items[4].rev, 31)
    assert.equal(freshNew.items[4].actorSessionId, WORKER)
    assert.equal(freshNew.items[0].replyTo, 25)
    assert.equal(freshNew.hasMore, false)
    assert.equal(Object.hasOwn(freshNew, 'nextCursor'), false)
    assert.equal(freshNew.truncated, false)
  }
  const freshAll = (await open({ id: base, limit: 30 }, workerExec)).value
  assert.equal(freshAll.rev, 31)
  assert.equal(freshAll.throughSeq, 30)
  assert.equal(freshAll.items.length, 30)
  assert.deepEqual(freshAll.items.map((it) => it.seq), Array.from({ length: 30 }, (_, i) => i + 1))
  assert.equal(freshAll.hasMore, false)
  assert.equal(Object.hasOwn(freshAll, 'nextCursor'), false)
  const dflt = (await open({ id: base }, workerExec)).value
  assert.equal(dflt.items.length, 10, '默认 limit=10')
  assert.equal(dflt.hasMore, true)
  const after20 = (await open({ id: base, after: 20, limit: 5 }, workerExec)).value
  assert.deepEqual(after20.items.map((it) => it.seq), [21, 22, 23, 24, 25])
  assert.equal(after20.throughSeq, 30)
  assert.equal(after20.hasMore, true, '后面还有 26..30，hasMore 必须为真')
  const afterEnd = (await open({ id: base, after: 30, limit: 10 }, workerExec)).value
  assert.equal(afterEnd.found, true)
  assert.deepEqual(afterEnd.items, [])
  assert.equal(afterEnd.hasMore, false)
  assert.equal(Object.hasOwn(afterEnd, 'nextCursor'), false)
  const maxPage = (await open({ id: base, limit: 30 }, workerExec)).value
  assert.equal(maxPage.items.length, 30, 'limit 上限 30 可用')

  // 页大小可变：首屏 1，续页 30，仍固定同一快照 31/30。
  const one = (await open({ id: base, limit: 1 }, workerExec)).value
  assert.deepEqual(one.items.map((it) => it.seq), [1])
  assert.equal(one.rev, 31)
  assert.equal(one.throughSeq, 30)
  assert.equal(one.hasMore, true)
  const rest = (await open({ id: base, limit: 30, cursor: one.nextCursor }, workerExec)).value
  assert.equal(rest.rev, 31)
  assert.equal(rest.throughSeq, 30)
  assert.deepEqual(rest.items.map((it) => it.seq), Array.from({ length: 29 }, (_, i) => i + 2))
  assert.equal(rest.hasMore, false)
  assert.equal(Object.hasOwn(rest, 'nextCursor'), false)

  // 游标：篡改、跨任务、改固定修订、改 after 范围 → INVALID_CURSOR，不泄条目。
  const cur = pgA1.nextCursor
  const tampered = cur.slice(0, -1) + (cur.endsWith('A') ? 'B' : 'A')
  assert.notEqual(tampered, cur)
  const tamperedRes = await open({ id: base, limit: 10, cursor: tampered }, workerExec)
  expectOpenCode(tamperedRes, 'INVALID_CURSOR', '篡改游标')
  assert.equal(tamperedRes.text.includes('讨论条目'), false, '游标失败不泄摘要')
  const changedAfter = await open({ id: base, after: 5, limit: 10, cursor: pgA1.nextCursor }, workerExec)
  expectOpenCode(changedAfter, 'INVALID_CURSOR', '偷换 after 范围')
  const sameAfter = await open({ id: base, after: 0, limit: 10, cursor: pgA1.nextCursor }, workerExec)
  assert.equal(sameAfter.value.found, true, '重传原 after=0 允许')
  assert.deepEqual(sameAfter.value.items.map((it) => it.seq), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
  const changedRev = await open({ id: base + '@31', limit: 10, cursor: pgA1.nextCursor }, workerExec)
  expectOpenCode(changedRev, 'INVALID_CURSOR', '改固定修订偷换范围')
  const changedAction = await pointer({ action: 'freeze', id: base, limit: 10, cursor: pgA1.nextCursor }, workerExec)
  expectPointerCode(changedAction, 'INVALID_CURSOR', '跨选择器复用 list/open 游标作 freeze')
  const otherGraph = await makeGraph(store, {
    owner: 'flow-owner-2', goal: '另一任务游标隔离', assignments: [{ id: 'x', task: '别的任务' }],
    bind: { x: 'flow-worker-x' }, reviewer: null,
  })
  const otherBase = logId(otherGraph.taskId)
  const otherCreated = await createLog(pointer, otherGraph.taskId, 'p2-other-create', execFor('flow-owner-2'))
  assert.equal(otherCreated.value.ok, true, JSON.stringify(otherCreated.value))
  const cross = await open({ id: otherBase, limit: 10, cursor: pgA1.nextCursor }, execFor('flow-owner-2'))
  expectOpenCode(cross, 'INVALID_CURSOR', '跨任务游标')
  assert.equal(cross.text.includes('讨论条目'), false)

  // 固定修订 @rev：rev15 = seq14 之后；分页沿用 pinned 快照；#seq 的 rev 为快照修订。
  const pin1 = (await open({ id: base + '@15', limit: 10 }, workerExec)).value
  assert.equal(pin1.found, true)
  assert.equal(pin1.kind, 'collection')
  assert.equal(pin1.type, 'log')
  assert.equal(pin1.pointerId, created.value.pointerId)
  assert.equal(pin1.rev, 15)
  assert.equal(pin1.throughSeq, 14)
  assert.equal(pin1.mode, 'pinned')
  assert.equal(pin1.closed, false)
  assert.deepEqual(pin1.items.map((it) => it.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(pin1.hasMore, true)
  assert.equal(typeof pin1.nextCursor, 'string')
  const pin2 = (await open({ id: base + '@15', limit: 10, cursor: pin1.nextCursor }, workerExec)).value
  assert.equal(pin2.found, true)
  assert.equal(pin2.rev, 15)
  assert.equal(pin2.throughSeq, 14)
  assert.equal(pin2.mode, 'pinned')
  assert.deepEqual(pin2.items.map((it) => it.seq), [11, 12, 13, 14])
  assert.equal(pin2.hasMore, false)
  assert.equal(Object.hasOwn(pin2, 'nextCursor'), false)
  const pinList = await pointer({ action: 'list', id: base + '@15', limit: 5 }, reviewerExec)
  assert.equal(pinList.value.ok, true)
  assert.equal(pinList.value.kind, 'collection')
  assert.equal(pinList.value.mode, 'pinned')
  assert.equal(pinList.value.rev, 15)
  assert.equal(pinList.value.throughSeq, 14)
  assert.deepEqual(pinList.value.items.map((it) => it.seq), [1, 2, 3, 4, 5])
  assert.equal(pinList.value.hasMore, true)
  const pinSingle = await open({ id: base + '@15#2' }, workerExec)
  assert.equal(pinSingle.value.found, true)
  assert.equal(pinSingle.value.id, targets[2].id)
  assert.deepEqual(pinSingle.value.resolution, {
    pointerId: created.value.pointerId, rev: 15, mode: 'pinned', targetId: targets[2].id, seq: 2,
  })
  const liveSingle = await open({ id: base + '#2' }, workerExec)
  assert.equal(liveSingle.value.found, true)
  assert.equal(liveSingle.value.resolution.rev, 3, 'live #seq 的 rev 是当条追加修订')
  assert.equal(liveSingle.value.resolution.mode, 'live')
  const liveSingle30 = await open({ id: base + '#30' }, workerExec)
  assert.equal(liveSingle30.value.resolution.rev, 31)
  assert.equal(liveSingle30.value.resolution.seq, 30)
  // 不存在的 seq/@rev：REV_UNAVAILABLE（不越界返回未来条目）。
  for (const id of [base + '#31', base + '@32', base + '@15#15', base + '@2#2']) {
    const res = await open({ id }, workerExec)
    assert.equal(res.value.found, false, id + ' 应失败')
    assert.equal(res.value.code, 'REV_UNAVAILABLE', id + ' 失败码')
  }

  // freeze：固定清单（mode:pinned，不复制正文）；追加后旧冻结清单仍只有原 30 条。
  const frozen1 = await pointer({ action: 'freeze', id: base, limit: 10 }, reviewerExec)
  assert.equal(frozen1.value.ok, true, JSON.stringify(frozen1.value))
  assert.equal(frozen1.value.kind, 'collection')
  assert.equal(frozen1.value.type, 'log')
  assert.equal(frozen1.value.pointerId, created.value.pointerId)
  assert.equal(frozen1.value.mode, 'pinned')
  assert.equal(frozen1.value.rev, 31)
  assert.equal(frozen1.value.throughSeq, 30)
  assert.equal(frozen1.value.closed, false)
  assert.deepEqual(frozen1.value.items.map((it) => it.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(frozen1.value.hasMore, true)
  assert.equal(frozen1.value.truncated, false)
  assert.equal(typeof frozen1.value.nextCursor, 'string')
  assert.equal(JSON.stringify(frozen1.value.items).includes('BODY-ONLY-'), false, '冻结清单不复制正文')

  // 冻结后追加 2 条：seq31,32 / rev32,33。
  targets[31] = await post(store, { sessionId: OWNER, taskId, summary: '冻结后新增 31', content: 'BODY-ONLY-31' })
  targets[32] = await post(store, { sessionId: OWNER, taskId, summary: '冻结后新增 32', content: 'BODY-ONLY-32' })
  for (const i of [31, 32]) {
    const r = await appendLog(pointer, taskId, targets[i].id, 'p2-' + i, ownerExec, { replyTo: i - 1 })
    assert.equal(r.value.ok, true, JSON.stringify(r.value))
    assert.equal(r.value.seq, i)
    assert.equal(r.value.rev, i + 1)
  }
  const frozen2 = await pointer({ action: 'freeze', id: base, limit: 10, cursor: frozen1.value.nextCursor }, reviewerExec)
  assert.equal(frozen2.value.ok, true, JSON.stringify(frozen2.value))
  assert.equal(frozen2.value.mode, 'pinned')
  assert.equal(frozen2.value.rev, 31, '冻结续页沿用首屏快照修订')
  assert.equal(frozen2.value.throughSeq, 30, '冻结续页沿用截止序号')
  assert.equal(frozen2.value.closed, false)
  assert.deepEqual(frozen2.value.items.map((it) => it.seq), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
  assert.equal(frozen2.value.hasMore, true)
  const frozen3 = await pointer({ action: 'freeze', id: base, limit: 10, cursor: frozen2.value.nextCursor }, reviewerExec)
  assert.equal(frozen3.value.ok, true)
  assert.equal(frozen3.value.rev, 31)
  assert.equal(frozen3.value.throughSeq, 30)
  assert.deepEqual(frozen3.value.items.map((it) => it.seq), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30])
  assert.equal(frozen3.value.hasMore, false)
  assert.equal(Object.hasOwn(frozen3.value, 'nextCursor'), false)
  assert.equal([...frozen1.value.items, ...frozen2.value.items, ...frozen3.value.items].some((it) => it.seq > 30), false, '冻结清单看不到追加的 31/32')
  const frozenAt15 = await pointer({ action: 'freeze', id: base + '@15', limit: 30 }, reviewerExec)
  assert.equal(frozenAt15.value.ok, true)
  assert.equal(frozenAt15.value.mode, 'pinned')
  assert.equal(frozenAt15.value.rev, 15)
  assert.equal(frozenAt15.value.throughSeq, 14)
  assert.equal(frozenAt15.value.items.length, 14)
  assert.equal(frozenAt15.value.hasMore, false)
  // 冻结游标只能在 freeze 选择器续用。
  const frozenCross = await pointer({ action: 'list', id: base, limit: 10, cursor: frozen1.value.nextCursor }, reviewerExec)
  expectPointerCode(frozenCross, 'INVALID_CURSOR', 'freeze 游标不得当 list 游标')
  // 活读已看到 31/32。
  const liveAfter = (await open({ id: base, after: 30, limit: 10 }, reviewerExec)).value
  assert.equal(liveAfter.rev, 33)
  assert.equal(liveAfter.throughSeq, 32)
  assert.deepEqual(liveAfter.items.map((it) => it.seq), [31, 32])
  assert.equal(liveAfter.hasMore, false)

  // 失效目标投影：live 与 pinned/freeze 页都不得返回已作废目标的 UUID/摘要/正文，也不得跳过后面的有效项。
  const deprecatedTarget = targets[29] // seq29，作者 OWNER
  const dep = await store.deprecate([deprecatedTarget.id])
  assert.equal(dep[0].ok, true)
  const liveDamaged = (await open({ id: base, after: 28, limit: 5 }, reviewerExec)).value
  assert.equal(liveDamaged.found, true)
  assert.deepEqual(liveDamaged.items.map((it) => it.seq), [29, 30, 31, 32], '失效项仍占位，不跳号')
  const badItem = liveDamaged.items[0]
  assert.equal(badItem.code, 'TARGET_DEPRECATED')
  assert.equal(badItem.seq, 29)
  assert.equal(badItem.rev, 30)
  assert.equal(badItem.actorSessionId, OWNER)
  assert.equal(typeof badItem.time, 'number')
  assert.equal(Object.hasOwn(badItem, 'targetId'), false, '失效项不返回 UUID')
  assert.equal(Object.hasOwn(badItem, 'summary'), false, '失效项不返回标题')
  assert.equal(Object.hasOwn(badItem, 'detail'), false)
  assert.equal(JSON.stringify(badItem).includes(deprecatedTarget.id), false)
  assert.equal(liveDamaged.items[1].targetId, targets[30].id, '失效后仍展示后续有效项')
  const badText = (await open({ id: base, after: 28, limit: 5 }, reviewerExec)).text
  assert.equal(badText.includes(deprecatedTarget.id), false, '页文本不泄失效 UUID')
  assert.equal(badText.includes('讨论条目 29'), false, '页文本不泄失效标题')
  const liveBadSingle = await open({ id: base + '#29' }, reviewerExec)
  expectOpenCode(liveBadSingle, 'TARGET_DEPRECATED', 'live 单条失效目标')
  assert.equal(liveBadSingle.text.includes(deprecatedTarget.id), false)
  assert.equal(liveBadSingle.text.includes('讨论条目 29'), false)
  assert.equal(liveBadSingle.text.includes('BODY-ONLY-29'), false)
  const pinnedBadSingle = await open({ id: base + '@33#29' }, reviewerExec)
  expectOpenCode(pinnedBadSingle, 'TARGET_DEPRECATED', '固定修订单条对失效目标也失败')
  const pinnedDamaged = await pointer({ action: 'freeze', id: base + '@31', limit: 30 }, reviewerExec)
  assert.equal(pinnedDamaged.value.ok, true)
  assert.equal(pinnedDamaged.value.mode, 'pinned')
  assert.equal(pinnedDamaged.value.rev, 31)
  assert.equal(pinnedDamaged.value.throughSeq, 30)
  assert.equal(pinnedDamaged.value.items.length, 30)
  assert.equal(pinnedDamaged.value.items[28].seq, 29)
  assert.equal(pinnedDamaged.value.items[28].code, 'TARGET_DEPRECATED')
  assert.equal(Object.hasOwn(pinnedDamaged.value.items[28], 'targetId'), false, '冻结投影同样遮失效 UUID')
  assert.equal(Object.hasOwn(pinnedDamaged.value.items[28], 'summary'), false, '冻结投影同样遮失效标题')
  assert.equal(pinnedDamaged.value.items[29].targetId, targets[30].id, '冻结投影不跳过后续有效项')
  assert.equal(JSON.stringify(pinnedDamaged.value.items).includes('BODY-ONLY-'), false)

  // 硬删目标：TARGET_MISSING，同样遮 ID/标题；活着但改摘要则重验投影得到新摘要。
  await store.delete(targets[30].id)
  const liveMissing = (await open({ id: base, after: 28, limit: 5 }, reviewerExec)).value
  assert.deepEqual(liveMissing.items.map((it) => it.seq), [29, 30, 31, 32])
  assert.equal(liveMissing.items[1].code, 'TARGET_MISSING')
  assert.equal(Object.hasOwn(liveMissing.items[1], 'targetId'), false)
  assert.equal(Object.hasOwn(liveMissing.items[1], 'summary'), false)
  const missingSingle = await open({ id: base + '#30' }, reviewerExec)
  expectOpenCode(missingSingle, 'TARGET_MISSING', '单条已硬删目标')
  assert.equal(missingSingle.text.includes('讨论条目 30'), false)
  const pinnedMissing = await open({ id: base + '@33#30' }, reviewerExec)
  expectOpenCode(pinnedMissing, 'TARGET_MISSING', '固定修订单条已硬删目标')
  const renamed = store.memories.get(targets[31].id)
  renamed.summary = '续写后的新摘要 31'
  renamed.detail = 'RENAMED-BODY-31'
  renamed.version += 1
  await store.save()
  const liveRenamed = (await open({ id: base, after: 28, limit: 5 }, reviewerExec)).value
  assert.equal(liveRenamed.items.find((it) => it.seq === 31).summary, '续写后的新摘要 31', '冻结是映射不是正文：摘要随时重验')
  assert.equal(liveRenamed.items.find((it) => it.seq === 31).targetId, targets[31].id)
  const refrozen = (await open({ id: base + '@33', after: 30, limit: 10 }, reviewerExec)).value
  assert.equal(refrozen.found, true)
  assert.equal(refrozen.mode, 'pinned')
  const refrozen31 = refrozen.items.find((it) => it.seq === 31)
  assert.ok(refrozen31, '固定修订快照的该页应含 seq31')
  assert.equal(refrozen31.summary, '续写后的新摘要 31', '固定修订清单重读时按当时映射取当前摘要，不复制正文')
  const liveRenamedSingle = await open({ id: base + '#31' }, reviewerExec)
  assert.equal(liveRenamedSingle.value.found, true)
  assert.equal(liveRenamedSingle.value.detail, 'RENAMED-BODY-31', 'live 单条展开最新正文')
  assert.equal(liveRenamedSingle.value.resolution.rev, 32)
  const pinnedRenamed = await open({ id: base + '@33#31' }, reviewerExec)
  assert.equal(pinnedRenamed.value.found, true)
  assert.equal(pinnedRenamed.value.detail, 'RENAMED-BODY-31', '固定修订单条也重验最新正文')
  assert.deepEqual(pinnedRenamed.value.resolution, {
    pointerId: created.value.pointerId, rev: 33, mode: 'pinned', targetId: targets[31].id, seq: 31,
  })

  // 摘要上限 160 UTF-16 + truncated 标记；正文不进目录。
  const longTarget = await post(store, { sessionId: OWNER, taskId, summary: '长'.repeat(200), content: 'LONG-BODY-DO-NOT-LEAK' })
  const longAppend = await appendLog(pointer, taskId, longTarget.id, 'p2-long-1', ownerExec)
  assert.equal(longAppend.value.ok, true, JSON.stringify(longAppend.value))
  assert.equal(longAppend.value.seq, 33)
  assert.equal(longAppend.value.rev, 34)
  const clipped = (await open({ id: base, after: 32, limit: 10 }, ownerExec)).value
  assert.equal(clipped.found, true)
  assert.equal(clipped.rev, 34)
  assert.equal(clipped.throughSeq, 33)
  assert.equal(clipped.items.length, 1)
  assert.equal(clipped.items[0].seq, 33)
  assert.equal(clipped.items[0].summary.length, 160, '摘要在目录页裁到 160 UTF-16')
  assert.equal(clipped.items[0].summary, '长'.repeat(160))
  assert.equal(clipped.items[0].targetId, longTarget.id)
  assert.equal(clipped.hasMore, false)
  assert.equal(clipped.truncated, true, '摘要被裁必须标 truncated')
  assert.equal(JSON.stringify(clipped.items).includes('LONG-BODY-DO-NOT-LEAK'), false)
  const oneItemFull = await open({ id: base + '#33' }, ownerExec)
  assert.equal(oneItemFull.value.found, true)
  assert.equal(oneItemFull.value.detail, 'LONG-BODY-DO-NOT-LEAK', '单条才展开完整正文')
  assert.equal(oneItemFull.value.summary, '长'.repeat(200), '单条返回原摘要，不沿用目录裁剪')
});

function expectPointerOneOf(result, codes, label = '') {
  assert.equal(result.value.ok, false, label + ' 应失败: ' + JSON.stringify(result.value))
  assert.ok(codes.includes(result.value.code), label + ' 失败码 ' + result.value.code + ' 不在 ' + codes.join('/'))
  assert.equal(Object.hasOwn(result.value, 'items'), false, label + ' 失败不得带条目')
}
function expectOpenOneOf(result, codes, label = '') {
  assert.equal(result.value.found, false, label + ' 应失败: ' + JSON.stringify(result.value))
  assert.ok(codes.includes(result.value.code), label + ' 失败码 ' + result.value.code + ' 不在 ' + codes.join('/'))
  assert.equal(Object.hasOwn(result.value, 'items'), false, label + ' 失败不得带条目')
}

test('T-LOG-03 断开重连、封写与权限收口、错误参数与路径、无已读副作用', async (t) => {
  const { dir, file, store, pointers, open, pointer } = await setup(t)
  const graph = await makeGraph(store)
  const taskId = graph.taskId
  const base = logId(taskId)

  // 未授权 create 不建库；授权 create 后侧车以规范数据文件名为基名。
  expectPointerCode(await createLog(pointer, taskId, 't3-deny', outsiderExec), 'UNAVAILABLE')
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes('task-logs')), [])
  const created = await createLog(pointer, taskId, 't3-create')
  assert.equal(created.value.ok, true, JSON.stringify(created.value))
  const sidecarName = 'memory.json.task-logs.sqlite'
  assert.ok((await readdir(dir)).includes(sidecarName), '侧车名应为 memory.json.task-logs.sqlite；实际: ' + (await readdir(dir)).join(','))

  const plan = await post(store, { sessionId: OWNER, taskId, summary: '断线重连方案 1', content: 'PLAN-ONE-BODY' })
  const counter = await post(store, { sessionId: WORKER, taskId, summary: '断线重连反例 1', content: 'COUNTER-ONE-BODY' })
  const plan2 = await post(store, { sessionId: OWNER, taskId, summary: '重连后的方案 2', content: 'PLAN-TWO-BODY' })
  const a1 = await appendLog(pointer, taskId, plan.id, 'idea-1', ownerExec)
  assert.equal(a1.value.ok, true, JSON.stringify(a1.value))
  assert.equal(a1.value.seq, 1)
  assert.equal(a1.value.rev, 2)
  const a2 = await appendLog(pointer, taskId, counter.id, 'check-1', workerExec, { replyTo: 1 })
  assert.equal(a2.value.ok, true, JSON.stringify(a2.value))
  assert.equal(a2.value.seq, 2)
  assert.equal(a2.value.rev, 3)

  // 首屏只取 1 条，拿到固定游标（rev3 / throughSeq2）。
  const first = (await open({ id: base, limit: 1 }, reviewerExec)).value
  assert.equal(first.found, true)
  assert.equal(first.rev, 3)
  assert.equal(first.throughSeq, 2)
  assert.equal(first.mode, 'live')
  assert.deepEqual(first.items.map((it) => it.seq), [1])
  assert.equal(first.hasMore, true)
  assert.equal(typeof first.nextCursor, 'string')

  // 断开重连：完全丢弃旧实例，从同一文件重建 MemoryStore/PointerStore/真实工具。
  const store2 = new MemoryStore(file)
  const pointers2 = new PointerStore(file)
  const tools2 = buildTools(store2, pointers2)
  assert.notEqual(store2, store)

  // 旧游标在新实例继续翻页：仍固定 rev3 / throughSeq2，不因重连丢范围。
  const resumed = (await tools2.open({ id: base, limit: 10, cursor: first.nextCursor }, reviewerExec)).value
  assert.equal(resumed.found, true)
  assert.equal(resumed.rev, 3)
  assert.equal(resumed.throughSeq, 2)
  assert.equal(resumed.mode, 'live')
  assert.equal(resumed.closed, false)
  assert.deepEqual(resumed.items.map((it) => it.seq), [2])
  assert.equal(resumed.items[0].targetId, counter.id)
  assert.equal(resumed.items[0].replyTo, 1)
  assert.equal(resumed.hasMore, false)
  assert.equal(Object.hasOwn(resumed, 'nextCursor'), false)

  // 写者重连：旧操作号同参重投回原回执（不重复追加）；新号从 seq3 续上。
  const replayed = await appendLog(tools2.pointer, taskId, plan.id, 'idea-1', ownerExec)
  assert.deepEqual(replayed.value, a1.value, '重连后旧号同参回原回执')
  const replayed2 = await appendLog(tools2.pointer, taskId, counter.id, 'check-1', workerExec, { replyTo: 1 })
  assert.deepEqual(replayed2.value, a2.value)
  const a3 = await appendLog(tools2.pointer, taskId, plan2.id, 'idea-2', ownerExec, { replyTo: 2 })
  assert.equal(a3.value.ok, true, JSON.stringify(a3.value))
  assert.equal(a3.value.seq, 3)
  assert.equal(a3.value.rev, 4)
  assert.equal(a3.value.pointerId, created.value.pointerId, '重连后 pointerId 稳定')
  const full = await tools2.open({ id: base, limit: 10 }, reviewerExec)
  assert.equal(full.value.rev, 4)
  assert.equal(full.value.throughSeq, 3)
  assert.deepEqual(full.value.items.map((it) => it.seq), [1, 2, 3])

  // 错误参数：open 只收 id/after/limit/cursor；页参类型与范围严格。
  const badOpenArgs = [
    ['after -1', { id: base, after: -1 }],
    ['after 1.5', { id: base, after: 1.5 }],
    ["after '1'", { id: base, after: '1' }],
    ['after null', { id: base, after: null }],
    ['after NaN', { id: base, after: Number.NaN }],
    ['limit 0', { id: base, limit: 0 }],
    ['limit 31', { id: base, limit: 31 }],
    ['limit -1', { id: base, limit: -1 }],
    ['limit 1.5', { id: base, limit: 1.5 }],
    ["limit '10'", { id: base, limit: '10' }],
    ['limit null', { id: base, limit: null }],
    ['cursor number', { id: base, cursor: 7 }],
    ['extra field', { id: base, surprise: true }],
    ['missing id', {}],
    ['id number', { id: 42 }],
    ['id array', { id: [base] }],
    ['id null', { id: null }],
    ['#seq + after', { id: base + '#1', after: 0 }],
    ['#seq + limit', { id: base + '#1', limit: 10 }],
    ['#seq + cursor', { id: base + '#1', cursor: 'x' }],
    ['@rev#seq + cursor', { id: base + '@4#2', cursor: 'x' }],
  ]
  for (const [label, args] of badOpenArgs) {
    if (label === 'cursor number') continue
    const res = await tools2.open(args, ownerExec)
    expectOpenCode(res, 'INVALID_ARGS', 'open ' + label)
  }
  expectOpenCode(await tools2.open({ id: base, cursor: 7 }, ownerExec), 'INVALID_CURSOR', 'open cursor number')
  for (const exec of [ownerExec, workerExec, reviewerExec, outsiderExec]) {
    // 参数错误先于权限：都保持 INVALID_ARGS；缺会话则 UNAVAILABLE。
    expectOpenCode(await tools2.open({ id: base, after: -1 }, exec), 'INVALID_ARGS', 'open 非法参数统一')
  }
  expectOpenCode(await tools2.open({ id: base }, execFor(null)), 'UNAVAILABLE', '无会话 open')
  expectPointerCode(await tools2.pointer({ action: 'list', id: base }, execFor(null)), 'UNAVAILABLE', '无会话 list')

  // mnemos_pointer 非法动作/缺字段/多余字段/页参/集合带 #seq。
  const badPointer = [
    ['unknown action', { action: 'subscribe', id: base }, 'INVALID_ARGS'],
    ['missing action', { id: base }, 'INVALID_ARGS'],
    ['missing id', { action: 'list' }, null],
    ['append missing opId', { action: 'append', id: base, target: plan2.id }, 'INVALID_ARGS'],
    ['append target number', { action: 'append', id: base, target: 123, opId: 'bad-target-type' }, 'INVALID_TARGET'],
    ['create missing type', { action: 'create', id: base, opId: 'bad-create-no-type' }, null],
    ['create extra target', { action: 'create', id: base, type: 'log', opId: 'bad-create-extra', target: plan2.id }, 'INVALID_ARGS'],
    ['list #seq', { action: 'list', id: base + '#1' }, 'INVALID_REF'],
    ['history #seq', { action: 'history', id: base + '#1' }, 'INVALID_REF'],
    ['freeze #seq', { action: 'freeze', id: base + '#1' }, 'INVALID_REF'],
    ['list after -1', { action: 'list', id: base, after: -1 }, 'INVALID_ARGS'],
    ['list limit 31', { action: 'list', id: base, limit: 31 }, 'INVALID_ARGS'],
    ['history limit 0', { action: 'history', id: base, limit: 0 }, 'INVALID_ARGS'],
    ['freeze after string', { action: 'freeze', id: base, after: '1' }, 'INVALID_ARGS'],
    ['freeze bogus cursor', { action: 'freeze', id: base, cursor: 'not-a-cursor' }, 'INVALID_CURSOR'],
    ['list bogus cursor', { action: 'list', id: base, cursor: 'not-a-cursor' }, 'INVALID_CURSOR'],
    ['list extra field', { action: 'list', id: base, unexpected: 1 }, 'INVALID_ARGS'],
    ['inspect extra limit', { action: 'inspect', id: base, limit: 1 }, 'INVALID_ARGS'],
    ['append with after', { action: 'append', id: base, target: plan2.id, opId: 'bad-append-after', after: 0 }, 'INVALID_ARGS'],
    ['close missing opId', { action: 'close', id: base, expectedRev: 4 }, 'INVALID_ARGS'],
  ]
  for (const [label, args, code] of badPointer) {
    const got = await tools2.pointer(args, ownerExec)
    if (code === null) expectPointerOneOf(got, ['INVALID_ARGS', 'INVALID_REF', 'TYPE_MISMATCH'], 'pointer ' + label)
    else expectPointerCode(got, code, 'pointer ' + label)
  }
  for (const badExp of [undefined, 0, -1, 1.5, '4', null, true]) {
    const args = { action: 'close', id: base, opId: 'bad-exp-' + String(badExp) }
    if (badExp !== undefined) args.expectedRev = badExp
    expectPointerCode(await tools2.pointer(args, ownerExec), 'PRECONDITION_REQUIRED', 'close expectedRev=' + String(badExp))
  }
  expectPointerOneOf(await tools2.pointer({ action: 'append', id: base + '@4', target: plan2.id, opId: 'append-at-rev' }, ownerExec), ['INVALID_REF', 'INVALID_ARGS'], 'append 带 @rev')
  expectPointerOneOf(await tools2.pointer({ action: 'close', id: base + '@4', expectedRev: 4, opId: 'close-at-rev' }, ownerExec), ['INVALID_REF', 'INVALID_ARGS'], 'close 带 @rev')
  // 非法尝试后状态未变。
  const intact = (await tools2.pointer({ action: 'inspect', id: base }, reviewerExec)).value
  assert.equal(intact.rev, 4)
  assert.equal(intact.throughSeq, 3)
  assert.equal(intact.closed, false)

  // 路径约束：每图只有 ptr:task/<taskId>/discussion；其余 task 路径、私域、非规范键/修订都 INVALID_REF。
  const badPaths = [
    'ptr:task/' + taskId + '/notes',
    'ptr:task/' + taskId + '/discussion/extra',
    'ptr:task/' + taskId,
    'ptr:task/' + taskId + '/discussion#0',
    'ptr:task/' + taskId + '/discussion#01',
    'ptr:task/' + taskId + '/discussion#abc',
    'ptr:task/' + taskId + '/discussion#-1',
    'ptr:task/' + taskId + '/discussion#1.5',
    'ptr:task/' + taskId + '/discussion@0',
    'ptr:task/' + taskId + '/discussion@01',
    'ptr:task/' + taskId + '/discussion@-1',
    'ptr:task/' + taskId + '/discussion@4#01',
    'ptr:task/' + taskId + '/discussion@4#0',
    'ptr:task/' + taskId + '/discussion@4#x',
    'ptr:task//discussion',
    'ptr:task/' + taskId + '/',
  ]
  for (const bad of badPaths) {
    expectOpenCode(await tools2.open({ id: bad }, ownerExec), 'INVALID_REF', 'open 非法路径 ' + bad)
    expectPointerCode(await tools2.pointer({ action: 'list', id: bad }, ownerExec), 'INVALID_REF', 'list 非法路径 ' + bad)
    expectPointerCode(await tools2.pointer({ action: 'inspect', id: bad }, ownerExec), 'INVALID_REF', 'inspect 非法路径 ' + bad)
  }
  // 其他任务的新讨论同库可读，跨任务追加仍被拒。
  const otherGraph = await makeGraph(store2, {
    owner: 'flow-owner-x', goal: '另一张图', assignments: [{ id: 'x', task: 'x' }],
    bind: { x: 'flow-worker-x' }, reviewer: null,
  })
  const otherBase = logId(otherGraph.taskId)
  const otherCreate = await createLog(tools2.pointer, otherGraph.taskId, 't3-other-create', execFor('flow-owner-x'))
  assert.equal(otherCreate.value.ok, true, JSON.stringify(otherCreate.value))
  const otherTarget = await post(store2, { sessionId: 'flow-owner-x', taskId: otherGraph.taskId, summary: '另一任务方案', content: 'OTHER-TASK-BODY' })
  const otherAppend = await appendLog(tools2.pointer, otherGraph.taskId, otherTarget.id, 't3-other-1', execFor('flow-owner-x'))
  assert.equal(otherAppend.value.ok, true, JSON.stringify(otherAppend.value))
  for (const exec of [ownerExec, workerExec, reviewerExec, outsiderExec]) {
    assert.equal((await tools2.open({ id: otherBase }, exec)).value.items[0].targetId, otherTarget.id)
    assert.equal((await tools2.pointer({ action: 'list', id: otherBase }, exec)).value.items[0].targetId, otherTarget.id)
    expectPointerCode(await appendLog(tools2.pointer, otherGraph.taskId, otherTarget.id, 'cross-append-' + exec.agent.session.id, exec), 'UNAVAILABLE', '跨任务追加')
  }
  assert.equal((await tools2.open({ id: base }, execFor('flow-owner-x'))).value.found, true)
  const crossText = (await tools2.open({ id: otherBase }, ownerExec)).text
  assert.equal(crossText.includes('OTHER-TASK-BODY'), false)
  assert.equal((await tools2.open({ id: otherBase + '#1' }, ownerExec)).value.detail, 'OTHER-TASK-BODY')

  // 显式关闭：只有主会话；CAS 失败不改状态；成功后不可重用。
  expectPointerCode(await closeLog(tools2.pointer, taskId, 4, 'worker-close', workerExec), 'UNAVAILABLE', 'worker 不能关闭')
  expectPointerCode(await closeLog(tools2.pointer, taskId, 4, 'reviewer-close-t3', reviewerExec), 'UNAVAILABLE', '评审不能关闭')
  const staleClose = await closeLog(tools2.pointer, taskId, 3, 'close-stale')
  expectPointerCode(staleClose, 'CONFLICT', 'close 过期 expectedRev')
  assert.equal(staleClose.value.currentRev, 4)
  const stillOpen = (await tools2.pointer({ action: 'inspect', id: base }, ownerExec)).value
  assert.equal(stillOpen.rev, 4)
  assert.equal(stillOpen.closed, false)
  const closed = await closeLog(tools2.pointer, taskId, 4, 'close-1')
  assert.equal(closed.value.ok, true, JSON.stringify(closed.value))
  assert.equal(closed.value.pointerId, created.value.pointerId)
  assert.equal(closed.value.rev, 5)
  assert.equal(closed.value.throughSeq, 3)
  assert.equal(closed.value.closed, true)
  assert.equal(closed.value.opId, 'close-1')
  assert.deepEqual((await closeLog(tools2.pointer, taskId, 4, 'close-1')).value, closed.value, 'close 同号同参幂等')
  expectPointerCode(await closeLog(tools2.pointer, taskId, 5, 'close-again'), 'CLOSED', '已封后新号 close')
  const insClosed = (await tools2.pointer({ action: 'inspect', id: base }, reviewerExec)).value
  assert.equal(insClosed.ok, true)
  assert.equal(insClosed.type, 'log')
  assert.equal(insClosed.pointerId, created.value.pointerId)
  assert.equal(insClosed.rev, 5)
  assert.equal(insClosed.throughSeq, 3)
  assert.equal(insClosed.closed, true)

  // 封写：新追加一律 CLOSED（授权作者）；旧号同参重放不受封写影响，异参 OP_REUSED；越权仍 UNAVAILABLE。
  expectPointerCode(await appendLog(tools2.pointer, taskId, plan2.id, 'post-close-owner', ownerExec), 'CLOSED', '封后 owner 新写')
  const newTarget = await post(store2, { sessionId: WORKER, taskId, summary: '封后目标', content: 'x' })
  expectPointerCode(await appendLog(tools2.pointer, taskId, newTarget.id, 'post-close-worker', workerExec), 'CLOSED', '封后 worker 新写')
  expectPointerCode(await appendLog(tools2.pointer, taskId, plan2.id, 'post-close-reply', ownerExec, { replyTo: 1 }), 'CLOSED', '封后 agent 新回复也 CLOSED')
  expectPointerCode(await createLog(tools2.pointer, taskId, 'post-close-create-2'), 'CLOSED', '封后新号 create')
  const createReplay = await createLog(tools2.pointer, taskId, 't3-create')
  assert.deepEqual(createReplay.value, created.value, '封后旧 create 同参重放回原回执')
  expectPointerCode(await appendLog(tools2.pointer, taskId, plan2.id, 'idea-1', ownerExec), 'OP_REUSED', '封后旧号异参（换 target）')
  expectPointerCode(await appendLog(tools2.pointer, taskId, plan.id, 'idea-1', ownerExec, { replyTo: 1 }), 'OP_REUSED', '封后旧号异参（补 replyTo）')
  const replayAfterClose = await appendLog(tools2.pointer, taskId, plan.id, 'idea-1', ownerExec)
  assert.deepEqual(replayAfterClose.value, a1.value, '封后旧 append 同参回原回执（不算新写）')
  const replayWorkerAfterClose = await appendLog(tools2.pointer, taskId, counter.id, 'check-1', workerExec, { replyTo: 1 })
  assert.deepEqual(replayWorkerAfterClose.value, a2.value, '封后旧 worker append 重放')
  expectPointerCode(await appendLog(tools2.pointer, taskId, plan.id, 'idea-1', outsiderExec), 'UNAVAILABLE', '越权者重放仍 UNAVAILABLE（权限先于重放）')
  expectPointerCode(await createLog(tools2.pointer, taskId, 't3-create-again', workerExec), 'UNAVAILABLE', '越权 create 仍 UNAVAILABLE（先于 CLOSED）')

  // 封写后历史可读：成员 live 集合与单条都保留，closed:true、mode 仍 live；固定修订照常。
  for (const exec of [ownerExec, workerExec, reviewerExec]) {
    const page = await tools2.open({ id: base, limit: 10 }, exec)
    assert.equal(page.value.found, true)
    assert.equal(page.value.kind, 'collection')
    assert.equal(page.value.rev, 5)
    assert.equal(page.value.throughSeq, 3)
    assert.equal(page.value.closed, true)
    assert.equal(page.value.mode, 'live')
    assert.deepEqual(page.value.items.map((it) => it.seq), [1, 2, 3])
    assert.equal(page.value.hasMore, false)
    const hist = await tools2.pointer({ action: 'history', id: base, limit: 10 }, exec)
    assert.equal(hist.value.ok, true)
    assert.equal(hist.value.closed, true)
    assert.deepEqual(hist.value.items.map((it) => it.seq), [1, 2, 3])
    const frz = await tools2.pointer({ action: 'freeze', id: base, limit: 10 }, exec)
    assert.equal(frz.value.ok, true)
    assert.equal(frz.value.closed, true)
    assert.equal(frz.value.mode, 'pinned')
    assert.equal(frz.value.rev, 5)
    assert.equal(frz.value.throughSeq, 3)
    assert.deepEqual(frz.value.items.map((it) => it.seq), [1, 2, 3])
  }
  for (const exec of [outsiderExec, maintExec]) {
    const read = await tools2.open({ id: base }, exec)
    assert.equal(read.value.closed, true)
    assert.deepEqual(read.value.items.map(item => item.seq), [1, 2, 3])
  }
  const singleClosed = await tools2.open({ id: base + '#2' }, reviewerExec)
  assert.equal(singleClosed.value.found, true)
  assert.equal(singleClosed.value.id, counter.id)
  assert.equal(singleClosed.value.resolution.mode, 'live')
  assert.equal(singleClosed.value.resolution.rev, 3)
  assert.equal(singleClosed.value.resolution.seq, 2)
  const pinnedClosed = await tools2.open({ id: base + '@4#2' }, reviewerExec)
  assert.equal(pinnedClosed.value.found, true)
  assert.equal(pinnedClosed.value.id, counter.id)
  assert.deepEqual(pinnedClosed.value.resolution, {
    pointerId: created.value.pointerId, rev: 4, mode: 'pinned', targetId: counter.id, seq: 2,
  })
  // 分页封后仍固定：@4 只到 seq3，limit 2 两页翻完。
  const pinPage = (await tools2.open({ id: base + '@4', limit: 2 }, reviewerExec)).value
  assert.equal(pinPage.found, true)
  assert.equal(pinPage.mode, 'pinned')
  assert.equal(pinPage.rev, 4)
  assert.equal(pinPage.throughSeq, 3)
  assert.deepEqual(pinPage.items.map((it) => it.seq), [1, 2])
  const pinPage2 = (await tools2.open({ id: base + '@4', limit: 2, cursor: pinPage.nextCursor }, reviewerExec)).value
  assert.deepEqual(pinPage2.items.map((it) => it.seq), [3])
  assert.equal(pinPage2.hasMore, false)

  // 评审优先：同一会话兼任 pending worker 与 reviewer → 视为只读评审，不能写。
  const dualGraph = await makeGraph(store2, {
    owner: 'flow-owner-dual', goal: '评审优先', assignments: [{ id: 'd', task: '兼任评审' }],
    bind: { d: 'flow-dual' }, reviewer: 'flow-dual',
  })
  const dualBase = logId(dualGraph.taskId)
  const dualExec = execFor('flow-dual')
  const dualOwner = execFor('flow-owner-dual')
  const dualCreate = await createLog(tools2.pointer, dualGraph.taskId, 'dual-create', dualOwner)
  assert.equal(dualCreate.value.ok, true, JSON.stringify(dualCreate.value))
  const dualTarget = await post(store2, { sessionId: 'flow-dual', taskId: dualGraph.taskId, summary: '兼任评审的目标', content: 'dual body' })
  expectPointerCode(await appendLog(tools2.pointer, dualGraph.taskId, dualTarget.id, 'dual-append', dualExec), 'UNAVAILABLE', '兼任评审优先：不能追加')
  expectPointerCode(await closeLog(tools2.pointer, dualGraph.taskId, 1, 'dual-close', dualExec), 'UNAVAILABLE', '兼任评审优先：不能关闭')
  expectPointerCode(await createLog(tools2.pointer, dualGraph.taskId, 'dual-create-2', dualExec), 'UNAVAILABLE', '兼任评审优先：不能 create')
  const dualRead = await tools2.open({ id: dualBase }, dualExec)
  assert.equal(dualRead.value.found, true, '兼任评审仍可读')
  assert.equal(dualRead.value.throughSeq, 0)
  const dualIns = await tools2.pointer({ action: 'inspect', id: dualBase }, dualExec)
  assert.equal(dualIns.value.ok, true)

  // 未绑定的分工会话不是写入成员；与其它同库会话一样可读。
  const unboundGraph = await makeGraph(store2, {
    owner: 'flow-owner-u', goal: '未绑定', assignments: [{ id: 'a', task: '待绑' }, { id: 'b', task: '绑定' }],
    bind: { b: 'flow-worker-u' }, reviewer: null,
  })
  const unboundCreate = await createLog(tools2.pointer, unboundGraph.taskId, 'u-create', execFor('flow-owner-u'))
  assert.equal(unboundCreate.value.ok, true)
  const unboundBase = logId(unboundGraph.taskId)
  for (const exec of [execFor('flow-unbound'), outsiderExec]) {
    assert.equal((await tools2.open({ id: unboundBase }, exec)).value.found, true)
    assert.equal((await tools2.pointer({ action: 'inspect', id: unboundBase }, exec)).value.ok, true)
    expectPointerCode(await createLog(tools2.pointer, unboundGraph.taskId, 'u-bad-create', exec), 'UNAVAILABLE', '未绑定者 create')
  }
  const boundU = await tools2.open({ id: unboundBase }, execFor('flow-worker-u'))
  assert.equal(boundU.value.found, true, '同图另一 pending worker 仍可读公共区')
  expectPointerCode(await createLog(tools2.pointer, unboundGraph.taskId, 'u-worker-create', execFor('flow-worker-u')), 'UNAVAILABLE', 'worker 不能 create')
  expectPointerCode(await closeLog(tools2.pointer, unboundGraph.taskId, 1, 'unbound-close', execFor('flow-unbound')), 'UNAVAILABLE', '未绑定者不得因同胞分工而获写权')

  // 无已读副作用：真实 open 工具带 fanState 监听；目录/单条/历史/冻结都不标已读、不写 memory.json、不动 recency/version、不写侧车。
  const marks = []
  const readingTools = buildTools(store2, pointers2, { markSeen: (...args) => marks.push(args) })
  const filesBefore = []
  for (const name of (await readdir(dir)).filter((n) => n.includes('task-logs')).sort()) {
    filesBefore.push([name, await readFile(join(dir, name))])
  }
  assert.ok(filesBefore.length >= 1)
  const rawBefore = await readFile(file)
  const graphSnap = JSON.stringify(store2.memories.get(graph.graphId))
  const targetSnap = JSON.stringify(store2.memories.get(plan2.id))
  const counterSnap = JSON.stringify(store2.memories.get(counter.id))
  const reads = [
    () => readingTools.open({ id: base, limit: 10 }, ownerExec),
    () => readingTools.open({ id: base, after: 1, limit: 1 }, workerExec),
    () => readingTools.open({ id: base + '#2' }, reviewerExec),
    () => readingTools.open({ id: base + '@4#1' }, reviewerExec),
    () => readingTools.pointer({ action: 'inspect', id: base }, reviewerExec),
    () => readingTools.pointer({ action: 'list', id: base, limit: 2 }, workerExec),
    () => readingTools.pointer({ action: 'history', id: base, limit: 10 }, ownerExec),
    () => readingTools.pointer({ action: 'freeze', id: base, limit: 10 }, reviewerExec),
  ]
  for (const run of reads) {
    const got = await run()
    assert.equal(got.value.found === true || got.value.ok === true, true, '读操作应成功')
  }
  assert.deepEqual(marks, [], 'Log 读不得标记任何记忆已读')
  assert.deepEqual(await readFile(file), rawBefore, '读操作不得改写 memory.json')
  const filesAfter = []
  for (const name of (await readdir(dir)).filter((n) => n.includes('task-logs')).sort()) {
    filesAfter.push([name, await readFile(join(dir, name))])
  }
  assert.deepEqual(filesAfter, filesBefore, '读操作不得改写 Log 侧车')
  assert.equal(JSON.stringify(store2.memories.get(graph.graphId)), graphSnap, '读不改任务图')
  assert.equal(JSON.stringify(store2.memories.get(plan2.id)), targetSnap, '读不刷目标 recency/version')
  assert.equal(JSON.stringify(store2.memories.get(counter.id)), counterSnap, '读不刷目标 recency/version')
  assert.equal((await readingTools.pointer({ action: 'inspect', id: base }, reviewerExec)).value.rev, 5, '读不推进 rev')
  assert.equal((await readingTools.pointer({ action: 'inspect', id: base }, reviewerExec)).value.throughSeq, 3, '读不推进 throughSeq')
  // 对照：登录的已读标记仍由旧 open 路径触发（说明 marks 监听确实接上）。
  const legacyMark = await readingTools.open({ id: plan2.id }, ownerExec)
  assert.equal(legacyMark.value.found, true)
  assert.equal(marks.length, 1, '旧记忆 open 仍标记已读，监听有效')
  assert.equal(marks[0][1][0], plan2.id)
});

test('T-LOG-04 目录字符预算截断：长会话+长摘要按 12000 UTF-16 上限分页不丢条目；幂等键含任务+会话+opId', async (t) => {
  const { store, open, pointer } = await setup(t)
  const LONG = 'flow-long-' + 'w'.repeat(180)
  const longExec = execFor(LONG)
  const graph = await makeGraph(store, {
    owner: OWNER, goal: '目录字符预算', assignments: [{ id: 'a', task: '长会话长摘要' }],
    bind: { a: LONG }, reviewer: null,
  })
  const taskId = graph.taskId
  const base = logId(taskId)
  const created = await createLog(pointer, taskId, 'budget-create')
  assert.equal(created.value.ok, true, JSON.stringify(created.value))

  const targets = {}
  for (let i = 1; i <= 25; i++) {
    targets[i] = await post(store, {
      sessionId: LONG, taskId,
      summary: ('摘要' + String(i).padStart(2, '0')) + '长'.repeat(160),
      content: 'BUDGET-BODY-' + i,
    })
  }
  for (let i = 1; i <= 25; i++) {
    const r = await appendLog(pointer, taskId, targets[i].id, 'budget-' + i, longExec, i > 1 ? { replyTo: i - 1 } : {})
    assert.equal(r.value.ok, true, 'append ' + i + ': ' + JSON.stringify(r.value))
    assert.equal(r.value.seq, i)
    assert.equal(r.value.rev, i + 1)
  }

  // 首屏请求 limit=30，但 12000 UTF-16 预算先拦下：返回严格更少的条目，hasMore:true 且有 nextCursor。
  const first = (await open({ id: base, limit: 30 }, longExec)).value
  assert.equal(first.found, true)
  assert.equal(first.kind, 'collection')
  assert.equal(first.rev, 26)
  assert.equal(first.throughSeq, 25)
  assert.equal(first.mode, 'live')
  assert.ok(first.items.length >= 1 && first.items.length < 25, '字符预算应拦下部分条目，实际 ' + first.items.length)
  assert.equal(first.hasMore, true, '预算截断不是条目读完')
  assert.equal(first.truncated, true)
  assert.equal(typeof first.nextCursor, 'string')
  const pageCost = (items) => 2 + items.reduce((sum, item, i) => sum + JSON.stringify(item).length + (i > 0 ? 1 : 0), 0)
  assert.ok(pageCost(first.items) <= 12000, '首屏 JSON 字符预算 ≤ 12000，实际 ' + pageCost(first.items))
  for (const item of first.items) {
    assert.equal(item.summary.length, 160, '每条摘要裁到 160 UTF-16')
    assert.equal(item.summary, item.summary.toWellFormed())
    assert.equal(Object.hasOwn(item, 'detail'), false)
  }

  // 沿游标继续按预算翻完：所有页固定同一快照，合计恰好 25 条、无重无漏、每页有界。
  const seen = first.items.map((it) => it.seq)
  let cursor = first.nextCursor
  let pages = 1
  while (pages <= 12) {
    pages++
    const next = (await open({ id: base, limit: 30, cursor }, longExec)).value
    assert.equal(next.found, true)
    assert.equal(next.rev, 26, '预算续页仍固定首屏修订')
    assert.equal(next.throughSeq, 25, '预算续页仍固定首屏截止序号')
    assert.equal(next.mode, 'live')
    assert.ok(next.items.length >= 1, '有 hasMore 的页不得返回空页')
    assert.ok(pageCost(next.items) <= 12000, '续页 JSON 字符预算 ≤ 12000，实际 ' + pageCost(next.items))
    for (const item of next.items) {
      assert.equal(item.summary.length, 160)
      assert.equal(Object.hasOwn(item, 'detail'), false)
    }
    seen.push(...next.items.map((it) => it.seq))
    if (!next.hasMore) {
      assert.equal(Object.hasOwn(next, 'nextCursor'), false, '读完不得再给游标')
      break
    }
    assert.equal(typeof next.nextCursor, 'string')
    cursor = next.nextCursor
  }
  assert.ok(pages <= 12, '预算分页必须有限步读完')
  assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => i + 1), '预算分页无重复无遗漏且顺序稳定')
  assert.ok(pages > 1, '确实发生了多次预算分页')
  // 冻结清单同样走预算分页（不复制正文）。
  const fz = (await pointer({ action: 'freeze', id: base, limit: 30 }, longExec)).value
  assert.equal(fz.ok, true)
  assert.equal(fz.mode, 'pinned')
  assert.equal(fz.rev, 26)
  assert.equal(fz.throughSeq, 25)
  assert.ok(fz.items.length < 25)
  assert.equal(fz.hasMore, true)
  assert.equal(fz.truncated, true)
  assert.ok(pageCost(fz.items) <= 12000)

  // 幂等键含会话：同一任务里 owner 使用 worker 已用过的操作号 budget-1 仍可成功（不同会话）。
  const ownerTarget = await post(store, { sessionId: OWNER, taskId, summary: '同号跨会话', content: 'OWNER-SAME-OP-BODY' })
  const ownerAppend = await appendLog(pointer, taskId, ownerTarget.id, 'budget-1', ownerExec)
  assert.equal(ownerAppend.value.ok, true, '不同会话可用同 opId: ' + JSON.stringify(ownerAppend.value))
  assert.equal(ownerAppend.value.seq, 26)
  assert.equal(ownerAppend.value.rev, 27)
  assert.equal(ownerAppend.value.targetId, ownerTarget.id)
  assert.equal(ownerAppend.value.opId, 'budget-1')
  // worker 再重放自己的 budget-1：回自己的原回执 seq1（不因 owner 同号受影响）。
  const longReplay = await appendLog(pointer, taskId, targets[1].id, 'budget-1', longExec)
  assert.equal(longReplay.value.ok, true, JSON.stringify(longReplay.value))
  assert.equal(longReplay.value.seq, 1)
  assert.equal(longReplay.value.rev, 2)
  assert.equal(longReplay.value.targetId, targets[1].id)
  // 同会话同任务同号异参：OP_REUSED。
  expectPointerCode(await appendLog(pointer, taskId, targets[2].id, 'budget-1', ownerExec), 'OP_REUSED', 'owner 同号异参')

  // 幂等键含任务：owner 在另一张图用同一操作号 budget-1 仍可成功（新任务独立记账）。
  const graph2 = await makeGraph(store, {
    owner: OWNER, goal: '另一任务的同号操作', assignments: [{ id: 'a', task: '同号独立' }],
    bind: { a: WORKER }, reviewer: null,
  })
  const base2 = logId(graph2.taskId)
  const created2 = await createLog(pointer, graph2.taskId, 'budget-create', ownerExec)
  assert.equal(created2.value.ok, true, JSON.stringify(created2.value))
  const otherTarget = await post(store, { sessionId: OWNER, taskId: graph2.taskId, summary: '另一任务的条目', content: 'OTHER-TASK-SAME-OP' })
  const otherAppend = await appendLog(pointer, graph2.taskId, otherTarget.id, 'budget-1', ownerExec)
  assert.equal(otherAppend.value.ok, true, '不同任务可用同 session+opId: ' + JSON.stringify(otherAppend.value))
  assert.equal(otherAppend.value.seq, 1)
  assert.equal(otherAppend.value.rev, 2)
  assert.equal(otherAppend.value.pointerId, created2.value.pointerId)
  assert.notEqual(otherAppend.value.pointerId, created.value.pointerId)
  expectPointerCode(await createLog(pointer, graph2.taskId, 'budget-create-2', ownerExec), 'CONFLICT', '第二张图已有 Log 新号 create')
  const list2 = await open({ id: base2, limit: 10 }, ownerExec)
  assert.equal(list2.value.found, true)
  assert.equal(list2.value.throughSeq, 1)
  assert.equal(list2.value.items.length, 1)
  assert.equal(list2.value.items[0].targetId, otherTarget.id)
  // 第一张图的 Log 不受影响。
  const ins1 = (await pointer({ action: 'inspect', id: base }, ownerExec)).value
  assert.equal(ins1.throughSeq, 26)
  assert.equal(ins1.rev, 27)
  assert.equal(ins1.closed, false)
});
