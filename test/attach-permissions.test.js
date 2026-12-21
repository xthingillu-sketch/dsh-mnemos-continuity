// test/attach-permissions.test.js — acl 分工：P4 AttachmentStore 黑盒权限、来源、重放与错误形状。
// 仅用 mkdtemp 合成库与真实 MemoryStore/PointerStore/AttachmentStore；不读真实数据、不改真实系统或窗口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { TaskLogStore } from '../src/task-log.js'
import { AttachmentStore } from '../src/attachment.js'

const OWNER = 'acl-owner'
const MAINT = 'acl-maint'
const W1 = 'acl-worker-1'
const W2 = 'acl-worker-2'
const W3 = 'acl-outsider'
const REV = 'acl-reviewer'
const OTHER = 'acl-other-owner'
const FOREIGN = 'acl-foreign'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const actor = (sessionId, maintainer, keyGrants) => ({ sessionId, maintainer, ...(keyGrants === undefined ? {} : { keyGrants }) })
// 旧布尔/名单字段仍可传入以验证兼容，但不再参与全局赋权。
const ownerActor = () => actor(OWNER, false)
const logId = (taskId) => 'ptr:task/' + taskId + '/discussion'
const attachFileFor = (memoryFile) => pointerFileFor(memoryFile).slice(0, -'.pointers.sqlite'.length) + '.attachments.sqlite'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const cloneArgs = (a) => ({ ...a, ...(a.tags === undefined ? {} : { tags: [...a.tags] }), attach: { ...a.attach } })

async function snapshotTree(root) {
  const out = []
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full)
      if (entry.isDirectory()) { out.push('dir:' + rel); await walk(full) }
      else if (entry.isFile()) {
        const bytes = await readFile(full)
        out.push('file:' + rel + ':' + bytes.length + ':' + createHash('sha256').update(bytes).digest('hex'))
      } else out.push('other:' + rel)
    }
  }
  await walk(root)
  return out
}

async function fixture(t, { busyMs = 300 } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-attach-acl-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const file = path.join(root, 'memory.json')
  const store = new MemoryStore(file)
  const pointers = new PointerStore(file, { busyMs })
  const svc = new AttachmentStore(store, pointers)
  await store.ensureLoaded()
  return { root, file, store, pointers, svc }
}

function assertSuccess(result, summary) {
  assert.equal(result.ok, true, 'expected success: ' + JSON.stringify(result))
  assert.deepEqual(Object.keys(result).sort(), ['attachment', 'attachmentPending', 'id', 'memoryId', 'ok', 'summary'])
  assert.equal(result.id, result.memoryId)
  assert.match(result.id, UUID_RE)
  assert.equal(result.summary, summary)
  assert.equal(result.attachmentPending, false)
  assert.equal(result.attachment.ok, true, 'attachment receipt must be a native success receipt')
  return result
}

function assertDenied(result, code) {
  assert.deepEqual(result, { ok: false, code, attachmentPending: false })
}

function assertDeniedOneOf(result, codes) {
  assert.equal(result.ok, false)
  assert.equal(Object.hasOwn(result, 'memoryId'), false)
  assert.equal(Object.hasOwn(result, 'summary'), false)
  assert.equal(Object.hasOwn(result, 'attachment'), false)
  assert.equal(result.attachmentPending, false)
  assert.ok(codes.includes(result.code), 'unexpected code ' + result.code + ' not in ' + codes.join('/'))
  assert.deepEqual(Object.keys(result).sort(), ['attachmentPending', 'code', 'ok'])
}

function assertTargetInvalid(result, code, memoryId) {
  assert.equal(result.ok, false, 'invalid target must not report success')
  assert.equal(result.code, code)
  assert.equal(Object.hasOwn(result, 'summary'), false)
  assert.equal(Object.hasOwn(result, 'attachment'), false)
  assert.equal(Object.hasOwn(result, 'id'), false)
  if (Object.hasOwn(result, 'memoryId')) {
    assert.equal(result.memoryId, memoryId)
    assert.equal(result.attachmentPending, true)
    assert.equal(typeof result.memorySaved, 'boolean')
    assert.deepEqual(Object.keys(result).sort(), ['attachmentPending', 'code', 'memoryId', 'memorySaved', 'ok'])
  } else {
    assert.deepEqual(result, { ok: false, code, attachmentPending: false })
  }
}

// 正例：全部四类挂接动作由真实合成库完成；回执等同于原生工具；三种公开来源原样保留。
test('T1 正例与来源：全局 Ref create/set、Map put 任意同库会话可写；external/validation 保留；会话私有路径仍隔离', async (t) => {
  const { file, store, pointers, svc } = await fixture(t)
  const owner = ownerActor()
  const mapId = 'ptr:global/acl/map/shared'
  const w1 = () => actor(W1, false)
  const lookup = (id) => store.memories.get(id)

  const a1 = { summary: '第一张外部资料', content: '外部合成正文-一', tags: ['acl', 'attach'], source: 'external',
    attach: { action: 'create', id: 'ptr:global/acl/ref/main', type: 'ref', opId: 'acl-cr-1' } }
  const r1 = await svc.remember(a1, owner)
  assertSuccess(r1, a1.summary)
  const p1 = r1.attachment.pointerId
  assert.match(p1, UUID_RE)
  assert.deepEqual(r1.attachment, { ok: true, rev: 1, pointerId: p1, opId: 'acl-cr-1', targetId: r1.memoryId })
  const m1 = store.memories.get(r1.memoryId)
  assert.equal(m1.source, 'external')
  assert.equal(m1.detail, a1.content)
  assert.equal(m1.summary, a1.summary)
  assert.ok(m1.tags.includes('acl') && m1.tags.includes('attach'))
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:global/acl/ref/main' }, owner, lookup),
    { ok: true, pointerId: p1, rev: 1, targetId: r1.memoryId })

  const a2 = { summary: '第二张内部资料', content: '内部合成正文-二',
    attach: { action: 'set', id: 'ptr:global/acl/ref/main', expectedRev: 1, opId: 'acl-set-2', reason: '更新入口' } }
  const r2 = await svc.remember(a2, owner)
  assertSuccess(r2, a2.summary)
  assert.deepEqual(r2.attachment, { ok: true, rev: 2, pointerId: p1, opId: 'acl-set-2', targetId: r2.memoryId, previousTarget: r1.memoryId })
  assert.equal(store.memories.get(r2.memoryId).source, 'internal')
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:global/acl/ref/main' }, owner, lookup),
    { ok: true, pointerId: p1, rev: 2, targetId: r2.memoryId })
  assert.equal(store.memories.get(r1.memoryId).source, 'external', '改指新目标不改写旧卡来源')

  const a3 = { summary: '第三张已核验资料', content: '验证合成正文-三', source: 'validation',
    attach: { action: 'set', id: 'ptr:global/acl/ref/main', expectedRev: 2, opId: 'acl-set-3' } }
  const r3 = await svc.remember(a3, owner)
  assertSuccess(r3, a3.summary)
  assert.equal(r3.attachment.rev, 3)
  assert.equal(r3.attachment.previousTarget, r2.memoryId)
  assert.equal(r3.attachment.targetId, r3.memoryId)
  assert.equal(store.memories.get(r3.memoryId).source, 'validation')

  // Map 由同库会话建立（attach 不创建 map），无 keyGrants 的非维护者 put。
  const mk = await pointers.manage({ action: 'create', id: mapId, type: 'map', opId: 'acl-map-create' }, owner, lookup)
  assert.equal(mk.ok, true, JSON.stringify(mk))
  const a4 = { summary: '键上第一张', content: '键正文一',
    attach: { action: 'put', id: mapId, key: 'k1', expectedKeyRev: 0, opId: 'acl-put-1' } }
  const r4 = await svc.remember(a4, w1())
  assertSuccess(r4, a4.summary)
  assert.deepEqual(r4.attachment, { ok: true, rev: 2, pointerId: mk.pointerId, opId: 'acl-put-1', key: 'k1', keyRev: 1, targetId: r4.memoryId })
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: mapId, key: 'k1' }, owner, lookup),
    { ok: true, pointerId: mk.pointerId, rev: 2, key: 'k1', keyRev: 1, targetId: r4.memoryId })

  const a5 = { summary: '键上第二张', content: '键正文二',
    attach: { action: 'put', id: mapId, key: 'k1', expectedKeyRev: 1, opId: 'acl-put-2', reason: '换值' } }
  const r5 = await svc.remember(a5, w1())
  assertSuccess(r5, a5.summary)
  assert.deepEqual(r5.attachment, { ok: true, rev: 3, pointerId: mk.pointerId, opId: 'acl-put-2', key: 'k1', keyRev: 2, targetId: r5.memoryId, previousTarget: r4.memoryId })
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: mapId, key: 'k1' }, owner, lookup),
    { ok: true, pointerId: mk.pointerId, rev: 3, key: 'k1', keyRev: 2, targetId: r5.memoryId })

  // 会话作用域：非维护者只能写自己的会话命名空间；同名同 opId 在另一会话是另一份入口。
  const a6 = { summary: 'W3 自己的会话入口', content: '会话正文',
    attach: { action: 'create', id: 'ptr:session/acl/window/local', type: 'ref', opId: 'acl-sess-1' } }
  const r6 = await svc.remember(a6, actor(W3, false))
  assertSuccess(r6, a6.summary)
  assert.deepEqual(r6.attachment, { ok: true, rev: 1, pointerId: r6.attachment.pointerId, opId: 'acl-sess-1', targetId: r6.memoryId })
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:session/acl/window/local' }, actor(W3, false), lookup),
    { ok: true, pointerId: r6.attachment.pointerId, rev: 1, targetId: r6.memoryId })
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:session/acl/window/local' }, actor(W1, false), lookup),
    { ok: false, code: 'UNAVAILABLE' }, '另一会话看不到该会话入口')
  // 新会话指针可经 ptr:session-id/<pointerId> 只读分享；分享地址不能用来挂接写入。
  const share6 = 'ptr:session-id/' + r6.attachment.pointerId
  const shared = await pointers.manage({ action: 'inspect', id: share6 }, actor(W1, false), lookup)
  assert.equal(shared.ok, true, JSON.stringify(shared))
  assert.equal(shared.pointerId, r6.attachment.pointerId)
  assert.equal(shared.targetId, r6.memoryId)
  assert.equal(shared.rev, 1)
  assertDeniedOneOf(await svc.remember({ summary: '分享地址不能挂接', content: '正文',
    attach: { action: 'set', id: share6, expectedRev: 1, opId: 'acl-share-set' } }, actor(W1, false)), ['UNAVAILABLE', 'INVALID_REF'])
  const a7 = { summary: 'W1 同名会话入口', content: '另一会话正文',
    attach: { action: 'create', id: 'ptr:session/acl/window/local', type: 'ref', opId: 'acl-sess-1' } }
  const r7 = await svc.remember(a7, actor(W1, false))
  assertSuccess(r7, a7.summary)
  assert.notEqual(r7.attachment.pointerId, r6.attachment.pointerId)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:session/acl/window/local' }, actor(W3, false), lookup),
    { ok: true, pointerId: r6.attachment.pointerId, rev: 1, targetId: r6.memoryId }, 'W1 不能改写 W3 的会话入口')
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:session/acl/window/local' }, actor(W1, false), lookup),
    { ok: true, pointerId: r7.attachment.pointerId, rev: 1, targetId: r7.memoryId })

  // 来源与旧名单不改变全局写权：同库未授权会话可改入口；旧卡来源保持不变，新卡来源按请求保留。
  const count = store.memories.size
  const foreignSet = await svc.remember({ summary: '同库跨会话改外部入口', content: '跨会话正文', tags: ['acl', 'attach'],
    attach: { action: 'set', id: 'ptr:global/acl/ref/main', expectedRev: 3, opId: 'acl-foreign-set' } }, actor(W3, false))
  assertSuccess(foreignSet, '同库跨会话改外部入口')
  assert.deepEqual(foreignSet.attachment, { ok: true, rev: 4, pointerId: p1, opId: 'acl-foreign-set', targetId: foreignSet.memoryId, previousTarget: r3.memoryId })
  assert.equal(store.memories.get(r1.memoryId).source, 'external', '改指新目标不改写旧卡来源')
  assert.equal(store.memories.get(r3.memoryId).source, 'validation')
  assert.equal(store.memories.get(foreignSet.memoryId).source, 'internal')
  const validationSet = await svc.remember({ summary: '验证来源同库改入口', content: '验证来源正文', source: 'validation', tags: ['acl'],
    attach: { action: 'set', id: 'ptr:global/acl/ref/main', expectedRev: 4, opId: 'acl-validation-set' } }, actor(W2, false, [{ id: mapId, key: 'k1' }]))
  assertSuccess(validationSet, '验证来源同库改入口')
  assert.equal(validationSet.attachment.rev, 5)
  assert.equal(validationSet.attachment.previousTarget, foreignSet.memoryId)
  assert.equal(validationSet.attachment.targetId, validationSet.memoryId)
  assert.equal(store.memories.get(validationSet.memoryId).source, 'validation')
  assert.equal(store.memories.get(foreignSet.memoryId).source, 'internal')
  assert.equal(store.memories.size, count + 2)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:global/acl/ref/main' }, owner, lookup),
    { ok: true, pointerId: p1, rev: 5, targetId: validationSet.memoryId })

  const cold = new MemoryStore(file)
  await cold.ensureLoaded()
  assert.equal(cold.memories.size, count + 2)
  assert.equal(cold.memories.get(r1.memoryId).source, 'external')
  assert.equal(cold.memories.get(r1.memoryId).detail, a1.content)
  assert.equal(cold.memories.get(r3.memoryId).source, 'validation')
  assert.equal(cold.memories.get(r4.memoryId).summary, a4.summary)
  assert.equal(cold.memories.get(validationSet.memoryId).source, 'validation')
})

// 闸门：一切被拒的参数/来源/凭据/冒名都不产生任何落盘（连空库、锁文件、日志库也不生成）。
test('T2 输入闸门：来源/身份字段/交接评审标签/凭据/未知键/非法动作/冒名 actor 全拒且零落盘', async (t) => {
  const { root, file, store, svc } = await fixture(t)
  const before = await snapshotTree(root)
  assert.deepEqual(before, [], 'AttachmentStore 构造本身不应落盘')
  const owner = ownerActor()
  let seq = 0
  const goodAttach = (patch = {}) => ({ action: 'create', id: 'ptr:global/acl/gate/target', type: 'ref', opId: 'gate-' + (++seq), ...patch })
  const top = (topPatch = {}, attach) => ({ summary: '闸门条目', content: '闸门正文', tags: ['acl'], attach: attach ?? goodAttach(), ...topPatch })
  const deny = async (args, act, code) => {
    const result = await svc.remember(args, act)
    assertDenied(result, code)
    return result
  }

  // 冒名/失效 actor：缺字段、空会话、非布尔 maintainer、原型继承均不获得权限。
  for (const bad of [undefined, null, {}, { maintainer: true }, { sessionId: null, maintainer: true },
    { sessionId: '', maintainer: true }, { sessionId: '   ', maintainer: true }, { sessionId: OWNER, maintainer: 'true' },
    { sessionId: OWNER }, Object.create({ sessionId: OWNER, maintainer: true })]) {
    await deny(top(), bad, 'UNAVAILABLE')
  }

  // 顶层未知键与 attach/身份/事件/取代字段：即使调用者是维护者也必须拒绝，不能静默忽略。
  for (const patch of [
    { sessionId: OWNER }, { maintainer: true }, { actor: { sessionId: OWNER, maintainer: true } },
    { keyGrants: [{ id: 'ptr:global/acl/gate/target', key: 'k' }] }, { supersedes: [randomUUID()] }, { supersedes: [] },
    { category: 'identity' }, { category: 'event' }, { identityStatus: 'core' }, { occurredAt: new Date().toISOString() },
    { unknownField: 'x' },
  ]) await deny(top(patch), owner, 'INVALID_ARGS')

  // 不带 attach 不是 AttachmentStore 的职责（宿主分流旧路径）；显式 null/空也不得回退普通写。
  await deny({ summary: '无 attach', content: '正文' }, owner, 'INVALID_ARGS')
  for (const bad of [null, undefined, {}, [], 'attach', 7]) {
    await deny({ summary: '坏 attach', content: '正文', attach: bad }, owner, 'INVALID_ARGS')
  }

  // 来源仅 internal(默认)/external/validation。
  for (const source of ['autobiography', 'deprecated', 'dormant', 'unknown', 'EXTERNAL', 'external ', 5, {}]) {
    const result = await svc.remember({ ...top(), source }, owner)
    assertDenied(result, 'INVALID_ARGS')
  }
  // 交接/评审图标签在挂接请求中一律禁写。
  for (const badTag of ['assign:a', 'assign=a', 'task-graph', 'task-handoff', 'task-review-event', 'acl assign:x']) {
    await deny({ summary: '坏标签', content: '正文', tags: ['acl', badTag], attach: goodAttach() }, owner, 'INVALID_ARGS')
  }

  // 凭据形状（合成假串）在摘要、正文、标签或 attach 任意字符串字段中都被拒绝。
  const fake = 'sk-' + 'A'.repeat(24)
  await deny({ ...top(), summary: '泄漏 ' + fake }, owner, 'INVALID_ARGS')
  await deny({ ...top(), content: '泄漏 ' + fake }, owner, 'INVALID_ARGS')
  await deny({ ...top(), tags: ['acl', fake] }, owner, 'INVALID_ARGS')
  await deny(top({}, goodAttach({ id: 'ptr:global/acl/gate/' + fake })), owner, 'INVALID_ARGS')
  await deny(top({}, goodAttach({ opId: 'op-' + fake })), owner, 'INVALID_ARGS')
  await deny(top({}, goodAttach({ reason: '理由 ' + fake })), owner, 'INVALID_ARGS')
  await deny(top({}, { action: 'put', id: 'ptr:global/acl/gate/map', key: fake, expectedKeyRev: 0, opId: 'gate-cred-key' }), owner, 'INVALID_ARGS')

  // attach 未知字段/冒名字段/显式 target 均由适配器与协调器共同拒绝。
  for (const extra of [{ target: randomUUID() }, { sessionId: OWNER }, { maintainer: true },
    { actor: { sessionId: OWNER, maintainer: true } }, { keyGrants: [] }, { extra: 1 }]) {
    await deny(top({}, goodAttach(extra)), owner, 'INVALID_ARGS')
  }
  // 仅 create(type:ref)/set/put/append；其余指针动作一律不允许经 attach 触发。
  for (const attach of [
    { action: 'remove', id: 'ptr:global/acl/gate/map', key: 'k1', expectedKeyRev: 0, opId: 'gate-rm' },
    { action: 'close', id: 'ptr:global/acl/gate/target', expectedRev: 1, opId: 'gate-close' },
    { action: 'inspect', id: 'ptr:global/acl/gate/target' },
    { action: 'history', id: 'ptr:global/acl/gate/target' },
    { action: 'list', id: 'ptr:global/acl/gate/target' },
    { action: 'freeze', id: 'ptr:task/t/discussion' },
    { action: 'create', id: 'ptr:global/acl/gate/map2', type: 'map', opId: 'gate-map' },
    { action: 'create', id: 'ptr:global/acl/gate/log', type: 'log', opId: 'gate-log' },
    { action: 'create', id: 'ptr:global/acl/gate/notype', opId: 'gate-notype' },
    goodAttach({ replyTo: 1 }),
    { action: 'set', id: 'ptr:global/acl/gate/target', type: 'ref', expectedRev: 1, opId: 'gate-set-type' },
    { action: 'create', id: 'ptr:global/acl/gate/target', type: 'ref', expectedRev: 1, opId: 'gate-create-rev' },
  ]) await deny(top({}, attach), owner, attach.type === 'map' || attach.type === 'log' || (attach.action === 'create' && !Object.hasOwn(attach, 'type')) ? 'TYPE_MISMATCH' : 'INVALID_ARGS')
  assertDeniedOneOf(await svc.remember(top({}, { action: 'append', id: 'ptr:global/acl/gate/target', opId: 'gate-append-global' }), owner), ['INVALID_ARGS', 'INVALID_REF', 'TYPE_MISMATCH'])

  // id 含修订/键前缀或语法不合法：INVALID_REF。
  for (const badId of ['ptr:global/acl/gate/target@1', 'ptr:global/acl/gate/target#k', 'ptr:task/t/discussion@1', 'not-a-pointer', '']) {
    await deny(top({}, goodAttach({ id: badId })), owner, 'INVALID_REF')
  }
  // 只读分享地址不能作为挂接写目标（挂接写只接受 global/session/task 可写入口）。
  assertDeniedOneOf(await svc.remember(top({}, goodAttach({ id: 'ptr:session-id/' + randomUUID() })), owner), ['UNAVAILABLE', 'INVALID_REF'])
  // 缺 id 的口径允许 INVALID_REF 或 INVALID_ARGS；关键是拒写且不落盘。
  const noId = goodAttach(); delete noId.id
  assertDeniedOneOf(await svc.remember(top({}, noId), owner), ['INVALID_REF', 'INVALID_ARGS'])
  // 必填 opId / 期望版本 / 格式闸门。
  const noOp = goodAttach(); delete noOp.opId
  await deny(top({}, noOp), owner, 'INVALID_ARGS')
  for (const badOp of ['', 'a b', 'x'.repeat(129), 7]) await deny(top({}, goodAttach({ opId: badOp })), owner, 'INVALID_ARGS')
  for (const badReason of [7, 'x'.repeat(513), 'a' + String.fromCharCode(7) + 'b']) await deny(top({}, goodAttach({ reason: badReason })), owner, 'INVALID_ARGS')
  await deny(top({}, { action: 'set', id: 'ptr:global/acl/gate/target', opId: 'gate-set-missing' }), owner, 'PRECONDITION_REQUIRED')
  await deny(top({}, { action: 'set', id: 'ptr:global/acl/gate/target', expectedRev: 0, opId: 'gate-set-zero' }), owner, 'PRECONDITION_REQUIRED')
  await deny(top({}, { action: 'put', id: 'ptr:global/acl/gate/map', key: 'k1', opId: 'gate-put-missing' }), owner, 'PRECONDITION_REQUIRED')
  await deny(top({}, { action: 'put', id: 'ptr:global/acl/gate/map', key: 'k1', expectedKeyRev: -1, opId: 'gate-put-neg' }), owner, 'PRECONDITION_REQUIRED')

  // 顶层类型/空值与其余保留标签：同样 INVALID_ARGS、零落盘。
  for (const patch of [
    { content: 5 }, { summary: '' }, { content: '   ' }, { summary: '   ' }, { salience: 'critical' },
    { tags: 'acl' }, { tags: [1] }, { tags: ['   '] }, { taskId: '' }, { taskId: ' bad ' }, { taskId: 7 },
    { tags: ['identity-pointer'] }, { tags: ['task-result'] }, { tags: ['task-summary'] },
  ]) await deny(top(patch), owner, 'INVALID_ARGS')
  await deny({ content: '正文', attach: goodAttach() }, owner, 'INVALID_ARGS')
  await deny({ summary: '只有摘要', attach: goodAttach() }, owner, 'INVALID_ARGS')

  assert.deepEqual(await snapshotTree(root), before, '所有被拒请求必须零落盘')
  assert.equal(existsSync(pointerFileFor(file)), false)
  assert.equal(existsSync(attachFileFor(file)), false)
  assert.equal(store.memories.size, 0)
  await store.ensureLoaded()
  assert.equal(store.memories.size, 0)
})

// 权限矩阵：真实合成图/日志/指针；全局放开给同库会话，任务/会话私有仍受限；无权与非法目标/状态错误均不落盘、不占号、不改任何字节。
test('T3 权限矩阵：global 任意有效会话可写；session 私有路径仅本人；task append 仅创建者/当前 pending 绑定者；非法目标与版本错误零改动', async (t) => {
  const { root, file, store, pointers, svc } = await fixture(t)
  const owner = ownerActor()
  const lookup = (id) => store.memories.get(id)
  const mapId = 'ptr:global/matrix/map'
  const refId = 'ptr:global/matrix/ref'
  const w1 = () => actor(W1, false)

  const baseRef = await svc.remember({ summary: '矩阵基线 ref', content: '正文', attach: { action: 'create', id: refId, type: 'ref', opId: 'mx-ref-1' } }, owner)
  assertSuccess(baseRef, '矩阵基线 ref')
  const mk = await pointers.manage({ action: 'create', id: mapId, type: 'map', opId: 'mx-map-1' }, owner, lookup)
  assert.equal(mk.ok, true, JSON.stringify(mk))
  const basePut = await svc.remember({ summary: '矩阵基线 k1', content: '正文', attach: { action: 'put', id: mapId, key: 'k1', expectedKeyRev: 0, opId: 'mx-put-0' } }, w1())
  assertSuccess(basePut, '矩阵基线 k1')
  assert.equal(basePut.attachment.keyRev, 1)
  const baseSess = await svc.remember({ summary: 'W1 会话基线', content: '正文', attach: { action: 'create', id: 'ptr:session/matrix/local', type: 'ref', opId: 'mx-sess-1' } }, actor(W1, false))
  assertSuccess(baseSess, 'W1 会话基线')
  const closedRef = await svc.remember({ summary: '将被关闭的 ref', content: '正文', attach: { action: 'create', id: 'ptr:global/matrix/closed', type: 'ref', opId: 'mx-closed-1' } }, owner)
  assertSuccess(closedRef, '将被关闭的 ref')
  assert.equal((await pointers.manage({ action: 'close', id: 'ptr:global/matrix/closed', expectedRev: 1, opId: 'mx-close-1' }, owner, lookup)).ok, true)

  // 任务 T1（OWNER 建；W1、W2 绑定；REV 评审）与 T2（OTHER 建；W3 绑定）。
  const g1 = await store.openTask({ goal: 'acl 权限矩阵 T1', assignments: [{ id: 'a', task: '方案' }, { id: 'b', task: '反例' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: 'acl', required: true }], sessionId: OWNER })
  assert.equal(g1.ok, true, JSON.stringify(g1))
  const t1 = g1.taskId
  assert.equal((await store.updateTask({ taskId: t1, assign: 'a', status: 'pending', workerSessionId: W1, sessionId: OWNER })).ok, true)
  assert.equal((await store.updateTask({ taskId: t1, assign: 'b', status: 'pending', workerSessionId: W2, sessionId: OWNER })).ok, true)
  const rv = await store.taskGate({ taskId: t1, action: 'assign-reviewer', sessionId: OWNER, reviewerSessionId: REV })
  assert.equal(rv.ok, true, JSON.stringify(rv))
  const g2 = await store.openTask({ goal: 'acl 权限矩阵 T2', assignments: [{ id: 'x', task: '私活' }], sessionId: OTHER })
  assert.equal(g2.ok, true, JSON.stringify(g2))
  const t2 = g2.taskId
  assert.equal((await store.updateTask({ taskId: t2, assign: 'x', status: 'pending', workerSessionId: W3, sessionId: OTHER })).ok, true)
  const logs = new TaskLogStore(store)
  const mkLog1 = await logs.manage({ action: 'create', id: logId(t1), type: 'log', opId: 'mx-log-1' }, OWNER)
  assert.equal(mkLog1.ok, true, JSON.stringify(mkLog1))
  const mkLog2 = await logs.manage({ action: 'create', id: logId(t2), type: 'log', opId: 'mx-log-2' }, OTHER)
  assert.equal(mkLog2.ok, true, JSON.stringify(mkLog2))
  const firstAppend = await svc.remember({ summary: 'T1 基线发言', content: '基线正文', taskId: t1, tags: ['task:' + t1], attach: { action: 'append', id: logId(t1), opId: 'mx-first-append' } }, owner)
  assertSuccess(firstAppend, 'T1 基线发言')
  assert.equal(firstAppend.attachment.seq, 1)

  let n = 0
  const op = (prefix) => prefix + '-' + (++n)
  const create = (id, opId) => ({ action: 'create', id, type: 'ref', opId })
  const set = (id, expectedRev, opId) => ({ action: 'set', id, expectedRev, opId })
  const put = (id, key, expectedKeyRev, opId) => ({ action: 'put', id, key, expectedKeyRev, opId })
  const mem = (attach, extra = {}) => ({ summary: '越权尝试条目', content: '越权正文-不应落盘', tags: ['acl'], attach, ...extra })
  const memAppend = (taskId, attach, extra = {}) => mem(attach, { taskId, tags: ['task:' + taskId], ...extra })
  const app = (taskId, opId, extra = {}) => ({ action: 'append', id: logId(taskId), opId, ...extra })
  const denied = async (args, act) => {
    const result = await svc.remember(args, act)
    assertDenied(result, 'UNAVAILABLE')
    return result
  }
  const allowed = async (args, act) => {
    const result = await svc.remember(args, act)
    assertSuccess(result, args.summary)
    return result
  }

  // 全局命名空间新语义：同库有效会话可读写，无需 maintainer/keyGrants/旧名单；畸形旧字段既不授权也不限制。
  const allowArgs = (summary, attach) => ({ summary, content: '同库全局合成正文', tags: ['acl'], attach })
  const allowRef = 'ptr:global/matrix/allow-ref'
  const ar1 = await allowed(allowArgs('W1 无有效授权新建全局入口', create(allowRef, op('ok-ref-create-w1'))), actor(W1, false, 'not-an-array'))
  assert.equal(ar1.attachment.rev, 1)
  assert.equal(store.memories.get(ar1.memoryId).sessionId, W1)
  const ar2 = await allowed(allowArgs('W3 跨会话改指全局入口', set(allowRef, 1, op('ok-ref-set-w3'))), actor(W3, false))
  assert.equal(ar2.attachment.rev, 2)
  assert.equal(ar2.attachment.previousTarget, ar1.memoryId)
  assert.equal(ar2.attachment.pointerId, ar1.attachment.pointerId)
  assert.equal(store.memories.get(ar2.memoryId).sessionId, W3)
  const ar3 = await allowed(allowArgs('W2 空 keyGrants 仍可改指', set(allowRef, 2, op('ok-ref-set-w2-empty'))), actor(W2, false, []))
  assert.equal(ar3.attachment.rev, 3)
  assert.equal(ar3.attachment.previousTarget, ar2.memoryId)
  assert.equal(ar3.attachment.pointerId, ar1.attachment.pointerId)
  const allowMap = 'ptr:global/matrix/allow-map'
  const mkAllow = await pointers.manage({ action: 'create', id: allowMap, type: 'map', opId: 'mx-allow-map' }, actor(W3, false), lookup)
  assert.equal(mkAllow.ok, true, JSON.stringify(mkAllow))
  const am1 = await allowed(allowArgs('W1 无授权写全局 Map', put(allowMap, 'k1', 0, op('ok-map-put-w1'))), actor(W1, false))
  assert.equal(am1.attachment.key, 'k1')
  assert.equal(am1.attachment.keyRev, 1)
  const am2 = await allowed(allowArgs('W2 写同一 Map 另一键', put(allowMap, 'k2', 0, op('ok-map-put-w2'))), actor(W2, false, [null]))
  assert.equal(am2.attachment.key, 'k2')
  assert.equal(am2.attachment.keyRev, 1)
  assert.equal(am2.attachment.pointerId, mkAllow.pointerId)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: allowMap, key: 'k1' }, owner, lookup),
    { ok: true, pointerId: mkAllow.pointerId, rev: 3, key: 'k1', keyRev: 1, targetId: am1.memoryId })

  const before = await snapshotTree(root)
  const count = store.memories.size

  // 会话命名空间：ptr:session/ 私有路径仍只读写宿主绑定的自己的会话。
  await denied(mem(set('ptr:session/matrix/local', 1, op('dn-sess-w2-set'))), actor(W2, false))
  await denied(mem(put('ptr:session/matrix/local', 'k1', 0, op('dn-sess-w2-put'))), actor(W2, false))

  // 任务命名空间：全局新建的权限不放宽任务讨论；维护者/评审/外包/他图成员/非成员均不可 append。
  await denied(memAppend(t1, app(t1, op('dn-app-w3'))), actor(W3, false))
  await denied(memAppend(t1, app(t1, op('dn-app-maint'))), actor(MAINT, true, [{ id: mapId, key: 'k1' }]))
  await denied(memAppend(t1, app(t1, op('dn-app-rev'))), actor(REV, false))
  await denied(memAppend(t1, app(t1, op('dn-app-other'))), actor(OTHER, true))
  await denied(memAppend(t2, app(t2, op('dn-app-owner-t2'))), owner)
  await denied(memAppend(t2, app(t2, op('dn-app-w1-t2'))), w1())
  await denied(memAppend(t2, app(t2, op('dn-app-w2-t2'))), actor(W2, false))
  await denied(memAppend(t1, app(t1, op('dn-app-foreign'))), actor(FOREIGN, true))

  assert.deepEqual(await snapshotTree(root), before, '全部无权请求必须零字节改动')
  assert.equal(store.memories.size, count)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: refId }, owner, lookup), { ok: true, pointerId: baseRef.attachment.pointerId, rev: 1, targetId: baseRef.memoryId })
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: mapId, key: 'k1' }, owner, lookup), { ok: true, pointerId: mk.pointerId, rev: 2, key: 'k1', keyRev: 1, targetId: basePut.memoryId })
  const logAfterDenied = await logs.manage({ action: 'inspect', id: logId(t1) }, OWNER)
  assert.equal(logAfterDenied.rev, 2)
  assert.equal(logAfterDenied.throughSeq, 1)

  // 有权限的 W1 做 append：缺同图 taskId / 缺 task:T / 错图标签 / assign 或评审标签 → INVALID_TARGET；不落盘。
  for (const [label, patch] of [
    ['缺 taskId', { taskId: undefined, tags: ['task:' + t1] }],
    ['缺 task:T 标签', { taskId: t1, tags: ['acl'] }],
    ['taskId 不同图', { taskId: t2, tags: ['task:' + t1] }],
    ['task:T 标签不同图', { taskId: t1, tags: ['task:' + t2] }],
    ['带 assign: 标签', { taskId: t1, tags: ['task:' + t1, 'assign:a'] }],
    ['带 assign= 标签', { taskId: t1, tags: ['task:' + t1, 'assign=a'] }],
    ['带 task-graph 标签', { taskId: t1, tags: ['task:' + t1, 'task-graph'] }],
    ['带 task-handoff 标签', { taskId: t1, tags: ['task:' + t1, 'task-handoff'] }],
    ['带 task-review-event 标签', { taskId: t1, tags: ['task:' + t1, 'task-review-event'] }],
  ]) {
    const args = { summary: '非法任务挂接', content: '正文', tags: patch.tags, attach: app(t1, op('tg-app')) }
    if (patch.taskId !== undefined) args.taskId = patch.taskId
    const result = await svc.remember(args, w1())
    assertDenied(result, 'INVALID_TARGET')
  }
  // replyTo 只接受同图现有 seq（当前只有 seq1）。
  for (const badReply of [0, -1, 2, 99, '1', 1.5]) {
    const args = memAppend(t1, app(t1, op('tg-reply'), { replyTo: badReply }))
    assertDenied(await svc.remember(args, w1()), 'INVALID_REPLY')
  }
  // 指针状态、版本与对象类型错误：回执是统一失败形状，不泄露 currentRev 或状态细节。
  const cases = [
    ['关闭后 set', mem(set('ptr:global/matrix/closed', 2, op('tg-closed'))), owner, 'CLOSED'],
    ['同名 ref 重复 create', mem(create(refId, op('tg-recreate'))), owner, 'CONFLICT'],
    ['同名 map 以 ref create', mem(create(mapId, op('tg-recreate-map'))), owner, 'CONFLICT'],
    ['set 错 expectedRev', mem(set(refId, 5, op('tg-wrong-rev'))), owner, 'CONFLICT'],
    ['put 错 expectedKeyRev', mem(put(mapId, 'k1', 5, op('tg-wrong-keyrev'))), w1(), 'CONFLICT'],
    ['set 不存在的入口', mem(set('ptr:global/matrix/missing', 1, op('tg-missing-set'))), owner, 'UNAVAILABLE'],
    ['put 不存在的 Map', mem(put('ptr:global/matrix/nomap', 'k1', 0, op('tg-missing-put'))), owner, 'UNAVAILABLE'],
    ['set 指向 Map', mem(set(mapId, 2, op('tg-set-map'))), owner, 'TYPE_MISMATCH'],
    ['put 指向 Ref', mem(put(refId, 'k1', 0, op('tg-put-ref'))), owner, 'TYPE_MISMATCH'],
  ]
  for (const [label, args, act, code] of cases) {
    const result = await svc.remember(args, act)
    assert.deepEqual(result, { ok: false, code, attachmentPending: false }, label)
  }
  assert.deepEqual(await snapshotTree(root), before, '非法目标/版本/类型请求同样不得写盘')
  assert.equal(store.memories.size, count)
  const logFinal = await logs.manage({ action: 'inspect', id: logId(t1) }, OWNER)
  assert.equal(logFinal.rev, 2)
  assert.equal(logFinal.throughSeq, 1)
})

// 重放：同号同参 → 原回执零新增；同号异参 → OP_REUSED；滚动/封写后仍符合；目标作废/硬删不复活、不重挂。
test('T4 重放与失效目标：原回执、异参 OP_REUSED、封写后重放、作废/硬删不复活不重挂', async (t) => {
  const { root, file, store, pointers, svc } = await fixture(t)
  const lookup = (id) => store.memories.get(id)
  const owner = () => ownerActor()
  const ref = 'ptr:global/replay/ref'
  const args1 = { summary: '重放一', content: '重放正文一', tags: ['replay'], attach: { action: 'create', id: ref, type: 'ref', opId: 'rp-cr-1' } }
  const r1 = await svc.remember(args1, owner())
  assertSuccess(r1, args1.summary)
  const p1 = r1.attachment.pointerId
  assert.equal(store.memories.size, 1)
  const again1 = await svc.remember({ summary: args1.summary, content: args1.content, tags: ['replay'], attach: { action: 'create', id: ref, type: 'ref', opId: 'rp-cr-1' } }, owner())
  assert.deepEqual(again1, r1)
  assert.equal(store.memories.size, 1)
  assert.equal((await pointers.manage({ action: 'history', id: ref }, owner(), lookup)).items.length, 1)

  const args2 = { summary: '重放二', content: '重放正文二', attach: { action: 'set', id: ref, expectedRev: 1, opId: 'rp-set-1', reason: '换目标' } }
  const r2 = await svc.remember(args2, owner())
  assertSuccess(r2, args2.summary)
  assert.deepEqual(r2.attachment, { ok: true, rev: 2, pointerId: p1, opId: 'rp-set-1', targetId: r2.memoryId, previousTarget: r1.memoryId })
  assert.equal(store.memories.size, 2)
  assert.deepEqual(await svc.remember({ summary: '重放一', content: '重放正文一', tags: ['replay'], attach: { action: 'create', id: ref, type: 'ref', opId: 'rp-cr-1' } }, owner()), r1)
  assert.deepEqual(await svc.remember(cloneArgs(args2), owner()), r2)
  assert.equal(store.memories.size, 2)
  assert.equal((await pointers.manage({ action: 'history', id: ref }, owner(), lookup)).items.length, 2)

  // 同号不同参（包括正文/摘要/标签/来源/动作/对象/期望版本/理由）：OP_REUSED，不留孤立记录、不写任何文件。
  const beforeMismatch = await snapshotTree(root)
  for (const [label, variant] of [
    ['summary', { ...args1, summary: '换了摘要' }],
    ['content', { ...args1, content: '换了正文' }],
    ['tags', { ...args1, tags: ['replay', 'changed'] }],
    ['source', { ...args1, source: 'validation' }],
    ['id', { ...args1, attach: { ...args1.attach, id: 'ptr:global/replay/other' } }],
    ['action', { ...args1, attach: { action: 'set', id: ref, expectedRev: 1, opId: 'rp-cr-1' } }],
    ['set-expectedRev', { ...args2, attach: { ...args2.attach, expectedRev: 2 } }],
    ['set-reason', { ...args2, attach: { ...args2.attach, reason: '换了理由' } }],
    ['set-content', { ...args2, content: '换了正文二' }],
  ]) {
    const res = await svc.remember(variant, owner())
    assert.deepEqual(res, { ok: false, code: 'OP_REUSED', attachmentPending: false }, label)
  }
  assert.deepEqual(await snapshotTree(root), beforeMismatch, 'OP_REUSED 必须零落盘')
  assert.equal(store.memories.size, 2)

  // 滚动并封写后：原号原参仍返回原回执；不新增事件/记忆；新号 set 被 CLOSED 拒绝。
  const closed = await pointers.manage({ action: 'close', id: ref, expectedRev: 2, opId: 'rp-plain-close' }, owner(), lookup)
  assert.equal(closed.ok, true, JSON.stringify(closed))
  assert.equal(closed.rev, 3)
  assert.deepEqual(await svc.remember(cloneArgs(args1), owner()), r1)
  assert.deepEqual(await svc.remember(cloneArgs(args2), owner()), r2)
  assert.equal(store.memories.size, 2)
  assert.equal((await pointers.manage({ action: 'history', id: ref }, owner(), lookup)).items.length, 3)
  const afterClose = await snapshotTree(root)
  assertDenied(await svc.remember({ summary: '封写后新 set', content: '新正文', attach: { action: 'set', id: ref, expectedRev: 3, opId: 'rp-set-after-close' } }, owner()), 'CLOSED')
  assert.deepEqual(await snapshotTree(root), afterClose)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: ref }, owner(), lookup), { ok: false, code: 'CLOSED', currentRev: 3 })

  // 目标作废：重放不得返回 ok、不得复活来源；原回执正文不得出现在错误里；磁盘记忆/指针保持原样。
  const depArgs = { summary: '将作废目标', content: '作废正文', attach: { action: 'create', id: 'ptr:global/replay/dep', type: 'ref', opId: 'rp-dep-1' } }
  const r3 = await svc.remember(depArgs, owner())
  assertSuccess(r3, depArgs.summary)
  assert.equal(store.memories.size, 3)
  await store.deprecate([r3.id])
  assert.equal(store.memories.get(r3.id).source, 'deprecated')
  const memBeforeDep = await readFile(file)
  const ptrBeforeDep = await readFile(pointerFileFor(file))
  const depReplay = await svc.remember(cloneArgs(depArgs), owner())
  assertTargetInvalid(depReplay, 'TARGET_DEPRECATED', r3.id)
  assert.equal(JSON.stringify(depReplay).includes(depArgs.summary), false, '失败回执不得带无效目标摘要')
  assert.equal(JSON.stringify(depReplay).includes(depArgs.content), false, '失败回执不得带无效目标正文')
  assert.deepEqual(await readFile(file), memBeforeDep, '作废目标重放不得改写记忆文件')
  assert.deepEqual(await readFile(pointerFileFor(file)), ptrBeforeDep, '作废目标重放不得改写指针文件')
  assert.equal(store.memories.size, 3)
  assert.equal(store.memories.get(r3.id).source, 'deprecated')
  const depHist = await pointers.manage({ action: 'history', id: 'ptr:global/replay/dep' }, owner(), lookup)
  assert.equal(depHist.ok, true)
  assert.equal(depHist.items.length, 1)
  assert.equal(depHist.items[0].rev, 1)
  assert.equal(depHist.items[0].targetId, r3.id)
  assert.equal(depHist.items[0].code, 'TARGET_DEPRECATED')

  // 硬删：重放 TARGET_MISSING，热读/冷读都不复活、不重挂。
  const delArgs = { summary: '将被硬删目标', content: '硬删正文', attach: { action: 'create', id: 'ptr:global/replay/del', type: 'ref', opId: 'rp-del-1' } }
  const r4 = await svc.remember(delArgs, owner())
  assertSuccess(r4, delArgs.summary)
  assert.equal(store.memories.size, 4)
  await store.delete(r4.id)
  assert.equal(store.memories.has(r4.id), false)
  const memBeforeDel = await readFile(file)
  const ptrBeforeDel = await readFile(pointerFileFor(file))
  const delReplay = await svc.remember(cloneArgs(delArgs), owner())
  assertTargetInvalid(delReplay, 'TARGET_MISSING', r4.id)
  assert.equal(JSON.stringify(delReplay).includes(delArgs.summary), false, '失败回执不得带被删目标摘要')
  assert.equal(JSON.stringify(delReplay).includes(delArgs.content), false, '失败回执不得带被删目标正文')
  assert.deepEqual(await readFile(file), memBeforeDel, '硬删目标重放不得复活记忆')
  assert.deepEqual(await readFile(pointerFileFor(file)), ptrBeforeDel, '硬删目标重放不得改写指针')
  assert.equal(store.memories.has(r4.id), false)
  assert.equal(store.memories.size, 3)
  const cold = new MemoryStore(file)
  await cold.ensureLoaded()
  assert.equal(cold.memories.has(r4.id), false, '冷读也不得复活')
  const delHist = await pointers.manage({ action: 'history', id: 'ptr:global/replay/del' }, owner(), lookup)
  assert.equal(delHist.ok, true)
  assert.equal(delHist.items.length, 1)
  assert.equal(delHist.items[0].rev, 1)
  assert.equal(Object.hasOwn(delHist.items[0], 'targetId'), false)
  assert.equal(delHist.items[0].code, 'TARGET_MISSING')
})

// 旧字段不再撤权：maintainer/keyGrants 变化不改全局写权；真正仍受限的是无效身份与任务角色（解绑/非成员）。
test('T5 旧字段撤权不生效（maintainer/keyGrants）；失效身份不披露；任务解绑撤权；任务 append 正例与封写后原回执重放', async (t) => {
  const { root, file, store, pointers, svc } = await fixture(t)
  const lookup = (id) => store.memories.get(id)

  // 1) maintainer 布尔运行期翻转：同一 actor 对象仍可原号原参重放；同号异参仍是 OP_REUSED；只有会话身份失效才拒绝且不披露。
  const ref = 'ptr:global/revoke/ref'
  const crArgs = { summary: '全局旧字段重放', content: '旧字段正文', attach: { action: 'create', id: ref, type: 'ref', opId: 'rv-cr-1' } }
  const mutable = actor(MAINT, true)
  const cr = await svc.remember(crArgs, mutable)
  assertSuccess(cr, crArgs.summary)
  const snapGlobal = await snapshotTree(root)
  mutable.maintainer = false
  assert.deepEqual(await svc.remember(cloneArgs(crArgs), mutable), cr, 'maintainer=false 仍可重放原回执')
  const changedWhileLegacy = await svc.remember({ summary: '旧字段翻转且换参', content: '换正文', attach: { action: 'create', id: ref, type: 'ref', opId: 'rv-cr-1' } }, mutable)
  assertDenied(changedWhileLegacy, 'OP_REUSED')
  assert.equal(JSON.stringify(changedWhileLegacy).includes(cr.memoryId), false)
  const denied = await svc.remember(cloneArgs(crArgs), { sessionId: '', maintainer: false, keyGrants: [{ id: ref, key: 'k1' }] })
  assertDenied(denied, 'UNAVAILABLE')
  assert.equal(JSON.stringify(denied).includes(cr.memoryId), false)
  assert.equal(JSON.stringify(denied).includes(cr.attachment.pointerId), false)
  assert.equal(JSON.stringify(denied).includes(crArgs.summary), false)
  assert.equal(Object.hasOwn(denied, 'summary'), false)
  assert.equal(store.memories.size, 1)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: ref }, ownerActor(), lookup), { ok: true, pointerId: cr.attachment.pointerId, rev: 1, targetId: cr.memoryId })
  mutable.maintainer = true
  assert.deepEqual(await svc.remember(cloneArgs(crArgs), mutable), cr, '恢复旧布尔后仍取回原回执')
  assert.deepEqual(await snapshotTree(root), snapGlobal, '旧字段变化、OP_REUSED 与无身份拒绝都不得写盘')
  assert.equal(store.memories.size, 1)

  // 2) keyGrants 仅旧字段：无授权/畸形/其他键/其他对象不再阻塞同会话重放；异参 OP_REUSED；其他会话仍凭 sessionId 正常写并受 CAS 守。
  const mapId = 'ptr:global/revoke/map'
  const mk = await pointers.manage({ action: 'create', id: mapId, type: 'map', opId: 'rv-map-1' }, ownerActor(), lookup)
  assert.equal(mk.ok, true, JSON.stringify(mk))
  const putArgs = { summary: '旧键授权字段重放', content: '键正文', attach: { action: 'put', id: mapId, key: 'k1', expectedKeyRev: 0, opId: 'rv-put-1' } }
  const grantor = actor(W1, false, [{ id: mapId, key: 'k1' }])
  const put = await svc.remember(putArgs, grantor)
  assertSuccess(put, putArgs.summary)
  const snapGrant = await snapshotTree(root)
  for (const [label, legacy] of [
    ['无 keyGrants', actor(W1, false)],
    ['空 keyGrants', actor(W1, false, [])],
    ['其他 key', actor(W1, false, [{ id: mapId, key: 'k2' }])],
    ['其他对象 id', actor(W1, false, [{ id: 'ptr:global/revoke/other', key: 'k1' }])],
    ['畸形 keyGrants', actor(W1, false, 'not-an-array')],
    ['maintainer 翻转', actor(W1, true)],
  ]) {
    assert.deepEqual(await svc.remember(cloneArgs(putArgs), legacy), put, label + '：同号同参应重放原回执')
  }
  assertDenied(await svc.remember({ summary: '旧字段变化且换参', content: '换正文', attach: putArgs.attach }, actor(W1, false)), 'OP_REUSED')
  assert.deepEqual(await svc.remember(cloneArgs(putArgs), grantor), put)
  assert.deepEqual(await snapshotTree(root), snapGrant, '旧字段重放与 OP_REUSED 都不得写盘')
  assert.equal(store.memories.size, 2)
  // 另一会话不需要旧授权即可写同一 Map 的另一键；opId 历史按 sessionId 隔离。
  const remote = await svc.remember({ summary: 'W2 跨会话写 k2', content: 'W2 键正文', attach: { action: 'put', id: mapId, key: 'k2', expectedKeyRev: 0, opId: 'rv-put-1' } }, actor(W2, false))
  assertSuccess(remote, 'W2 跨会话写 k2')
  assert.deepEqual(remote.attachment, { ok: true, rev: 3, pointerId: mk.pointerId, opId: 'rv-put-1', key: 'k2', keyRev: 1, targetId: remote.memoryId })
  assert.equal(store.memories.size, 3)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: mapId, key: 'k1' }, ownerActor(), lookup), { ok: true, pointerId: mk.pointerId, rev: 3, key: 'k1', keyRev: 1, targetId: put.memoryId })

  // 3) 任务：OWNER 建图，W1 绑定 pending，REV 指定评审；创建者与工作者各 append 一条。
  const g = await store.openTask({ goal: 'acl 撤权重放任务', assignments: [{ id: 'a', task: '提出方案' }],
    reviewGates: [{ id: 'G1', stage: 'final', criteria: 'acl', required: true }], sessionId: OWNER })
  assert.equal(g.ok, true, JSON.stringify(g))
  const taskId = g.taskId
  const bind = await store.updateTask({ taskId, assign: 'a', status: 'pending', workerSessionId: W1, sessionId: OWNER })
  assert.equal(bind.ok, true, JSON.stringify(bind))
  const assignRev = await store.taskGate({ taskId, action: 'assign-reviewer', sessionId: OWNER, reviewerSessionId: REV })
  assert.equal(assignRev.ok, true, JSON.stringify(assignRev))
  const logs = new TaskLogStore(store)
  const log = logId(taskId)
  const created = await logs.manage({ action: 'create', id: log, type: 'log', opId: 'rv-log-1' }, OWNER)
  assert.equal(created.ok, true, JSON.stringify(created))
  const ownerAppendArgs = { summary: '创建者发言', content: '同图发言正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-owner' } }
  const first = await svc.remember(ownerAppendArgs, ownerActor())
  assertSuccess(first, ownerAppendArgs.summary)
  assert.deepEqual(first.attachment, { ok: true, pointerId: created.pointerId, opId: 'rv-append-owner', rev: 2, seq: 1, targetId: first.memoryId })
  const w1AppendArgs = { summary: '工作者答复', content: '答复正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-w1', replyTo: 1 } }
  const w1Actor = actor(W1, false)
  const second = await svc.remember(w1AppendArgs, w1Actor)
  assertSuccess(second, w1AppendArgs.summary)
  assert.deepEqual(second.attachment, { ok: true, pointerId: created.pointerId, opId: 'rv-append-w1', rev: 3, seq: 2, targetId: second.memoryId, replyTo: 1 })
  const logInspect = await logs.manage({ action: 'inspect', id: log }, OWNER)
  assert.equal(logInspect.ok, true, JSON.stringify(logInspect))
  assert.equal(logInspect.rev, 3)
  assert.equal(logInspect.throughSeq, 2)
  const logItems = await logs.manage({ action: 'list', id: log, limit: 30 }, OWNER)
  assert.equal(logItems.ok, true, JSON.stringify(logItems))
  assert.deepEqual(logItems.items.map((i) => [i.seq, i.targetId, i.replyTo, i.actorSessionId]),
    [[1, first.memoryId, undefined, OWNER], [2, second.memoryId, 1, W1]])
  assert.equal(store.memories.get(second.memoryId).source, 'internal')

  // 评审只读：即使被评审者拥有凭据样式/角色，评审写也一律 UNAVAILABLE 且零改动。
  const beforeRev = await snapshotTree(root)
  assertDenied(await svc.remember({ summary: '评审冒写', content: '评审正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-rev' } }, actor(REV, false)), 'UNAVAILABLE')
  assertDenied(await svc.remember({ summary: '外部维护者冒写', content: '外部正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-foreign' } }, actor(FOREIGN, true)), 'UNAVAILABLE')
  // 无权者复用 W1 已成功的 opId（即便换参）也先被权限挡住，不得返回 OP_REUSED 或原回执。
  assertDenied(await svc.remember({ summary: '外人冒用同号异参', content: '冒用正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-w1' } }, actor(FOREIGN, true)), 'UNAVAILABLE')
  assertDenied(await svc.remember({ summary: '非成员维护者冒用同号异参', content: '冒用正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-w1' } }, actor(W2, true)), 'UNAVAILABLE')
  assert.deepEqual(await snapshotTree(root), beforeRev)

  // 工作者完成交接后解绑：重放同号同参不得披露，新写也不可。
  const handoff = await store.submitHandoff({ taskId, assign: 'a', summary: 'W1 交接', content: 'W1 交接正文', sessionId: W1 })
  assert.equal(handoff.ok, true, JSON.stringify(handoff))
  const done = await store.updateTask({ taskId, assign: 'a', status: 'done', handoffId: handoff.handoffId, sessionId: OWNER })
  assert.equal(done.ok, true, JSON.stringify(done))
  const stable = await snapshotTree(root)
  const countStable = store.memories.size
  const replayDenied = await svc.remember(cloneArgs(w1AppendArgs), w1Actor)
  assertDenied(replayDenied, 'UNAVAILABLE')
  assert.equal(JSON.stringify(replayDenied).includes(second.memoryId), false)
  assert.equal(JSON.stringify(replayDenied).includes(created.pointerId), false)
  assert.equal(JSON.stringify(replayDenied).includes('工作者答复'), false)
  assert.equal(JSON.stringify(replayDenied).includes('答复正文'), false)
  const freshDenied = await svc.remember({ summary: '解绑后新发言', content: '新正文', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'rv-append-after-done' } }, w1Actor)
  assertDenied(freshDenied, 'UNAVAILABLE')
  assert.deepEqual(await snapshotTree(root), stable, '解绑后的重放与拒写不得写盘')
  assert.equal(store.memories.size, countStable)
  const afterDoneLog = await logs.manage({ action: 'inspect', id: log }, OWNER)
  assert.equal(afterDoneLog.rev, 3)
  assert.equal(afterDoneLog.throughSeq, 2)

  // 4) 封写：原号原参仍返原回执；新号 append 被 CLOSED 拒绝且不落盘。
  const g2 = await store.openTask({ goal: 'acl 封写重放任务', assignments: [{ id: 'a', task: '发言' }], sessionId: OWNER })
  assert.equal(g2.ok, true, JSON.stringify(g2))
  const t2 = g2.taskId
  const log2 = logId(t2)
  assert.equal((await logs.manage({ action: 'create', id: log2, type: 'log', opId: 'rv-log-2' }, OWNER)).ok, true)
  const sealArgs = { summary: '封写前发言', content: '封写前正文', taskId: t2, tags: ['task:' + t2], attach: { action: 'append', id: log2, opId: 'rv-seal-append' } }
  const sealedFirst = await svc.remember(sealArgs, ownerActor())
  assertSuccess(sealedFirst, sealArgs.summary)
  assert.equal(sealedFirst.attachment.seq, 1)
  const closeRes = await store.closeTask({ taskId: t2, conclusion: '封写重放测试', sessionId: OWNER })
  assert.equal(closeRes.ok, true, JSON.stringify(closeRes))
  const afterSeal = await snapshotTree(root)
  const replayAfterSeal = await svc.remember(cloneArgs(sealArgs), ownerActor())
  assert.deepEqual(replayAfterSeal, sealedFirst, '封写后原号原参应原样返回原回执')
  assert.deepEqual(await snapshotTree(root), afterSeal)
  const newAfterSeal = await svc.remember({ summary: '封写后发言', content: '封写后正文', taskId: t2, tags: ['task:' + t2], attach: { action: 'append', id: log2, opId: 'rv-after-seal' } }, ownerActor())
  assertDenied(newAfterSeal, 'CLOSED')
  assert.deepEqual(await snapshotTree(root), afterSeal)
  const log2Inspect = await logs.manage({ action: 'inspect', id: log2 }, OWNER)
  assert.equal(log2Inspect.ok, true)
  assert.equal(log2Inspect.closed, true)
  assert.equal(log2Inspect.throughSeq, 1)
  assert.equal(log2Inspect.rev, 3)
  const log2Items = await logs.manage({ action: 'list', id: log2, limit: 30 }, OWNER)
  assert.equal(log2Items.ok, true, JSON.stringify(log2Items))
  assert.deepEqual(log2Items.items.map((i) => [i.seq, i.targetId, i.actorSessionId]), [[1, sealedFirst.memoryId, OWNER]])
  const cold = new MemoryStore(file)
  await cold.ensureLoaded()
  assert.equal(cold.memories.get(sealedFirst.memoryId).source, 'internal')
})

// 作用域与 opId 隔离；与普通 pointer/log 共用真实 opId；同名异型、错误版本与状态错误。
test('T6 作用域/opId 隔离、跨工具同号 OP_REUSED、同名异型与状态错误形状', async (t) => {
  const { root, file, store, pointers, svc } = await fixture(t)
  const lookup = (id) => store.memories.get(id)
  const owner = () => ownerActor()

  const g1 = await store.openTask({ goal: 'acl 隔离 T1', assignments: [{ id: 'a', task: '甲' }], sessionId: OWNER })
  const g2 = await store.openTask({ goal: 'acl 隔离 T2', assignments: [{ id: 'a', task: '乙' }], sessionId: OWNER })
  assert.equal(g1.ok, true, JSON.stringify(g1))
  assert.equal(g2.ok, true, JSON.stringify(g2))
  const t1 = g1.taskId
  const t2 = g2.taskId
  assert.equal((await store.updateTask({ taskId: t1, assign: 'a', status: 'pending', workerSessionId: W1, sessionId: OWNER })).ok, true)
  const logs = new TaskLogStore(store)
  for (const [tid, opId] of [[t1, 'iso-log-1'], [t2, 'iso-log-2']]) {
    const made = await logs.manage({ action: 'create', id: logId(tid), type: 'log', opId }, OWNER)
    assert.equal(made.ok, true, JSON.stringify(made))
  }

  // 同一个 opId 'iso-same-op'：global / session / task:T1 / task:T2 / 不同会话各自独立。
  const same = 'iso-same-op'
  const gA = await svc.remember({ summary: '同号全局', content: '正文', attach: { action: 'create', id: 'ptr:global/iso/one', type: 'ref', opId: same } }, owner())
  assertSuccess(gA, '同号全局')
  const sA = await svc.remember({ summary: '同号会话', content: '正文', attach: { action: 'create', id: 'ptr:session/iso/one', type: 'ref', opId: same } }, actor(W1, false))
  assertSuccess(sA, '同号会话')
  const tA1 = await svc.remember({ summary: '同号任务一', content: '正文', taskId: t1, tags: ['task:' + t1], attach: { action: 'append', id: logId(t1), opId: same } }, owner())
  assertSuccess(tA1, '同号任务一')
  const tA2 = await svc.remember({ summary: '同号任务二', content: '正文', taskId: t2, tags: ['task:' + t2], attach: { action: 'append', id: logId(t2), opId: same } }, owner())
  assertSuccess(tA2, '同号任务二')
  const mB = await svc.remember({ summary: '同号另会话全局', content: '正文', attach: { action: 'create', id: 'ptr:global/iso/two', type: 'ref', opId: same } }, actor(W2, false))
  assertSuccess(mB, '同号另会话全局')
  const wA1 = await svc.remember({ summary: '同号同图另工作者', content: '正文', taskId: t1, tags: ['task:' + t1], attach: { action: 'append', id: logId(t1), opId: same } }, actor(W1, false))
  assertSuccess(wA1, '同号同图另工作者')
  assert.equal(tA1.attachment.seq, 1)
  assert.equal(tA2.attachment.seq, 1)
  assert.equal(wA1.attachment.seq, 2)
  assert.equal((await pointers.manage({ action: 'inspect', id: 'ptr:global/iso/one' }, owner(), lookup)).targetId, gA.memoryId)
  assert.equal((await pointers.manage({ action: 'inspect', id: 'ptr:session/iso/one' }, actor(W1, false), lookup)).targetId, sA.memoryId)
  const log1 = await logs.manage({ action: 'list', id: logId(t1), limit: 30 }, OWNER)
  const log2 = await logs.manage({ action: 'list', id: logId(t2), limit: 30 }, OWNER)
  assert.equal(log1.ok, true, JSON.stringify(log1))
  assert.equal(log2.ok, true, JSON.stringify(log2))
  assert.deepEqual(log1.items.map((i) => [i.seq, i.targetId, i.actorSessionId]), [[1, tA1.memoryId, OWNER], [2, wA1.memoryId, W1]])
  assert.deepEqual(log2.items.map((i) => [i.seq, i.targetId, i.actorSessionId]), [[1, tA2.memoryId, OWNER]])

  // 与普通 pointer 工具共用实际 opId：先普通后 attach 异参 → OP_REUSED 且零落盘。
  const targetPlain = await store.remember({ summary: '普通目标', content: '普通正文', sessionId: OWNER })
  const plainCreate = await pointers.manage({ action: 'create', id: 'ptr:global/collide/plain', type: 'ref', target: targetPlain.id, opId: 'shared-pointer-op' }, owner(), lookup)
  assert.equal(plainCreate.ok, true, JSON.stringify(plainCreate))
  const countBefore = store.memories.size
  const snapBefore = await snapshotTree(root)
  const collide1 = await svc.remember({ summary: '撞号挂接', content: '正文', attach: { action: 'create', id: 'ptr:global/collide/attach', type: 'ref', opId: 'shared-pointer-op' } }, owner())
  assertDenied(collide1, 'OP_REUSED')
  assert.equal(store.memories.size, countBefore)
  assert.deepEqual(await snapshotTree(root), snapBefore, '撞号 OP_REUSED 不得预留记忆或写日志')

  // 先 attach 后普通 pointer：同号原参 replay 同回执；异参 OP_REUSED。
  const attachCreate = await svc.remember({ summary: '挂接建 Ref', content: '正文', attach: { action: 'create', id: 'ptr:global/collide/attach', type: 'ref', opId: 'attach-pointer-op' } }, owner())
  assertSuccess(attachCreate, '挂接建 Ref')
  assert.deepEqual(await pointers.manage({ action: 'create', id: 'ptr:global/collide/other', type: 'ref', target: targetPlain.id, opId: 'attach-pointer-op' }, owner(), lookup), { ok: false, code: 'OP_REUSED' })
  assert.deepEqual(await pointers.manage({ action: 'create', id: 'ptr:global/collide/attach', type: 'ref', target: attachCreate.memoryId, opId: 'attach-pointer-op' }, owner(), lookup), attachCreate.attachment)

  // 与普通 task log 共用 opId：先普通后 attach → OP_REUSED 零落盘；先 attach 后普通同参 replay、异参 OP_REUSED。
  const ownT = await store.remember({ summary: '任务普通目标', content: '正文', taskId: t2, tags: ['task:' + t2], sessionId: OWNER })
  assert.deepEqual(ownT.taskId, t2)
  const plainAppend = await logs.manage({ action: 'append', id: logId(t2), target: ownT.id, opId: 'shared-log-op' }, OWNER)
  assert.equal(plainAppend.ok, true, JSON.stringify(plainAppend))
  const snapLog = await snapshotTree(root)
  const countLog = store.memories.size
  const collide2 = await svc.remember({ summary: '撞日志号', content: '正文', taskId: t2, tags: ['task:' + t2], attach: { action: 'append', id: logId(t2), opId: 'shared-log-op' } }, owner())
  assertDenied(collide2, 'OP_REUSED')
  assert.equal(store.memories.size, countLog)
  assert.deepEqual(await snapshotTree(root), snapLog, '撞日志号不得新增记忆或追加')
  const attachAppend = await svc.remember({ summary: '挂接追加', content: '正文', taskId: t2, tags: ['task:' + t2], attach: { action: 'append', id: logId(t2), opId: 'attach-log-op' } }, owner())
  assertSuccess(attachAppend, '挂接追加')
  assert.deepEqual(await logs.manage({ action: 'append', id: logId(t2), target: attachAppend.memoryId, opId: 'attach-log-op' }, OWNER), attachAppend.attachment)
  assert.deepEqual(await logs.manage({ action: 'append', id: logId(t2), target: ownT.id, opId: 'attach-log-op' }, OWNER), { ok: false, code: 'OP_REUSED' })

  // 同名异型、版本、关闭、缺库等状态/类型错误：统一失败形状且不写盘、不占号。
  const mkMap = await pointers.manage({ action: 'create', id: 'ptr:global/types/map', type: 'map', opId: 'ty-map-1' }, owner(), lookup)
  assert.equal(mkMap.ok, true, JSON.stringify(mkMap))
  const refB = await svc.remember({ summary: '类型 Ref', content: '正文', attach: { action: 'create', id: 'ptr:global/types/ref', type: 'ref', opId: 'ty-ref-1' } }, owner())
  assertSuccess(refB, '类型 Ref')
  const closedRef = await svc.remember({ summary: '将关闭 Ref', content: '正文', attach: { action: 'create', id: 'ptr:global/types/closed', type: 'ref', opId: 'ty-closed-1' } }, owner())
  assertSuccess(closedRef, '将关闭 Ref')
  assert.equal((await pointers.manage({ action: 'close', id: 'ptr:global/types/closed', expectedRev: 1, opId: 'ty-close-1' }, owner(), lookup)).ok, true)
  const put0 = await svc.remember({ summary: '键基线', content: '正文', attach: { action: 'put', id: 'ptr:global/types/map', key: 'k1', expectedKeyRev: 0, opId: 'ty-put-0' } }, owner())
  assertSuccess(put0, '键基线')
  const beforeErr = await snapshotTree(root)
  const countErr = store.memories.size
  let e = 0
  const memOf = (attach) => ({ summary: '类型错误尝试', content: '正文', attach })
  const errCases = [
    ['create map', memOf({ action: 'create', id: 'ptr:global/types/newmap', type: 'map', opId: 'ty-e' + (++e) }), 'TYPE_MISMATCH'],
    ['set map', memOf({ action: 'set', id: 'ptr:global/types/map', expectedRev: put0.attachment.rev, opId: 'ty-e' + (++e) }), 'TYPE_MISMATCH'],
    ['put ref', memOf({ action: 'put', id: 'ptr:global/types/ref', key: 'k', expectedKeyRev: 0, opId: 'ty-e' + (++e) }), 'TYPE_MISMATCH'],
    ['create existing ref', memOf({ action: 'create', id: 'ptr:global/types/ref', type: 'ref', opId: 'ty-e' + (++e) }), 'CONFLICT'],
    ['create map as ref', memOf({ action: 'create', id: 'ptr:global/types/map', type: 'ref', opId: 'ty-e' + (++e) }), 'CONFLICT'],
    ['set wrong rev', memOf({ action: 'set', id: 'ptr:global/types/ref', expectedRev: 7, opId: 'ty-e' + (++e) }), 'CONFLICT'],
    ['put wrong keyrev', memOf({ action: 'put', id: 'ptr:global/types/map', key: 'k1', expectedKeyRev: 7, opId: 'ty-e' + (++e) }), 'CONFLICT'],
    ['set closed', memOf({ action: 'set', id: 'ptr:global/types/closed', expectedRev: 2, opId: 'ty-e' + (++e) }), 'CLOSED'],
    ['set missing', memOf({ action: 'set', id: 'ptr:global/types/missing', expectedRev: 1, opId: 'ty-e' + (++e) }), 'UNAVAILABLE'],
    ['put missing map', memOf({ action: 'put', id: 'ptr:global/types/missing', key: 'k', expectedKeyRev: 0, opId: 'ty-e' + (++e) }), 'UNAVAILABLE'],
  ]
  for (const [label, args, code] of errCases) {
    assert.deepEqual(await svc.remember(args, owner()), { ok: false, code, attachmentPending: false }, label)
  }
  assert.deepEqual(await snapshotTree(root), beforeErr, '状态/类型错误不得写任何文件')
  assert.equal(store.memories.size, countErr)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:global/types/ref' }, owner(), lookup), { ok: true, pointerId: refB.attachment.pointerId, rev: 1, targetId: refB.memoryId })
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: 'ptr:global/types/map', key: 'k1' }, owner(), lookup), { ok: true, pointerId: mkMap.pointerId, rev: 2, key: 'k1', keyRev: 1, targetId: put0.memoryId })
})

// 已预留且仍有效：用真实指针库写锁制造提交阶段 BUSY；必须报告 memoryId/pending/memorySaved，原号原参重试恢复；
// 提交等待中会话身份失效：返回无披露 UNAVAILABLE，不后台补提交，恢复身份后原号原参可取回同一张记忆并完成挂接。
test('T7 已预留在途失败与等待中失效身份：BUSY pending 形状、原号原参恢复、不披露且不后台提交', async (t) => {
  const { root, file, store, pointers, svc } = await fixture(t, { busyMs: 900 })
  const lookup = (id) => store.memories.get(id)
  const owner = () => ownerActor()
  const { DatabaseSync } = await import('node:sqlite')
  const ref = 'ptr:global/lock/ref'
  const base = await svc.remember({ summary: '占锁基线', content: '正文', attach: { action: 'create', id: ref, type: 'ref', opId: 'lk-base-1' } }, owner())
  assertSuccess(base, '占锁基线')
  assert.equal(store.memories.size, 1)

  // A. 指针库被另一连接 BEGIN IMMEDIATE 占住：主库已插入，但提交拿不到锁 → BUSY + pending。
  const setArgs = { summary: '占锁待提交', content: '待提交正文', attach: { action: 'set', id: ref, expectedRev: 1, opId: 'lk-set-1', reason: '占锁测试' } }
  const holder = new DatabaseSync(pointerFileFor(file))
  holder.exec('BEGIN IMMEDIATE')
  let pendingRes
  try {
    const pending = svc.remember(cloneArgs(setArgs), owner())
    const deadline = Date.now() + 3000
    while (store.memories.size < 2 && Date.now() < deadline) await sleep(5)
    assert.equal(store.memories.size, 2, '提交前主库应已保存预留记忆')
    pendingRes = await pending
  } finally { holder.close() }
  const inserted = [...store.memories.values()].find((m) => m.id !== base.memoryId)
  assert.ok(inserted, '应存在已保存的新记忆')
  assert.deepEqual(pendingRes, { ok: false, code: 'BUSY', memoryId: inserted.id, attachmentPending: true, memorySaved: true })
  assert.equal(Object.hasOwn(pendingRes, 'summary'), false)
  assert.equal(store.memories.size, 2)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: ref }, owner(), lookup), { ok: true, pointerId: base.attachment.pointerId, rev: 1, targetId: base.memoryId })

  // 锁已释放：原号原参重试沿同一 memoryId 完成提交，不新建第二条记忆。
  const retried = await svc.remember(cloneArgs(setArgs), owner())
  assertSuccess(retried, setArgs.summary)
  assert.equal(retried.memoryId, inserted.id)
  assert.equal(retried.id, inserted.id)
  assert.equal(retried.attachmentPending, false)
  assert.equal(retried.attachment.ok, true)
  assert.equal(retried.attachment.rev, 2)
  assert.equal(retried.attachment.targetId, inserted.id)
  assert.equal(retried.attachment.previousTarget, base.memoryId)
  assert.equal(retried.attachment.pointerId, base.attachment.pointerId)
  assert.equal(retried.attachment.opId, 'lk-set-1')
  assert.equal(store.memories.size, 2, '恢复重试不得落第二条记忆')
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: ref }, owner(), lookup), { ok: true, pointerId: base.attachment.pointerId, rev: 2, targetId: inserted.id })

  // B. 提交等待中清空 sessionId（唯一仍能撤掉全局身份的方式）：无 memoryId/无摘要；释放锁后不后台补提交；恢复身份后原号原参完成。
  const revRef = 'ptr:global/lock/revoke'
  const base2 = await svc.remember({ summary: '撤权基线', content: '正文', attach: { action: 'create', id: revRef, type: 'ref', opId: 'lk-base-2' } }, owner())
  assertSuccess(base2, '撤权基线')
  const setArgs2 = { summary: '等待中被撤权', content: '不应披露的正文', attach: { action: 'set', id: revRef, expectedRev: 1, opId: 'lk-set-2' } }
  const ra = actor(OWNER, false)
  const beforeIds = new Set(store.memories.keys())
  const holder2 = new DatabaseSync(pointerFileFor(file))
  holder2.exec('BEGIN IMMEDIATE')
  let revokedRes
  let orphan
  try {
    const pending = svc.remember(cloneArgs(setArgs2), ra)
    const deadline = Date.now() + 3000
    while (store.memories.size < beforeIds.size + 1 && Date.now() < deadline) await sleep(5)
    orphan = [...store.memories.values()].find((m) => !beforeIds.has(m.id))
    assert.ok(orphan, '撤权前主库应已保存新卡')
    ra.sessionId = ''
    revokedRes = await pending
  } finally { holder2.close() }
  assertDenied(revokedRes, 'UNAVAILABLE')
  const revokedJson = JSON.stringify(revokedRes)
  assert.equal(revokedJson.includes(orphan.id), false, '无权失败不得披露 memoryId')
  assert.equal(revokedJson.includes('等待中被撤权'), false, '无权失败不得披露摘要')
  assert.equal(revokedJson.includes('不应披露的正文'), false)
  assert.equal(store.memories.size, beforeIds.size + 1)
  await sleep(120)
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: revRef }, owner(), lookup), { ok: true, pointerId: base2.attachment.pointerId, rev: 1, targetId: base2.memoryId }, '释放锁后不得后台补提交')
  assertDenied(await svc.remember(cloneArgs(setArgs2), ra), 'UNAVAILABLE')
  assert.equal(store.memories.size, beforeIds.size + 1, '无权重试不得新建记忆')
  ra.sessionId = OWNER
  const recovered = await svc.remember(cloneArgs(setArgs2), ra)
  assertSuccess(recovered, setArgs2.summary)
  assert.equal(recovered.memoryId, orphan.id)
  assert.equal(recovered.attachment.rev, 2)
  assert.equal(recovered.attachment.targetId, orphan.id)
  assert.equal(recovered.attachment.previousTarget, base2.memoryId)
  assert.equal(store.memories.size, beforeIds.size + 1, '恢复会话身份后沿原 memoryId 完成，不新建')
  assert.deepEqual(await pointers.manage({ action: 'inspect', id: revRef }, owner(), lookup), { ok: true, pointerId: base2.attachment.pointerId, rev: 2, targetId: orphan.id })
  const cold = new MemoryStore(file)
  await cold.ensureLoaded()
  assert.equal(cold.memories.get(orphan.id).source, 'internal')
  assert.equal(cold.memories.get(orphan.id).detail, setArgs2.content)
})

// 补充对照：append 的来源保留、append 保留类标签；external/validation 与畸形/缺失 keyGrants 都不再限制全局写；失效身份不泄露。
test('T8 来源保留于日志项，保留标签 append 归 INVALID_TARGET，legacy keyGrants 不再限制全局写，失效身份不泄露', async (t) => {
  const { root, store, pointers, svc } = await fixture(t)
  const logs = new TaskLogStore(store)
  const g = await store.openTask({ goal: 'acl 来源补充', assignments: [{ id: 'a', task: '甲' }], sessionId: OWNER })
  assert.equal(g.ok, true, JSON.stringify(g))
  const taskId = g.taskId
  assert.equal((await store.updateTask({ taskId, assign: 'a', status: 'pending', workerSessionId: W1, sessionId: OWNER })).ok, true)
  const log = logId(taskId)
  assert.equal((await logs.manage({ action: 'create', id: log, type: 'log', opId: 'src-log-1' }, OWNER)).ok, true)

  const extArgs = { summary: '外部来源发言', content: '外部来源正文', source: 'external', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'src-app-ext' } }
  const ext = await svc.remember(extArgs, ownerActor())
  assertSuccess(ext, extArgs.summary)
  assert.equal(store.memories.get(ext.memoryId).source, 'external')
  assert.equal(store.memories.get(ext.memoryId).detail, extArgs.content)
  assert.equal(ext.attachment.seq, 1)
  const valArgs = { summary: '验证来源答复', content: '验证来源正文', source: 'validation', taskId, tags: ['task:' + taskId], attach: { action: 'append', id: log, opId: 'src-app-val', replyTo: 1 } }
  const val = await svc.remember(valArgs, actor(W1, false))
  assertSuccess(val, valArgs.summary)
  assert.equal(store.memories.get(val.memoryId).source, 'validation')
  assert.equal(val.attachment.seq, 2)
  assert.equal(val.attachment.replyTo, 1)
  const list = await logs.manage({ action: 'list', id: log, limit: 30 }, OWNER)
  assert.equal(list.ok, true, JSON.stringify(list))
  assert.deepEqual(list.items.map((i) => [i.seq, i.targetId, i.source]), [[1, ext.memoryId, 'external'], [2, val.memoryId, 'validation']])

  // append 携带保留/交接/评审类标签：即便有权限也 INVALID_TARGET，不落盘。
  for (const badTag of ['task-result', 'task-summary', 'identity-pointer', 'task-graph', 'task-handoff', 'task-review-event', 'assign:a', 'assign=a']) {
    assertDenied(await svc.remember({ summary: '保留标签发言', content: '正文', taskId, tags: ['task:' + taskId, badTag], attach: { action: 'append', id: log, opId: 'src-badtag-' + badTag.replace(':', '-') } }, ownerActor()), 'INVALID_TARGET')
  }
  // 来源 external/validation 不改变同库全局写权：非维护者也可改入口，旧卡来源保留、新卡按请求来源。
  const ref = 'ptr:global/src/ref'
  const created = await svc.remember({ summary: '外部来源入口', content: '正文', source: 'external', attach: { action: 'create', id: ref, type: 'ref', opId: 'src-ref-1' } }, ownerActor())
  assertSuccess(created, '外部来源入口')
  const changed = await svc.remember({ summary: '外部来源同库改入口', content: '改指正文', source: 'external', attach: { action: 'set', id: ref, expectedRev: 1, opId: 'src-ref-set' } }, actor(W1, false))
  assertSuccess(changed, '外部来源同库改入口')
  assert.equal(changed.attachment.rev, 2)
  assert.equal(changed.attachment.previousTarget, created.memoryId)
  assert.equal(changed.attachment.targetId, changed.memoryId)
  assert.equal(store.memories.get(changed.memoryId).source, 'external')
  assert.equal(store.memories.get(created.memoryId).source, 'external')
  const validated = await svc.remember({ summary: '验证来源同库改入口', content: '验证改指正文', source: 'validation', attach: { action: 'set', id: ref, expectedRev: 2, opId: 'src-ref-set-validation' } }, actor(W2, false))
  assertSuccess(validated, '验证来源同库改入口')
  assert.equal(validated.attachment.rev, 3)
  assert.equal(validated.attachment.previousTarget, changed.memoryId)
  assert.equal(validated.attachment.targetId, validated.memoryId)
  assert.equal(store.memories.get(validated.memoryId).source, 'validation')
  assert.equal(store.memories.get(changed.memoryId).source, 'external')
  assert.equal(store.memories.get(created.memoryId).source, 'external')

  // keyGrants（含畸形/缺失）仅旧字段：不授权也不限制；同库任意有效会话可写全局 Map，CAS 仍生效。
  const mapId = 'ptr:global/src/map'
  const mk = await pointers.manage({ action: 'create', id: mapId, type: 'map', opId: 'src-map-1' }, ownerActor(), (id) => store.memories.get(id))
  assert.equal(mk.ok, true, JSON.stringify(mk))
  const putArgs = { summary: '无授权写全局键', content: '无授权键正文', attach: { action: 'put', id: mapId, key: 'k1', expectedKeyRev: 0, opId: 'src-put-1' } }
  const put = await svc.remember(cloneArgs(putArgs), actor(W1, false, 'not-an-array'))
  assertSuccess(put, putArgs.summary)
  assert.equal(put.attachment.key, 'k1')
  assert.equal(put.attachment.keyRev, 1)
  assert.equal(store.memories.get(put.memoryId).source, 'internal')
  const snapAfterPut = await snapshotTree(root)
  for (const [label, legacy] of [
    ['无 keyGrants', actor(W1, false)],
    ['空 keyGrants', actor(W1, false, [])],
    ['畸形 keyGrants', actor(W1, false, [{ id: mapId, key: 7 }])],
    ['其他 key', actor(W1, false, [{ id: mapId, key: 'k2' }])],
    ['授其他对象 id', actor(W1, false, [{ id: 'ptr:global/src/other', key: 'k1' }])],
    ['maintainer 翻转', actor(W1, true, [{ id: mapId, key: 'k1' }])],
  ]) assert.deepEqual(await svc.remember(cloneArgs(putArgs), legacy), put, label + '：同号同参应重放原回执')
  assert.deepEqual(await snapshotTree(root), snapAfterPut, '旧字段变化下的重放不得写盘')
  assertDenied(await svc.remember({ summary: '旧字段变化且换参', content: '换正文', attach: { action: 'put', id: mapId, key: 'k2', expectedKeyRev: 0, opId: 'src-put-1' } }, actor(W1, false)), 'OP_REUSED')
  // 真正失效的身份才拒绝且零落盘；旧 keyGrants 再畸形也补不上身份。
  const denied = await svc.remember(cloneArgs(putArgs), { sessionId: '', maintainer: false, keyGrants: [{ id: mapId, key: 'k1' }] })
  assertDenied(denied, 'UNAVAILABLE')
  assert.equal(JSON.stringify(denied).includes(put.memoryId), false)
  assert.equal(JSON.stringify(denied).includes(put.attachment.pointerId), false)
  assert.equal(JSON.stringify(denied).includes(putArgs.summary), false)
  assert.deepEqual(await snapshotTree(root), snapAfterPut, '无身份拒绝不得写盘')
  // 另一会话写另一键正常成功（不需旧授权）。
  const other = await svc.remember({ summary: 'W3 写另一键', content: '另一键正文', attach: { action: 'put', id: mapId, key: 'k2', expectedKeyRev: 0, opId: 'src-put-2' } }, actor(W3, false))
  assertSuccess(other, 'W3 写另一键')
  assert.equal(other.attachment.key, 'k2')
  assert.equal(other.attachment.keyRev, 1)
  assert.equal(other.attachment.pointerId, mk.pointerId)
  // 版本 CAS 仍守：旧 expectedKeyRev 对新键拒绝且不写盘。
  const snapOther = await snapshotTree(root)
  const countOther = store.memories.size
  assertDenied(await svc.remember({ summary: 'W2 旧版本覆写 k2', content: '不应落盘', attach: { action: 'put', id: mapId, key: 'k2', expectedKeyRev: 0, opId: 'src-put-stale' } }, actor(W2, false)), 'CONFLICT')
  assert.deepEqual(await snapshotTree(root), snapOther)
  assert.equal(store.memories.size, countOther)
})
