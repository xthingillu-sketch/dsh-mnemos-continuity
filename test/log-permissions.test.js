// test/log-permissions.test.js — acl 分工：P3 Log T08/T10 权限与生命周期权限面。
// 仅用 mkdtemp 合成库与真实 MemoryStore/PointerStore 及工具工厂；不读真实数据、不改真实系统。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore } from '../src/pointer-store.js'
import { checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

const peer = '@deepseek-ai/schemastery'
const hostRequire = process.versions.electron && process.env.DSH_INSTALL_DIR
  ? createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json')) : null
const fromHost = (name) => import(pathToFileURL(hostRequire.resolve(name)).href)
const host = hostRequire ? await fromHost('@deepseek-ai/dsh-tools') : null
let schemaUrl
if (hostRequire) {
  schemaUrl = pathToFileURL(path.join(path.dirname(hostRequire.resolve(peer)), 'index.mjs')).href
} else {
  try { createRequire(import.meta.url).resolve(peer) } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    const shim = `const schema = new Proxy(() => schema, { get(_, key) {
      if (key === 'then') return undefined; return schema; } }); export default schema;`
    schemaUrl = `data:text/javascript,${encodeURIComponent(shim)}`
  }
}
const hooks = schemaUrl && registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier === peer ? { url: schemaUrl, shortCircuit: true } : nextResolve(specifier, context)
} })
const entry = process.env.MNEMOS_HOST_TEST_ENTRY
  ? pathToFileURL(path.resolve(process.env.MNEMOS_HOST_TEST_ENTRY)).href : '../src/index.js'
const { makeOpenTool, makePointerTool } = await import(entry).finally(() => hooks?.deregister())

const OWNER = 'acl-owner'
const W1 = 'acl-worker-1'
const W2 = 'acl-worker-2'
const W3 = 'acl-worker-3'
const REV = 'acl-reviewer'
const OUT = 'acl-outsider'
const MAINT = 'acl-maint'
const OTHER = 'acl-other-owner'
const FOREIGN = 'acl-foreign-author'
const exec = (id) => ({ agent: { session: { id } } })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const logId = (taskId) => 'ptr:task/' + taskId + '/discussion'
const createLog = (taskId, opId) => ({ action: 'create', id: logId(taskId), type: 'log', opId })
const appendTo = (taskId, target, opId, replyTo) => ({ action: 'append', id: logId(taskId), target, opId,
  ...(replyTo !== undefined ? { replyTo } : {}) })
const closeLog = (taskId, expectedRev, opId) => ({ action: 'close', id: logId(taskId), expectedRev, opId })
const inspectLog = (taskId) => ({ action: 'inspect', id: logId(taskId) })
const pick = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]))

function assertNoLeak(result, secrets) {
  const serialized = JSON.stringify(result.value)
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, 'value leaked: ' + secret)
    assert.equal(result.text.includes(secret), false, 'text leaked: ' + secret)
  }
}

async function tempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-log-acl-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  return { root, file: path.join(root, 'memory.json') }
}

async function makeHarness(file, { store: existing = null, extraMaintainers = [] } = {}) {
  const store = existing || new MemoryStore(file)
  const pointers = new PointerStore(file)
  const marks = []
  const warnings = []
  const maintainers = [MAINT, ...extraMaintainers]
  const guarded = (tool) => {
    if (host) {
      host.assertSupportedJsonSchema(tool.parameters)
      host.assertSupportedJsonSchema(tool.output.schema)
    }
    return withToolOutputGate(tool, { onWarn: (warning) => warnings.push(warning) })
  }
  const openTool = guarded(makeOpenTool(store, { markSeen: (...args) => marks.push(args) }, pointers, maintainers))
  const manageTool = guarded(makePointerTool(store, pointers, maintainers))
  const run = (tool) => async (args, actor) => {
    const value = await tool.execute(args, actor)
    assert.deepEqual(warnings, [], 'tool output gate warned')
    assert.deepEqual(checkToolOutput(tool.name, value), { ok: true, errors: [] }, 'bad output shape: ' + JSON.stringify(value))
    if (host) assert.deepEqual(host.validateJsonSchemaValue(tool.output.schema, value, 'value'), [])
    const blocks = tool.output.render(args, value)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    return { value, text: blocks[0].text }
  }
  return { store, pointers, file, open: run(openTool), manage: run(manageTool), marks, warnings }
}

async function openGraph(store, { owner = OWNER, assignments = [{ id: 'a', task: '提出方案' }], reviewGates = [], goal = 'acl synthesized task' } = {}) {
  const opened = await store.openTask({ goal, assignments, reviewGates, sessionId: owner })
  assert.equal(opened.ok, true, 'openTask failed: ' + JSON.stringify(opened))
  return opened
}

async function bindWorker(store, taskId, assign, worker) {
  const bound = await store.updateTask({ taskId, assign, status: 'pending', workerSessionId: worker, sessionId: OWNER })
  assert.equal(bound.ok, true, 'bind failed: ' + JSON.stringify(bound))
  return bound
}

async function writeTarget(store, taskId, sessionId, summary, { content, tags, source } = {}) {
  return store.remember({
    summary,
    content: content ?? (summary + ' 的正文，不应进目录。'),
    taskId,
    tags: tags ?? ['task:' + taskId],
    sessionId,
    ...(source ? { source } : {}),
  })
}

test('T08 权限：真实合成图仅创建者/当前 pending 绑定工作者可写，评审只读，冒名与他任务统一 UNAVAILABLE', async (t) => {
  const { root, file } = await tempRoot(t)
  const h = await makeHarness(file)
  const { store, open, manage, marks } = h
  const opened = await openGraph(store, {
    assignments: [{ id: 'a', task: '方案' }, { id: 'b', task: '反例' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: 'acl', required: true }],
  })
  const taskId = opened.taskId
  await bindWorker(store, taskId, 'a', W1)
  await bindWorker(store, taskId, 'b', W2)
  const other = await openGraph(store, { owner: OTHER, assignments: [{ id: 'x', task: '私活' }], goal: 'other task' })
  const otherLog = logId(other.taskId)

  // 真实评审批次：assign-reviewer → approve-plan → owner submit，产生 review-event。
  assert.equal((await store.taskGate({ taskId, action: 'assign-reviewer', sessionId: OWNER, reviewerSessionId: REV })).ok, true)
  const planVersion = store.findTaskGraph(taskId).task.review.planVersion
  assert.equal((await store.taskGate({ taskId, action: 'approve-plan', sessionId: REV, planVersion })).ok, true)

  const ownerRec = await writeTarget(store, taskId, OWNER, '甲方方案的私密标题', { content: '甲方方案正文-不应外泄' })
  const w1Rec = await writeTarget(store, taskId, W1, '乙方反例的私密标题', { content: '乙方反例正文-不应外泄' })
  const w1External = await writeTarget(store, taskId, W1, '外部合成的标题', { content: '外部合成正文', source: 'external' })
  const revRec = await writeTarget(store, taskId, REV, '评审自己的记录')
  const foreignRec = await writeTarget(store, taskId, FOREIGN, '第三人同图记录')
  const untaggedW1 = await writeTarget(store, taskId, W1, '乙方缺标签记录', { tags: [] })
  const deprecatedW1 = await writeTarget(store, taskId, W1, '乙方将作废记录')
  const otherRec = await writeTarget(store, other.taskId, OTHER, '他任务的私密标题', { content: '他任务正文' })
  const foreignDep = await writeTarget(store, taskId, FOREIGN, '第三人将作废记录')
  await store.deprecate([foreignDep.id])
  assert.equal((await store.taskGate({ taskId, action: 'submit', gateId: 'G1', sessionId: OWNER, claims: 'acl submit', evidenceIds: [ownerRec.id] })).ok, true)
  const reviewEvent = [...store.memories.values()].find((m) => m.kind === 'task-review-event')
  assert.ok(reviewEvent, 'expected a real task-review-event record')
  const w1Handoff = await store.submitHandoff({ taskId, assign: 'a', summary: 'w1 handoff', content: 'w1 handoff content', sessionId: W1 })
  assert.equal(w1Handoff.ok, true, JSON.stringify(w1Handoff))
  await store.deprecate([deprecatedW1.id])

  // 无权调用者发起 create 一律 UNAVAILABLE，且不能建 sidecar。
  const beforeFiles = (await readdir(root)).sort()
  for (const [actor, args] of [
    [W1, createLog(taskId, 'w1-create')],
    [REV, createLog(taskId, 'rev-create')],
    [OUT, createLog(taskId, 'out-create')],
    [MAINT, createLog(taskId, 'maint-create')],
    [OTHER, createLog(taskId, 'other-create')],
    [OWNER, createLog(other.taskId, 'owner-other-create')],
    [MAINT, createLog(other.taskId, 'maint-other-create')],
  ]) assert.deepEqual((await manage(args, exec(actor))).value, { ok: false, code: 'UNAVAILABLE' })
  // 只允许 ptr:task/<taskId>/discussion；其余路径/私域/修订前缀/非 Log 动作在落库前拒绝。
  for (const [actor, args, code] of [
    [OWNER, { action: 'create', id: 'ptr:task/' + taskId + '/notes', type: 'log', opId: 'bad-path' }, 'INVALID_REF'],
    [OWNER, { action: 'create', id: 'ptr:global/map/acl', type: 'log', opId: 'bad-global' }, 'INVALID_ARGS'],
    [OWNER, { action: 'create', id: 'ptr:session/map/acl', type: 'log', opId: 'bad-session' }, 'INVALID_ARGS'],
    [OWNER, { action: 'create', id: logId(taskId) + '@1', type: 'log', opId: 'bad-rev' }, 'INVALID_REF'],
    [OWNER, { action: 'set', id: logId(taskId), target: ownerRec.id, expectedRev: 1, opId: 'set-log' }, 'INVALID_ARGS'],
    [OWNER, { action: 'put', id: logId(taskId), key: 'k', target: ownerRec.id, expectedKeyRev: 0, opId: 'put-log' }, 'INVALID_ARGS'],
    [OWNER, createLog('t-missing', 'missing-task'), 'UNAVAILABLE'],
  ]) assert.deepEqual((await manage(args, exec(actor))).value, { ok: false, code }, JSON.stringify(args))
  assert.deepEqual((await manage({ action: 'create', id: 'ptr:task/' + taskId, type: 'log', opId: 'no-discussion' }, exec(OWNER))).value, { ok: false, code: 'INVALID_REF' })
  assert.deepEqual((await readdir(root)).sort(), beforeFiles, 'denied calls must not create a sidecar database')

  // 主会话建立公共讨论：空表 rev1/throughSeq0。
  const createArgs = createLog(taskId, 'create-1')
  const created = (await manage(createArgs, exec(OWNER))).value
  assert.match(created.pointerId, UUID_RE)
  const pointerId = created.pointerId
  assert.deepEqual(pick(created, ['ok', 'rev', 'throughSeq', 'closed', 'opId']), { ok: true, rev: 1, throughSeq: 0, closed: false, opId: 'create-1' })
  assert.deepEqual((await manage(createArgs, exec(OWNER))).value, created, 'same-author same-args create replay returns original receipt')
  assert.deepEqual((await manage(appendTo(taskId, ownerRec.id, 'create-1'), exec(OWNER))).value, { ok: false, code: 'OP_REUSED' })
  assert.deepEqual((await manage(createLog(taskId, 'create-1'), exec(W1))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.ok((await readdir(root)).length > beforeFiles.length, 'authorized create creates the sidecar')
  for (const actor of [OWNER, OUT, MAINT, REV]) {
    assert.deepEqual((await manage(inspectLog(taskId), exec(actor))).value, { ok: true, type: 'log', pointerId, rev: 1, throughSeq: 0, closed: false })
  }

  // 主会话与绑定工作者追加；序号从 1 单调无洞。
  const ownerAppendArgs = appendTo(taskId, ownerRec.id, 'op-1')
  const a1 = (await manage(ownerAppendArgs, exec(OWNER))).value
  assert.deepEqual(pick(a1, ['ok', 'pointerId', 'opId', 'rev', 'seq', 'targetId']), { ok: true, pointerId, opId: 'op-1', rev: 2, seq: 1, targetId: ownerRec.id })
  assert.equal(Object.hasOwn(a1, 'replyTo'), false)
  const w1Args = appendTo(taskId, w1Rec.id, 'w1-op-1', 1)
  const a2 = (await manage(w1Args, exec(W1))).value
  assert.deepEqual(pick(a2, ['ok', 'pointerId', 'opId', 'rev', 'seq', 'targetId', 'replyTo']), { ok: true, pointerId, opId: 'w1-op-1', rev: 3, seq: 2, targetId: w1Rec.id, replyTo: 1 })
  assert.deepEqual((await manage(w1Args, exec(W1))).value, a2, 'idempotent replay returns identical receipt')
  assert.deepEqual((await manage(appendTo(taskId, w1External.id, 'w1-op-1'), exec(W1))).value, { ok: false, code: 'OP_REUSED' })

  // 追加目标：必须真实存在、名义作者为当前会话、带精确 task 标签，且排除图/handoff/review-event/他任务。
  for (const [args, code] of [
    [appendTo(taskId, ownerRec.id, 'bad-owner-target'), 'INVALID_TARGET'],
    [appendTo(taskId, foreignRec.id, 'bad-foreign-target'), 'INVALID_TARGET'],
    [appendTo(taskId, foreignDep.id, 'bad-foreign-deprecated-target'), 'INVALID_TARGET'],
    [appendTo(taskId, untaggedW1.id, 'bad-untagged-target'), 'INVALID_TARGET'],
    [appendTo(taskId, opened.graphId, 'bad-graph-target'), 'INVALID_TARGET'],
    [appendTo(taskId, w1Handoff.handoffId, 'bad-handoff-target'), 'INVALID_TARGET'],
    [appendTo(taskId, reviewEvent.id, 'bad-review-target'), 'INVALID_TARGET'],
    [appendTo(taskId, otherRec.id, 'bad-other-target'), 'INVALID_TARGET'],
    [appendTo(taskId, 'not-a-uuid', 'bad-uuid-target'), 'INVALID_TARGET'],
    [appendTo(taskId, deprecatedW1.id, 'bad-deprecated-target'), 'TARGET_DEPRECATED'],
    [appendTo(taskId, '00000000-0000-4000-8000-000000000000', 'bad-missing-target'), 'TARGET_MISSING'],
  ]) assert.deepEqual((await manage(args, exec(W1))).value, { ok: false, code }, 'target case ' + args.opId)
  for (const badReply of [0, -1, 3, '1', 1.5, 99]) {
    const result = (await manage(appendTo(taskId, w1Rec.id, 'bad-reply-' + String(badReply), badReply), exec(W1))).value
    assert.equal(result.ok, false, 'reply ' + String(badReply))
    assert.equal(result.code, 'INVALID_REPLY', 'reply ' + String(badReply))
  }
  // 主会话也不能把图 UUID / 工作者交接回执当目标（讨论不替代、不吸收交接）。
  assert.deepEqual((await manage(appendTo(taskId, opened.graphId, 'owner-graph-target'), exec(OWNER))).value, { ok: false, code: 'INVALID_TARGET' })
  assert.deepEqual((await manage(appendTo(taskId, w1Handoff.handoffId, 'owner-handoff-target'), exec(OWNER))).value, { ok: false, code: 'INVALID_TARGET' })
  // 所有被拒写入都不占号：仍为 rev3/throughSeq2。
  assert.deepEqual((await manage(inspectLog(taskId), exec(W1))).value, { ok: true, type: 'log', pointerId, rev: 3, throughSeq: 2, closed: false })
  // 正常追加外部来源目标。
  const a3 = (await manage(appendTo(taskId, w1External.id, 'w1-op-ext', 1), exec(W1))).value
  assert.deepEqual(pick(a3, ['ok', 'opId', 'rev', 'seq', 'targetId', 'replyTo']), { ok: true, opId: 'w1-op-ext', rev: 4, seq: 3, targetId: w1External.id, replyTo: 1 })

  // 冒名：宿主身份只来自 exec，参数夹带 sessionId/actor/maintainer 一律拒绝。
  for (const [actor, args] of [
    [OUT, { ...appendTo(taskId, w1Rec.id, 'spoof-1'), sessionId: W1 }],
    [OUT, { ...appendTo(taskId, w1Rec.id, 'spoof-2'), actor: W1 }],
    [W1, { ...appendTo(taskId, w1Rec.id, 'spoof-3'), sessionId: OWNER }],
    [OWNER, { ...createLog(taskId, 'spoof-4'), maintainer: true }],
    [W1, { id: logId(taskId), action: 'inspect', sessionId: OWNER }],
  ]) assert.deepEqual((await manage(args, exec(actor))).value, { ok: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await open({ id: logId(taskId), sessionId: OWNER }, exec(OUT))).value, { found: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage(appendTo(taskId, w1Rec.id, 'no-session'), {})).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(appendTo(taskId, w1Rec.id, 'no-session-2'), { agent: { session: {} } })).value, { ok: false, code: 'UNAVAILABLE' })

  // 指定评审只读：可读集合/单条/管理读动作，不能写。
  const revOpen = await open({ id: logId(taskId) }, exec(REV))
  assert.equal(revOpen.value.kind, 'collection')
  assert.equal(revOpen.value.type, 'log')
  assert.equal(revOpen.value.pointerId, pointerId)
  assert.equal(revOpen.value.closed, false)
  assert.equal(revOpen.value.mode, 'live')
  assert.equal(revOpen.value.throughSeq, 3)
  assert.deepEqual(revOpen.value.items.map((item) => [item.seq, item.actorSessionId, item.targetId, item.source, item.summary]), [
    [1, OWNER, ownerRec.id, 'internal', ownerRec.summary],
    [2, W1, w1Rec.id, 'internal', w1Rec.summary],
    [3, W1, w1External.id, 'external', w1External.summary],
  ])
  assert.equal(revOpen.value.items[1].replyTo, 1)
  assert.equal(revOpen.value.items[2].replyTo, 1)
  assert.match(revOpen.text, /外部信息，未验证前不可直接采信/)
  assert.equal(JSON.stringify(revOpen.value).includes(w1Rec.detail), false)
  const revList = (await manage({ action: 'list', id: logId(taskId) }, exec(REV))).value
  assert.equal(revList.ok, true)
  assert.deepEqual(revList.items, revOpen.value.items)
  const revHistory = (await manage({ action: 'history', id: logId(taskId) }, exec(REV))).value
  assert.equal(revHistory.ok, true)
  assert.equal(revHistory.kind, 'collection')
  const revFreeze = (await manage({ action: 'freeze', id: logId(taskId) }, exec(REV))).value
  assert.equal(revFreeze.ok, true)
  assert.equal(revFreeze.mode, 'pinned')
  assert.equal(revFreeze.throughSeq, 3)
  for (const args of [createLog(taskId, 'rev-new'), appendTo(taskId, revRec.id, 'rev-append'), closeLog(taskId, 4, 'rev-close')]) {
    assert.deepEqual((await manage(args, exec(REV))).value, { ok: false, code: 'UNAVAILABLE' })
  }

  // 评审兼任绑定工作者：评审身份优先，仍只读。
  const dual = await openGraph(store, {
    assignments: [{ id: 'a', task: '兼任' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: 'dual', required: true }],
    goal: 'reviewer also worker',
  })
  await bindWorker(store, dual.taskId, 'a', REV)
  assert.equal((await store.taskGate({ taskId: dual.taskId, action: 'assign-reviewer', sessionId: OWNER, reviewerSessionId: REV })).ok, true)
  const dualRec = await writeTarget(store, dual.taskId, REV, '兼任者的记录')
  assert.equal((await manage(createLog(dual.taskId, 'dual-create'), exec(OWNER))).value.ok, true)
  assert.deepEqual((await manage(appendTo(dual.taskId, dualRec.id, 'dual-append'), exec(REV))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.equal((await open({ id: logId(dual.taskId) }, exec(REV))).value.kind, 'collection')

  // 未绑定、曾在维护名单、他图主会话：可读已发讨论，但不能修改。
  const base = logId(taskId)
  for (const actor of [OUT, MAINT, OTHER]) {
    for (const id of [base, base + '#1', base + '@2']) {
      assert.deepEqual((await open({ id }, exec(actor))).value, (await open({ id }, exec(OWNER))).value)
    }
    for (const action of ['inspect', 'list', 'history', 'freeze']) {
      const result = await manage({ action, id: base }, exec(actor))
      assert.equal(result.value.ok, true, actor + ' ' + action)
      assert.deepEqual(result.value, (await manage({ action, id: base }, exec(OWNER))).value)
    }
    for (const args of [createLog(taskId, 'actor-new'), appendTo(taskId, otherRec.id, 'actor-append'), closeLog(taskId, 4, 'actor-close')]) {
      assert.deepEqual((await manage(args, exec(actor))).value, { ok: false, code: 'UNAVAILABLE' }, actor + ' ' + args.action)
    }
  }
  // 未创建的讨论没有共享数据。
  assert.deepEqual((await open({ id: 'ptr:task/t-missing/discussion' }, exec(OUT))).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(inspectLog('t-missing'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.ok((await open({ id: otherLog }, exec(OUT))).value.found === false)
  // 他图主人只能管自己的讨论；不能拿本图记录当目标。
  assert.equal((await manage(createLog(other.taskId, 'other-owner-create'), exec(OTHER))).value.ok, true)
  assert.equal((await manage(inspectLog(other.taskId), exec(OWNER))).value.ok, true)
  assert.deepEqual((await manage(appendTo(other.taskId, ownerRec.id, 'cross-append'), exec(OTHER))).value, { ok: false, code: 'INVALID_TARGET' })

  // 单条/修订失败码与成功展开形状。
  assert.deepEqual((await open({ id: base + '#99' }, exec(OWNER))).value, { found: false, code: 'REV_UNAVAILABLE' })
  assert.deepEqual((await open({ id: base + '@99' }, exec(OWNER))).value, { found: false, code: 'REV_UNAVAILABLE' })
  assert.deepEqual((await manage({ action: 'list', id: base + '#1' }, exec(OWNER))).value, { ok: false, code: 'INVALID_REF' })
  assert.deepEqual((await manage({ action: 'freeze', id: base + '#1' }, exec(OWNER))).value, { ok: false, code: 'INVALID_REF' })
  const one = await open({ id: base + '#2' }, exec(OWNER))
  assert.equal(one.value.found, true)
  assert.equal(one.value.id, w1Rec.id)
  assert.equal(one.value.detail, w1Rec.detail)
  assert.deepEqual(one.value.resolution, { pointerId, rev: 3, mode: 'live', targetId: w1Rec.id, seq: 2 })
  const extOne = await open({ id: base + '#3' }, exec(W1))
  assert.equal(extOne.value.found, true)
  assert.equal(extOne.value.id, w1External.id)
  assert.equal(extOne.value.source, 'external')
  assert.match(extOne.text, /未验证前不可直接采信/)
  // 目录读取不触发记忆已读/recency 写入。
  assert.deepEqual(marks, [], 'Log reads must not mark memory as seen')
  const memAfterAllReads = await readFile(file, 'utf8')
  await open({ id: base }, exec(REV))
  await open({ id: base + '#1' }, exec(REV))
  await manage({ action: 'freeze', id: base }, exec(REV))
  assert.equal(await readFile(file, 'utf8'), memAfterAllReads, 'Log reads must not rewrite memory.json')
  assert.deepEqual(marks, [])
})

test('T08 移除与权限重检：完成或阻塞后不可写或重放，但仍可读新讨论', async (t) => {
  const { file } = await tempRoot(t)
  const h = await makeHarness(file)
  const { store, open, manage } = h
  const opened = await openGraph(store, { assignments: [{ id: 'a', task: '甲' }, { id: 'b', task: '乙' }, { id: 'c', task: '丙' }] })
  const taskId = opened.taskId
  await bindWorker(store, taskId, 'a', W1)
  await bindWorker(store, taskId, 'b', W2)
  const base = logId(taskId)
  const t1 = await writeTarget(store, taskId, OWNER, '一号标题')
  const t2 = await writeTarget(store, taskId, W1, '二号标题')
  const t3 = await writeTarget(store, taskId, OWNER, '三号标题')
  const t4 = await writeTarget(store, taskId, OWNER, '四号标题')
  const t5 = await writeTarget(store, taskId, OWNER, '五号标题')
  const created = (await manage(createLog(taskId, 'create-1'), exec(OWNER))).value
  assert.equal(created.ok, true)
  const pointerId = created.pointerId
  assert.equal((await manage(appendTo(taskId, t1.id, 'op-1'), exec(OWNER))).value.seq, 1)
  const w1OldArgs = appendTo(taskId, t2.id, 'w1-old')
  assert.equal((await manage(w1OldArgs, exec(W1))).value.seq, 2)
  assert.equal((await manage(appendTo(taskId, t3.id, 'op-3'), exec(OWNER))).value.seq, 3)
  assert.equal((await manage(appendTo(taskId, t4.id, 'op-4'), exec(OWNER))).value.seq, 4)
  // 撤权前各读者已拿到的首屏游标。
  const w2First = await open({ id: base, limit: 1 }, exec(W2))
  assert.equal(w2First.value.items.length, 1)
  assert.equal(w2First.value.throughSeq, 4)
  assert.ok(w2First.value.nextCursor)
  const ownerFirst = await open({ id: base, limit: 1 }, exec(OWNER))
  assert.ok(ownerFirst.value.nextCursor)

  // 移除路径 1：绑定工作者提交真实回执并被采用为 done。
  const handoff = await store.submitHandoff({ taskId, assign: 'a', summary: 'w1 handoff', content: 'w1 handoff content', sessionId: W1 })
  assert.equal(handoff.ok, true, JSON.stringify(handoff))
  // 讨论条目不是交接：W1 在日志里发过言后，分工仍是 pending、handoffId 仍为空。
  const beforeAdopt = store.findTaskGraph(taskId).task.assignments.find((item) => item.id === 'a')
  assert.equal(beforeAdopt.status, 'pending')
  assert.equal(beforeAdopt.handoffId, null)
  const done = await store.updateTask({ taskId, assign: 'a', status: 'done', handoffId: handoff.handoffId, sessionId: OWNER })
  assert.equal(done.ok, true, JSON.stringify(done))
  // 移除路径 2：绑定工作者变为 blocked（非 pending）。
  const blocked = await store.updateTask({ taskId, assign: 'b', status: 'blocked', sessionId: OWNER })
  assert.equal(blocked.ok, true, JSON.stringify(blocked))
  // 未绑定分工 c 一直无权。
  const unbound = await writeTarget(store, taskId, OUT, '未绑定者自己的记录')

  // done 的 W1：新写和重放拒绝；作为同库读者仍可浏览。
  assert.deepEqual((await manage(appendTo(taskId, t2.id, 'w1-after-done'), exec(W1))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(w1OldArgs, exec(W1))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.equal((await manage(inspectLog(taskId), exec(W1))).value.pointerId, pointerId)
  for (const args of [{ id: base }, { id: base + '#2' }, { id: base + '@2' }, { id: base, limit: 1 }]) {
    const result = await open(args, exec(W1))
    assert.equal(result.value.found, true)
    assert.deepEqual(result.value, (await open(args, exec(OWNER))).value, JSON.stringify(args))
  }
  // blocked 的 W2：续页与只读权限保留。
  const w2Continue = await open({ id: base, cursor: w2First.value.nextCursor }, exec(W2))
  assert.deepEqual(w2Continue.value.items.map((entry) => entry.seq), [2, 3, 4])
  assert.equal((await open({ id: base }, exec(W2))).value.found, true)
  assert.deepEqual((await manage(appendTo(taskId, t1.id, 'w2-after-blocked'), exec(W2))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.equal((await manage({ action: 'list', id: base }, exec(W2))).value.ok, true)
  // 未绑定/冒名顶替 W1 的会话同样 UNAVAILABLE（不能借用旧回执）。
  assert.deepEqual((await manage(w1OldArgs, exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(appendTo(taskId, unbound.id, 'out-after-claim'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })

  // 主会话不受移除影响：旧权限仍在，旧首屏游标仍可续页且冻结上界不变。
  const ownerContinue = await open({ id: base, cursor: ownerFirst.value.nextCursor }, exec(OWNER))
  assert.equal(ownerContinue.value.throughSeq, 4)
  assert.equal(ownerContinue.value.items[0].seq, 2)
  assert.equal((await manage(appendTo(taskId, t5.id, 'op-5'), exec(OWNER))).value.seq, 5)
  const ownerAll = await open({ id: base }, exec(OWNER))
  assert.equal(ownerAll.value.items.length, 5)
  assert.equal(ownerAll.value.throughSeq, 5)
  // W1 的旧记录仍留在日志中，只是 W1 本人无权再读。
  assert.equal(ownerAll.value.items[1].actorSessionId, W1)
  assert.deepEqual((await manage(inspectLog(taskId), exec(OWNER))).value, { ok: true, type: 'log', pointerId, rev: 6, throughSeq: 5, closed: false })
})

test('T08/T07 失效标题：作废/硬删目标的 live 页、续页、单条与冻结页均不返回标题、正文或 UUID', async (t) => {
  const { file } = await tempRoot(t)
  const h = await makeHarness(file)
  const { store, open, manage, marks } = h
  const opened = await openGraph(store, { assignments: [{ id: 'a', task: '失效目标' }] })
  const taskId = opened.taskId
  await bindWorker(store, taskId, 'a', W1)
  const base = logId(taskId)
  const t1 = await writeTarget(store, taskId, OWNER, '正常标题一')
  const t2 = await writeTarget(store, taskId, W1, '将被作废的标题二', { content: '作废正文二-机密' })
  const t3 = await writeTarget(store, taskId, W1, '将被硬删的标题三', { content: '硬删正文三-机密', source: 'external' })
  const created = (await manage(createLog(taskId, 'create-1'), exec(OWNER))).value
  assert.equal(created.ok, true)
  const pointerId = created.pointerId
  assert.equal((await manage(appendTo(taskId, t1.id, 's1'), exec(OWNER))).value.seq, 1)
  assert.equal((await manage(appendTo(taskId, t2.id, 's2'), exec(W1))).value.seq, 2)
  assert.equal((await manage(appendTo(taskId, t3.id, 's3'), exec(W1))).value.seq, 3)

  // 失效前：外部来源在目录里保留并带警告，正文不复制进目录。
  const pre = await open({ id: base }, exec(OWNER))
  assert.deepEqual(pre.value.items.map((item) => [item.seq, item.targetId, item.source, item.summary]), [
    [1, t1.id, 'internal', t1.summary],
    [2, t2.id, 'internal', t2.summary],
    [3, t3.id, 'external', t3.summary],
  ])
  assert.match(pre.text, /外部信息，未验证前不可直接采信/)
  assert.equal(pre.text.includes(t2.detail), false)
  assert.equal(pre.text.includes(t3.detail), false)
  // 首屏 limit1 冻结 throughSeq=3，随后目标才被作废/硬删。
  const first = await open({ id: base, limit: 1 }, exec(OWNER))
  assert.equal(first.value.throughSeq, 3)
  assert.equal(first.value.items.length, 1)
  assert.equal(first.value.items[0].seq, 1)
  assert.equal(first.value.hasMore, true)
  assert.ok(first.value.nextCursor)
  await store.deprecate([t2.id])
  await store.delete(t3.id)

  const secrets = [t2.id, t3.id, t2.summary, t3.summary, t2.detail, t3.detail, '将被作废的标题二', '将被硬删的标题三']
  const second = await open({ id: base, limit: 1, cursor: first.value.nextCursor }, exec(OWNER))
  assert.equal(second.value.throughSeq, 3)
  assert.equal(second.value.items.length, 1)
  assert.equal(second.value.items[0].seq, 2)
  assert.equal(second.value.items[0].code, 'TARGET_DEPRECATED')
  for (const key of ['targetId', 'summary', 'source']) assert.equal(Object.hasOwn(second.value.items[0], key), false, 'deprecated item must omit ' + key)
  assert.equal(second.value.hasMore, true)
  assertNoLeak(second, secrets)
  const third = await open({ id: base, limit: 1, cursor: second.value.nextCursor }, exec(OWNER))
  assert.equal(third.value.items.length, 1)
  assert.equal(third.value.items[0].seq, 3)
  assert.equal(third.value.items[0].code, 'TARGET_MISSING')
  for (const key of ['targetId', 'summary', 'source']) assert.equal(Object.hasOwn(third.value.items[0], key), false, 'missing item must omit ' + key)
  assert.equal(third.value.hasMore, false)
  assert.equal(Object.hasOwn(third.value, 'nextCursor'), false)
  assertNoLeak(third, secrets)

  // 新开的 live 列表同样实时重验目标，不返回失效目标的标题/UUID。
  const live = await open({ id: base }, exec(OWNER))
  assert.deepEqual(live.value.items.map((item) => [item.seq, item.code ?? item.targetId]), [[1, t1.id], [2, 'TARGET_DEPRECATED'], [3, 'TARGET_MISSING']])
  assertNoLeak(live, secrets)
  const listed = await manage({ action: 'list', id: base }, exec(OWNER))
  assert.equal(listed.value.ok, true)
  assertNoLeak(listed, secrets)
  const historyList = await manage({ action: 'history', id: base }, exec(OWNER))
  assert.equal(historyList.value.ok, true)
  assertNoLeak(historyList, secrets)
  // 单条 live #seq：存活可开，失效失败且不泄露。
  for (const [suffix, code] of [['#2', 'TARGET_DEPRECATED'], ['#3', 'TARGET_MISSING']]) {
    const failed = await open({ id: base + suffix }, exec(OWNER))
    assert.deepEqual(failed.value, { found: false, code })
    assertNoLeak(failed, secrets)
  }
  const alive = await open({ id: base + '#1' }, exec(OWNER))
  assert.equal(alive.value.found, true)
  assert.equal(alive.value.id, t1.id)
  // @rev 冻结清单：映射固定在当时，但正文/标题/UUID 仍按当前可读性重验。
  const pinnedId = base + '@4'
  const pinOpen = await open({ id: pinnedId }, exec(OWNER))
  assert.equal(pinOpen.value.mode, 'pinned')
  assert.equal(pinOpen.value.rev, 4)
  assert.equal(pinOpen.value.throughSeq, 3)
  assert.deepEqual(pinOpen.value.items.map((item) => [item.seq, item.code ?? item.targetId]), [[1, t1.id], [2, 'TARGET_DEPRECATED'], [3, 'TARGET_MISSING']])
  assertNoLeak(pinOpen, secrets)
  const freeze = await manage({ action: 'freeze', id: pinnedId }, exec(OWNER))
  assert.equal(freeze.value.ok, true)
  assert.equal(freeze.value.mode, 'pinned')
  assert.equal(freeze.value.throughSeq, 3)
  assertNoLeak(freeze, secrets)
  for (const [suffix, code] of [['@4#2', 'TARGET_DEPRECATED'], ['@4#3', 'TARGET_MISSING']]) {
    const failed = await open({ id: base + suffix }, exec(OWNER))
    assert.deepEqual(failed.value, { found: false, code })
    assertNoLeak(failed, secrets)
  }
  const pinnedAlive = await open({ id: base + '@4#1' }, exec(OWNER))
  assert.equal(pinnedAlive.value.found, true)
  assert.equal(pinnedAlive.value.id, t1.id)
  assert.deepEqual(pinnedAlive.value.resolution, { pointerId, rev: 4, mode: 'pinned', targetId: t1.id, seq: 1 })
  // 失效之后追加仍只向当时映射之外增长；旧 @rev 冻结不包含新条目。
  assert.equal((await manage(appendTo(taskId, t1.id, 's4'), exec(OWNER))).value.seq, 4)
  const laterPin = await open({ id: pinnedId }, exec(OWNER))
  assert.equal(laterPin.value.throughSeq, 3)
  assert.equal(laterPin.value.items.length, 3)
  const newest = await open({ id: base + '#4' }, exec(OWNER))
  assert.equal(newest.value.id, t1.id)
  assert.deepEqual(marks, [])
})

test('T10 显式关闭：仅主会话可关、CAS 冲突；封后新写 CLOSED、旧同参重放原回执、成员仍可读', async (t) => {
  const { file } = await tempRoot(t)
  const h = await makeHarness(file)
  const { store, open, manage } = h
  const opened = await openGraph(store, {
    assignments: [{ id: 'a', task: '甲' }, { id: 'b', task: '乙' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: 'close', required: true }],
  })
  const taskId = opened.taskId
  await bindWorker(store, taskId, 'a', W1)
  await bindWorker(store, taskId, 'b', W2)
  assert.equal((await store.taskGate({ taskId, action: 'assign-reviewer', sessionId: OWNER, reviewerSessionId: REV })).ok, true)
  const base = logId(taskId)
  const ownerRec = await writeTarget(store, taskId, OWNER, '主会话记录甲')
  const ownerRec2 = await writeTarget(store, taskId, OWNER, '主会话记录乙')
  const w1Rec = await writeTarget(store, taskId, W1, '工作者记录')
  const createArgs = createLog(taskId, 'create-1')
  const createReceipt = (await manage(createArgs, exec(OWNER))).value
  assert.equal(createReceipt.ok, true)
  const pointerId = createReceipt.pointerId
  const ownerArgs = appendTo(taskId, ownerRec.id, 'op-1')
  const ownerReceipt = (await manage(ownerArgs, exec(OWNER))).value
  assert.equal(ownerReceipt.seq, 1)
  const w1Args = appendTo(taskId, w1Rec.id, 'w1-op-1', 1)
  const w1Receipt = (await manage(w1Args, exec(W1))).value
  assert.equal(w1Receipt.seq, 2)
  assert.equal(w1Receipt.rev, 3)

  // 关闭前校验：CAS、必填 expectedRev、坏 opId、仅主会话。
  assert.deepEqual((await manage(closeLog(taskId, 1, 'close-bad'), exec(OWNER))).value, { ok: false, code: 'CONFLICT', currentRev: 3 })
  assert.deepEqual((await manage({ action: 'close', id: base, opId: 'close-missing' }, exec(OWNER))).value, { ok: false, code: 'PRECONDITION_REQUIRED' })
  assert.deepEqual((await manage(closeLog(taskId, 0, 'close-zero'), exec(OWNER))).value, { ok: false, code: 'PRECONDITION_REQUIRED' })
  assert.deepEqual((await manage(closeLog(taskId, 3, ''), exec(OWNER))).value, { ok: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage(appendTo(taskId, ownerRec.id, ''), exec(OWNER))).value, { ok: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage(closeLog(taskId, 3, 'close-w1'), exec(W1))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(closeLog(taskId, 3, 'close-out'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.equal((await manage(inspectLog(taskId), exec(OWNER))).value.closed, false)

  const closed = (await manage(closeLog(taskId, 3, 'close-1'), exec(OWNER))).value
  assert.deepEqual(closed, { ok: true, pointerId, rev: 4, throughSeq: 2, closed: true, opId: 'close-1' })
  assert.deepEqual((await manage(closeLog(taskId, 3, 'close-1'), exec(OWNER))).value, closed, 'same-author same-args close replay')
  // 授权同参旧写重放不受封写影响，返回原回执且不占新号。
  assert.deepEqual((await manage(createArgs, exec(OWNER))).value, createReceipt)
  assert.deepEqual((await manage(ownerArgs, exec(OWNER))).value, ownerReceipt)
  assert.deepEqual((await manage(w1Args, exec(W1))).value, w1Receipt)
  assert.deepEqual((await manage({ ...ownerArgs, target: ownerRec2.id }, exec(OWNER))).value, { ok: false, code: 'OP_REUSED' })
  // 封后新写：合法成员 CLOSED，越权者仍 UNAVAILABLE（不泄露 Log 存在）。
  assert.deepEqual((await manage(appendTo(taskId, ownerRec.id, 'after-close-owner'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(taskId, w1Rec.id, 'after-close-w1'), exec(W1))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(taskId, w1Rec.id, 'after-close-w2'), exec(W2))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage({ action: 'create', id: base, type: 'log', opId: 'after-close-create' }, exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(closeLog(taskId, 4, 'close-again'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(taskId, w1Rec.id, 'after-close-rev'), exec(REV))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(appendTo(taskId, ownerRec.id, 'after-close-out'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(createLog(taskId, 'after-close-out-create'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })

  // 封写后可读：主会话、仍 pending 的工作者、指定评审都能读集合与单条。
  const inspectClosed = { ok: true, type: 'log', pointerId, rev: 4, throughSeq: 2, closed: true }
  assert.deepEqual((await manage(inspectLog(taskId), exec(OWNER))).value, inspectClosed)
  assert.deepEqual((await manage(inspectLog(taskId), exec(REV))).value, inspectClosed)
  for (const actor of [OWNER, W1, REV]) {
    const page = await open({ id: base }, exec(actor))
    assert.equal(page.value.closed, true)
    assert.equal(page.value.mode, 'live')
    assert.equal(page.value.throughSeq, 2)
    assert.equal(page.value.items.length, 2)
    const list = (await manage({ action: 'list', id: base }, exec(actor))).value
    assert.equal(list.ok, true)
    assert.equal(list.closed, true)
    assert.equal((await manage({ action: 'freeze', id: base }, exec(actor))).value.mode, 'pinned')
  }
  const single = await open({ id: base + '#2' }, exec(W1))
  assert.equal(single.value.found, true)
  assert.equal(single.value.id, w1Rec.id)
  assert.equal(single.value.resolution.seq, 2)
  assert.equal(single.value.resolution.mode, 'live')
  const oldPinned = await open({ id: base + '@3#2' }, exec(REV))
  assert.equal(oldPinned.value.found, true)
  assert.equal(oldPinned.value.id, w1Rec.id)
  assert.equal(oldPinned.value.resolution.mode, 'pinned')
  // 同库非成员封后仍可读，不能借封写状态写入。
  assert.equal((await open({ id: base }, exec(OUT))).value.closed, true)
  assert.equal((await open({ id: base + '#1' }, exec(OUT))).value.id, ownerRec.id)
})

test('T10 关图/过期封写：sealTaskLogs 随 CAS 落盘，封后成员只读、追加 CLOSED；评审未过不关图不封写', async (t) => {
  const { file } = await tempRoot(t)
  const h = await makeHarness(file)
  const { store, open, manage } = h

  // --- 图 A：带评审计划；未批准时 closeTask 失败且不封写；expire 仍回收并封写。
  const gA = await openGraph(store, {
    assignments: [{ id: 'a', task: '甲' }, { id: 'b', task: '乙' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: 'acl', required: true }],
    goal: 'review gated graph',
  })
  await bindWorker(store, gA.taskId, 'a', W1)
  await bindWorker(store, gA.taskId, 'b', W2)
  assert.equal((await store.taskGate({ taskId: gA.taskId, action: 'assign-reviewer', sessionId: OWNER, reviewerSessionId: REV })).ok, true)
  const recAOwner = await writeTarget(store, gA.taskId, OWNER, '图A主会话记录')
  const recAW1 = await writeTarget(store, gA.taskId, W1, '图A工作者记录')
  const createA = (await manage(createLog(gA.taskId, 'a-create'), exec(OWNER))).value
  assert.equal(createA.ok, true)
  const pointerA = createA.pointerId
  assert.equal((await manage(appendTo(gA.taskId, recAOwner.id, 'a-1'), exec(OWNER))).value.seq, 1)
  const aW1Args = appendTo(gA.taskId, recAW1.id, 'a-2', 1)
  const aW1Receipt = (await manage(aW1Args, exec(W1))).value
  assert.equal(aW1Receipt.seq, 2)
  const blockedClose = await store.closeTask({ taskId: gA.taskId, conclusion: '未过评审', sessionId: OWNER })
  assert.equal(blockedClose.ok, false)
  assert.match(blockedClose.reason, /评审/)
  assert.notEqual(store.findOpenTask(gA.taskId), null, 'failed close must keep graph open')
  assert.equal((await manage(inspectLog(gA.taskId), exec(OWNER))).value.closed, false)
  assert.equal((await manage(appendTo(gA.taskId, recAOwner.id, 'a-3'), exec(OWNER))).value.seq, 3, 'failed close must not seal the log')
  // 过期前已加载旧图的写者（陈旧内存视图）。
  const staleA = new MemoryStore(file)
  await staleA.ensureLoaded()
  const staleToolsA = await makeHarness(file, { store: staleA })
  const nowA = Date.now() + 10_000_000
  const expiredA = await store.expireTask({ taskId: gA.taskId, now: nowA, maxOpenMs: 1000 })
  assert.equal(expiredA.ok, true, JSON.stringify(expiredA))
  assert.equal(expiredA.expired, true)
  const inspectA = (await manage(inspectLog(gA.taskId), exec(OWNER))).value
  assert.equal(inspectA.closed, true)
  assert.equal(inspectA.throughSeq, 3)
  const expectDiscussionA = { id: logId(gA.taskId), pointerId: pointerA, rev: inspectA.rev, throughSeq: 3, closed: true }
  assert.deepEqual(expiredA.discussion, expectDiscussionA)
  const graphA = store.findTaskGraph(gA.taskId)
  assert.deepEqual(graphA.task.discussion, expectDiscussionA)
  assert.ok(graphA.tags.includes('closed'))
  assert.ok(graphA.tags.includes('expired'))
  assert.equal(graphA.task.reclaimedAt, nowA)
  // 陈旧写者绕过封写失败：strict view 读盘看到 expired，不能新建/追加。
  assert.deepEqual((await staleToolsA.manage(appendTo(gA.taskId, recAOwner.id, 'a-stale-after-expire'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await staleToolsA.manage(createLog(gA.taskId, 'a-stale-create'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  // 封后权限：原 pending 工作者与评审仍可读；新写按角色 CLOSED/UNAVAILABLE。
  for (const actor of [OWNER, W1, W2, REV]) {
    const page = await open({ id: logId(gA.taskId) }, exec(actor))
    assert.equal(page.value.closed, true, 'read after expire by ' + actor)
    assert.equal(page.value.throughSeq, 3)
  }
  assert.deepEqual((await manage(appendTo(gA.taskId, recAOwner.id, 'a-after-expire-owner'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(gA.taskId, recAW1.id, 'a-after-expire-w1'), exec(W1))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(gA.taskId, recAOwner.id, 'a-after-expire-rev'), exec(REV))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(appendTo(gA.taskId, recAOwner.id, 'a-after-expire-out'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(aW1Args, exec(W1))).value, aW1Receipt, 'old write replay survives expire for authorized member')
  assert.equal((await open({ id: logId(gA.taskId) + '#2' }, exec(REV))).value.id, recAW1.id)

  // --- 图 B：无评审闸门，正常 closeTask；陈旧写者同样被挡。
  const gB = await openGraph(store, { assignments: [{ id: 'a', task: '甲' }], goal: 'clean close graph' })
  await bindWorker(store, gB.taskId, 'a', W3)
  const recBOwner = await writeTarget(store, gB.taskId, OWNER, '图B主会话记录')
  const recBW3 = await writeTarget(store, gB.taskId, W3, '图B工作者记录')
  const createB = (await manage(createLog(gB.taskId, 'b-create'), exec(OWNER))).value
  assert.equal(createB.ok, true)
  const pointerB = createB.pointerId
  assert.equal((await manage(appendTo(gB.taskId, recBOwner.id, 'b-1'), exec(OWNER))).value.seq, 1)
  const bW3Args = appendTo(gB.taskId, recBW3.id, 'b-2', 1)
  const bW3Receipt = (await manage(bW3Args, exec(W3))).value
  assert.equal(bW3Receipt.seq, 2)
  assert.deepEqual(await store.expireTask({ taskId: gB.taskId, now: Date.now(), maxOpenMs: 3600_000 }), { ok: false }, 'not due: expire must not seal')
  assert.equal((await manage(inspectLog(gB.taskId), exec(OWNER))).value.closed, false)
  const staleB = new MemoryStore(file)
  await staleB.ensureLoaded()
  const staleToolsB = await makeHarness(file, { store: staleB })
  const closedB = await store.closeTask({ taskId: gB.taskId, conclusion: 'acl clean close', sessionId: OWNER })
  assert.equal(closedB.ok, true, JSON.stringify(closedB))
  const inspectB = (await manage(inspectLog(gB.taskId), exec(OWNER))).value
  assert.equal(inspectB.closed, true)
  assert.equal(inspectB.throughSeq, 2)
  const expectDiscussionB = { id: logId(gB.taskId), pointerId: pointerB, rev: inspectB.rev, throughSeq: 2, closed: true }
  assert.deepEqual(closedB.discussion, expectDiscussionB)
  const graphB = store.findTaskGraph(gB.taskId)
  assert.deepEqual(graphB.task.discussion, expectDiscussionB)
  assert.ok(graphB.tags.includes('closed'))
  assert.equal(graphB.tags.includes('open'), false)
  assert.ok(Number.isSafeInteger(graphB.task.closedAt))
  assert.deepEqual((await staleToolsB.manage(appendTo(gB.taskId, recBOwner.id, 'b-stale-after-close'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await staleToolsB.manage(createLog(gB.taskId, 'b-stale-create'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(gB.taskId, recBOwner.id, 'b-after-close'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(gB.taskId, recBW3.id, 'b-after-close-w3'), exec(W3))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(appendTo(gB.taskId, recBOwner.id, 'b-after-close-out'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  const w3Read = await open({ id: logId(gB.taskId) }, exec(W3))
  assert.equal(w3Read.value.closed, true)
  assert.equal(w3Read.value.mode, 'live')
  assert.equal(w3Read.value.items.length, 2)
  assert.deepEqual((await manage(bW3Args, exec(W3))).value, bW3Receipt)
  assert.deepEqual((await manage(inspectLog(gB.taskId), exec(OUT))).value, inspectB)
  assert.deepEqual((await open({ id: logId(gB.taskId) }, exec(OUT))).value, w3Read.value)
  assert.equal((await store.closeTask({ taskId: gB.taskId, conclusion: 'again', sessionId: OWNER })).ok, false)
})

test('T10 无 Log 旧图：关图/过期不建侧车不加字段；关图后合法创建者与陈旧写者新建均 CLOSED', async (t) => {
  const { root, file } = await tempRoot(t)
  const h = await makeHarness(file)
  const { store, open, manage } = h
  const sidecars = async () => (await readdir(root)).filter((name) => name.includes('task-logs'))
  // --- 旧图 1：无 Log，正常关闭。
  const g1 = await openGraph(store, { assignments: [{ id: 'a', task: '旧图一' }], goal: 'legacy no log close' })
  const stale1 = new MemoryStore(file)
  await stale1.ensureLoaded()
  const staleTools1 = await makeHarness(file, { store: stale1 })
  const closed1 = await store.closeTask({ taskId: g1.taskId, conclusion: 'no log close', sessionId: OWNER })
  assert.equal(closed1.ok, true, JSON.stringify(closed1))
  assert.equal(Object.hasOwn(closed1, 'discussion'), false)
  assert.equal(Object.hasOwn(store.findTaskGraph(g1.taskId).task, 'discussion'), false)
  assert.deepEqual(await sidecars(), [], 'closing a graph without Log must not create a sidecar')
  assert.deepEqual((await staleTools1.manage(createLog(g1.taskId, 'late-create-stale'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(createLog(g1.taskId, 'late-create'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await manage(createLog(g1.taskId, 'late-create-out'), exec(OUT))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await open({ id: logId(g1.taskId) }, exec(OWNER))).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(inspectLog(g1.taskId), exec(OWNER))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual(await sidecars(), [], 'denied creates on closed graph must not create a sidecar')
  // --- 旧图 2：无 Log，超时回收。
  const g2 = await openGraph(store, { assignments: [{ id: 'a', task: '旧图二' }], goal: 'legacy no log expire' })
  const now2 = Date.now() + 10_000_000
  const expired2 = await store.expireTask({ taskId: g2.taskId, now: now2, maxOpenMs: 1000 })
  assert.equal(expired2.ok, true, JSON.stringify(expired2))
  assert.equal(expired2.expired, true)
  assert.equal(Object.hasOwn(expired2, 'discussion'), false)
  assert.equal(Object.hasOwn(store.findTaskGraph(g2.taskId).task, 'discussion'), false)
  assert.deepEqual(await sidecars(), [], 'expiring a graph without Log must not create a sidecar')
  assert.deepEqual((await manage(createLog(g2.taskId, 'late-expired'), exec(OWNER))).value, { ok: false, code: 'CLOSED' })
  assert.deepEqual((await open({ id: logId(g2.taskId) }, exec(OWNER))).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual(await sidecars(), [])
})

test('T08 伪造图与失效视图：标签仿造/缺标签/source 非 internal/重复 task.id 均不得授权或建库，真实图不受污染', async (t) => {
  const { root, file } = await tempRoot(t)
  const harness0 = await makeHarness(file)
  const store0 = harness0.store
  const sidecars = async () => (await readdir(root)).filter((name) => name.includes('task-logs'))

  // 普通 remember 只伪造 task-graph/open/task 标签：没有结构化 task，不得被当成任务图。
  const forgedId = 't-forged-acl'
  const forged = await store0.remember({ sessionId: OWNER, taskId: forgedId, tags: ['task-graph', 'open', 'task:' + forgedId], summary: '伪造任务图', content: '普通记忆不是任务图' })
  assert.equal(Object.hasOwn(forged, 'task'), false)
  assert.deepEqual((await harness0.manage(createLog(forgedId, 'forged-create'), exec(OWNER))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await harness0.open({ id: logId(forgedId) }, exec(OWNER))).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual(await sidecars(), [])

  // 先建出结构合法的图并绑定工作者，再只改临时库里的记录形状（每种坏视图一张图）。
  const gTag = await openGraph(store0, { assignments: [{ id: 'a', task: '缺标签' }], goal: 'missing task tag' })
  const gSource = await openGraph(store0, { assignments: [{ id: 'a', task: '非内部来源' }], goal: 'non-internal source' })
  const gDep = await openGraph(store0, { assignments: [{ id: 'a', task: '已作废' }], goal: 'deprecated graph' })
  const gSup = await openGraph(store0, { assignments: [{ id: 'a', task: '已被替代' }], goal: 'superseded graph' })
  const gDup = await openGraph(store0, { assignments: [{ id: 'a', task: '重复 id' }], goal: 'duplicate task id' })
  const gNoTask = await openGraph(store0, { assignments: [{ id: 'a', task: '无结构化 task' }], goal: 'no structured task' })
  const gReal = await openGraph(store0, { assignments: [{ id: 'a', task: '真实图' }], goal: 'real control graph' })
  for (const g of [gTag, gSource, gDep, gSup, gDup, gNoTask, gReal]) await bindWorker(store0, g.taskId, 'a', W1)

  const arr = JSON.parse(await readFile(file, 'utf8'))
  const byId = new Map(arr.map((record) => [record.id, record]))
  for (const g of [gTag, gSource, gDep, gSup, gDup, gNoTask, gReal]) assert.ok(byId.get(g.graphId), 'graph record present for ' + g.taskId)
  const tagRecord = byId.get(gTag.graphId)
  tagRecord.tags = tagRecord.tags.filter((tag) => tag !== 'task:' + gTag.taskId)
  byId.get(gSource.graphId).source = 'external'
  byId.get(gDep.graphId).source = 'deprecated'
  byId.get(gSup.graphId).supersededBy = gReal.graphId
  delete byId.get(gNoTask.graphId).task
  const duplicate = structuredClone(byId.get(gDup.graphId))
  duplicate.id = randomUUID()
  arr.push(duplicate)
  await writeFile(file, JSON.stringify(arr, null, 2))

  // 全新实例只读这份临时库：坏视图对创建者与绑定工作者都无权，且不建库。
  const h = await makeHarness(file)
  const { store, open, manage } = h
  const bad = [['tag', gTag], ['source', gSource], ['deprecated', gDep], ['superseded', gSup], ['duplicate', gDup], ['no-structured-task', gNoTask]]
  for (const [label, graph] of bad) {
    for (const actor of [OWNER, W1]) {
      assert.deepEqual((await manage(createLog(graph.taskId, 'bad-create-' + label), exec(actor))).value, { ok: false, code: 'UNAVAILABLE' }, label + ' create by ' + actor)
      assert.deepEqual((await open({ id: logId(graph.taskId) }, exec(actor))).value, { found: false, code: 'UNAVAILABLE' }, label + ' open by ' + actor)
      assert.deepEqual((await manage(inspectLog(graph.taskId), exec(actor))).value, { ok: false, code: 'UNAVAILABLE' }, label + ' inspect by ' + actor)
    }
  }
  assert.deepEqual(await sidecars(), [], 'invalid graph views must not create a sidecar')

  // 正例：同一份库里的真实图不受伪造标签与坏记录影响。
  const realTarget = await writeTarget(store, gReal.taskId, OWNER, '真实图记录')
  const workerTarget = await writeTarget(store, gReal.taskId, W1, '真实图工作者记录')
  const created = (await manage(createLog(gReal.taskId, 'real-create'), exec(OWNER))).value
  assert.equal(created.ok, true, JSON.stringify(created))
  const base = logId(gReal.taskId)
  assert.equal((await manage(appendTo(gReal.taskId, realTarget.id, 'real-op-1'), exec(OWNER))).value.seq, 1)
  const wAppend = appendTo(gReal.taskId, workerTarget.id, 'real-op-2', 1)
  const wReceipt = (await manage(wAppend, exec(W1))).value
  assert.equal(wReceipt.seq, 2)
  assert.equal(wReceipt.replyTo, 1)
  // 坏图不能借用真实图指针或目标：仍按未授权拒绝，不落到真实 Log。
  assert.deepEqual((await manage(appendTo(gTag.taskId, realTarget.id, 'bad-append-cross'), exec(OWNER))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.equal((await open({ id: base }, exec(OWNER))).value.items.length, 2)
  assert.deepEqual((await manage(wAppend, exec(W1))).value, wReceipt)
})

