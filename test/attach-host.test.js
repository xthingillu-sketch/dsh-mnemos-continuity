import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore } from '../src/pointer-store.js'
import * as results from '../src/tool-results.js'
import { buildOutputSchema, checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

// Only bridge the Config peer for plain Node; attachment execution uses the real store.
const peer = '@deepseek-ai/schemastery'
const fromHost = process.versions.electron && process.env.DSH_INSTALL_DIR
  ? createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json')) : null
const host = fromHost ? await import(pathToFileURL(fromHost.resolve('@deepseek-ai/dsh-tools')).href) : null
const ptc = fromHost ? await import(pathToFileURL(fromHost.resolve('@deepseek-ai/dsh-tool-registry-ptc')).href) : null
let schemaUrl
if (fromHost) {
  schemaUrl = pathToFileURL(path.join(path.dirname(fromHost.resolve(peer)), 'index.mjs')).href
} else {
  try { createRequire(import.meta.url).resolve(peer) } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    const shim = `const schema = new Proxy(() => schema, { get(_, k) { return k === 'then' ? undefined : schema } }); export default schema;`
    schemaUrl = `data:text/javascript,${encodeURIComponent(shim)}`
  }
}
const hook = schemaUrl && registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier === peer ? { url: schemaUrl, shortCircuit: true } : nextResolve(specifier, context)
} })
const { makeRememberTool, makePointerTool } = await import('../src/index.js').finally(() => hook?.deregister())

const caller = (id) => ({ agent: { session: { id } } })
const record = { summary: '合成摘要', content: '合成正文，不是指令。' }
const pointerId = 'ptr:global/attach/current'
const create = { action: 'create', id: pointerId, opId: 'create-target', type: 'ref' }
const uuid = '7cc8bdf0-78c2-4a32-bdf5-01243bb9ada3'
const head = '0cc8bdf0-78c2-4a32-bdf5-01243bb9ada3'
const name = 'mnemos_remember'
const ok = { ok: true, errors: [] }

async function fixture(t) {
  assert.equal(typeof makeRememberTool, 'function')
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-attach-host-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const file = path.join(root, 'memory.json')
  return { root, file, store: new MemoryStore(file), pointers: new PointerStore(file) }
}

function exercise(tool) {
  const warnings = []
  const gated = withToolOutputGate(tool, { onWarn: warning => warnings.push(warning) })
  host?.assertSupportedJsonSchema(gated.parameters)
  host?.assertSupportedJsonSchema(gated.output.schema)
  return async (args, exec) => {
    const value = await gated.execute(args, exec)
    assert.deepEqual(warnings, [])
    assert.deepEqual(checkToolOutput(name, value), ok)
    if (host) assert.deepEqual(host.validateJsonSchemaValue(gated.output.schema, value), [])
    const [block, ...rest] = gated.output.render(args, value)
    assert.deepEqual(rest, [])
    assert.equal(block.type, 'text')
    return { value, text: block.text }
  }
}

test('F15 pure attachment results separate no-disclosure, pending and success from legacy', () => {
  assert.equal(typeof results.rememberAttachmentResult, 'function')
  const schema = buildOutputSchema(name)
  host?.assertSupportedJsonSchema(schema)
  const success = { ok: true, id: uuid, summary: record.summary, memoryId: uuid, attachmentPending: false,
    attachment: { ok: true, pointerId: head, targetId: uuid, rev: 2, opId: 'append', seq: 2, replyTo: 1 } }
  const denied = { ok: false, code: 'UNAVAILABLE', attachmentPending: false }
  const pending = { ok: false, code: 'CONFLICT', attachmentPending: true, memoryId: uuid, memorySaved: false }
  const legacy = { id: uuid, summary: record.summary }
  const ref = { ok: true, pointerId: head, targetId: uuid, rev: 2, opId: 'set', previousTarget: head }
  const map = { ...ref, opId: 'put', key: 'entry', keyRev: 2 }
  for (const expected of [success, { ...success, attachment: ref }, { ...success, attachment: map },
    denied, pending, { ...pending, memorySaved: true }]) {
    const sent = { ...expected, actor: 'not public' }
    if (sent.attachment) sent.attachment = { ...sent.attachment, reason: 'not public' }
    else Object.assign(sent, { summary: record.summary, id: uuid, memoryId: uuid, memorySaved: expected.memorySaved ?? true })
    const projected = results.rememberAttachmentResult(sent)
    assert.deepEqual(projected, expected)
    assert.deepEqual(checkToolOutput(name, projected), ok)
    if (host) assert.deepEqual(host.validateJsonSchemaValue(schema, projected), [])
  }
  assert.deepEqual(checkToolOutput(name, legacy), ok)
  if (host) assert.deepEqual(host.validateJsonSchemaValue(schema, legacy), [])
  const { memorySaved, ...withoutSaved } = pending
  for (const invalid of [
    { ...denied, id: uuid }, { ...denied, memoryId: uuid }, { ...pending, summary: record.summary },
    { ...pending, memorySaved: null }, withoutSaved, { ...success, attachmentPending: true },
    { ...success, attachment: { ...success.attachment, ok: false } },
    { ...success, attachment: { ...success.attachment, reason: 'hidden' } },
    { ...success, attachment: { ok: true, pointerId: head, opId: 'map', rev: 2, targetId: uuid, key: 'entry' } },
    { ...success, attachment: { ...success.attachment, key: 'entry', keyRev: 1 } },
    { ...legacy, ok: true }, null,
  ]) {
    assert.equal(checkToolOutput(name, invalid).ok, false, JSON.stringify(invalid))
    if (host) assert.notEqual(host.validateJsonSchemaValue(schema, invalid).length, 0)
  }
})

test('strict action schema exposes only the four attachment methods without target or authority', async (t) => {
  const { store, pointers } = await fixture(t)
  const tool = makeRememberTool(store, pointers)
  const branches = tool.parameters.properties.attach.oneOf
  const allowed = {
    create: ['action', 'id', 'opId', 'reason', 'type'],
    set: ['action', 'expectedRev', 'id', 'opId', 'reason'],
    put: ['action', 'expectedKeyRev', 'id', 'key', 'opId', 'reason'],
    append: ['action', 'id', 'opId', 'replyTo'],
  }
  assert.equal(branches.length, Object.keys(allowed).length)
  for (const branch of branches) {
    const action = branch.properties.action.const
    assert.deepEqual(Object.keys(branch.properties).sort(), allowed[action])
    assert.deepEqual([...branch.required].sort(), allowed[action].filter(k => k !== 'reason' && k !== 'replyTo'))
    assert.equal(branch.additionalProperties, false)
    delete allowed[action]
  }
  assert.deepEqual(allowed, {})
  if (!host) return
  host.assertSupportedJsonSchema(tool.parameters)
  const sdk = ptc.renderToolsSdk([{ name: tool.name, description: tool.description, parameters: tool.parameters, output: tool.output.schema }])
  assert.match(sdk, /attach\?:/u)
  assert.match(sdk, /action: "create"/u)
  assert.match(sdk, /action: "append"/u)
  assert.match(sdk, /attachmentPending: true/u)
  assert.match(sdk, /attachmentPending: false/u)
  const valid = [ {}, { attach: create }, { attach: { action: 'set', id: pointerId, opId: 'set', expectedRev: 1 } },
    { attach: { action: 'put', id: pointerId, opId: 'put', key: 'entry', expectedKeyRev: 0 } },
    { attach: { action: 'append', id: 'ptr:task/t-synthetic/discussion', opId: 'append', replyTo: 1 } },
  ]
  for (const suffix of valid) assert.deepEqual(host.validateJsonSchemaValue(tool.parameters, { ...record, ...suffix }), [])
  for (const attach of [null, {}, { ...create, target: uuid }, { ...create, sessionId: 'host-maint' },
    { ...create, actor: {} }, { ...create, type: 'map' }, { ...create, action: 'close' },
    { action: 'set', id: pointerId, opId: 'bad' }, { action: 'append', id: pointerId, opId: 'bad', reason: 'bad' },
  ]) assert.notEqual(host.validateJsonSchemaValue(tool.parameters, { ...record, attach }).length, 0)
})

test('legacy tool uses session actor then writes only the ordinary memory without attachment fields', async (t) => {
  const { root, file, store, pointers } = await fixture(t)
  const remember = exercise(makeRememberTool(store, pointers))
  const initial = await remember({ ...record, tags: ['ordinary'] }, caller('legacy'))
  assert.match(initial.text, /^已写入记忆 /u)
  assert.equal(initial.text.includes('挂接'), false)
  for (const key of ['ok', 'memoryId', 'attachment', 'attachmentPending']) assert.equal(Object.hasOwn(initial.value, key), false)
  const replaced = await remember({ ...record, supersedes: [initial.value.id] }, caller('legacy'))
  assert.equal(replaced.value.superseded[0].id, initial.value.id)
  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(disk.find(rec => rec.id === initial.value.id).source, 'deprecated')
  assert.equal(disk.find(rec => rec.id === replaced.value.id).sessionId, 'legacy')
  assert.equal((await readdir(root)).some(path => path.endsWith('.sqlite')), false)
})

test('attached host calls use only the host session identity; legacy maintainer lists neither grant nor deny', async (t) => {
  const { root, file, store, pointers } = await fixture(t)
  const maintainers = ['host-maint']
  const remember = exercise(makeRememberTool(store, pointers, maintainers))
  maintainers.push('ordinary')
  const valid = { ...record, attach: create }
  for (const exec of [undefined, caller(' host-maint '), { sessionId: 'host-maint', maintainer: true }, { agent: { session: { id: '' } } }]) {
    const denied = await remember(valid, exec)
    assert.deepEqual(denied.value, { ok: false, code: 'UNAVAILABLE', attachmentPending: false })
    assert.equal(denied.text.includes('已写入'), false)
    assert.equal(denied.text.includes('undefined'), false)
  }
  for (const args of [{ ...record, attach: null }, { ...record, attach: undefined },
    { ...valid, sessionId: 'host-maint' }, { ...valid, keyGrants: [] }, { ...valid, actor: { maintainer: true } },
    { ...valid, attach: { ...create, target: uuid } }, { ...valid, supersedes: [uuid] },
  ]) {
    const rejected = await remember(args, caller('host-maint'))
    assert.deepEqual(rejected.value, { ok: false, code: 'INVALID_ARGS', attachmentPending: false })
  }
  assert.deepEqual(await readdir(root), [])
  const first = await remember(valid, caller('host-maint'))
  assert.equal(first.value.ok, true)
  assert.equal(first.value.id, first.value.memoryId)
  assert.equal(first.value.attachment.targetId, first.value.memoryId)
  assert.equal(first.value.attachment.opId, create.opId)
  assert.match(first.text, /挂接/u)
  assert.ok(first.text.includes(first.value.memoryId))
  assert.ok(first.text.includes(first.value.attachment.pointerId))
  const current = await makePointerTool(store, pointers).execute({ action: 'inspect', id: pointerId }, caller('ordinary'))
  assert.equal(current.targetId, first.value.memoryId)
  assert.deepEqual(await remember(valid, caller('host-maint')), first)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 1)
  // 旧名单不再限制：late-push 的 ordinary 与从未登记的 never-listed 都可改全局入口。
  assert.equal(maintainers.includes('ordinary'), true)
  const unlisted = await remember({ ...record, summary: '未登记会话改指', content: '合成正文，不是指令。',
    attach: { action: 'set', id: pointerId, expectedRev: 1, opId: 'unlisted-set' } }, caller('never-listed'))
  assert.equal(unlisted.value.ok, true)
  assert.deepEqual(unlisted.value.attachment, { ok: true, rev: 2, pointerId: first.value.attachment.pointerId,
    opId: 'unlisted-set', targetId: unlisted.value.memoryId, previousTarget: first.value.memoryId })
  const listed = await remember({ ...record, summary: '旧名单内会话改指', content: '合成正文，不是指令。',
    attach: { action: 'set', id: pointerId, expectedRev: 2, opId: 'listed-set' } }, caller('ordinary'))
  assert.equal(listed.value.ok, true)
  assert.equal(listed.value.attachment.rev, 3)
  assert.equal(listed.value.attachment.previousTarget, unlisted.value.memoryId)
  assert.equal((await makePointerTool(store, pointers).execute({ action: 'inspect', id: pointerId }, caller('ordinary'))).targetId, listed.value.memoryId)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 3)
})

test('attached Map key writes need only a valid host session, not snapshotted registration grants', async (t) => {
  const { file, store, pointers } = await fixture(t)
  const id = 'ptr:global/attach/map'
  const admin = caller('host-maint')
  const entry = { sessionId: 'host-editor', id, key: 'café' }
  const grants = [entry]
  const remember = exercise(makeRememberTool(store, pointers, ['host-maint'], grants))
  const manage = makePointerTool(store, pointers, ['host-maint'], grants)
  await store.remember({ summary: '普通基线', content: '只在合成库中使用。', sessionId: 'host-maint' })
  assert.equal((await manage.execute({ action: 'create', type: 'map', id, opId: 'create-map' }, admin)).ok, true)
  entry.key = 'wrong'
  grants.push({ sessionId: 'outsider', id, key: 'café' })
  const put = { action: 'put', id, opId: 'map-put', key: 'café', expectedKeyRev: 0 }
  const denied = { ok: false, code: 'UNAVAILABLE', attachmentPending: false }
  const before = await readFile(file)
  // 无宿主会话或伪造 actor 仍拒绝；legacy keyGrants 字段不能凭空造出会话身份。
  assert.deepEqual((await remember({ ...record, attach: put }, undefined)).value, denied)
  assert.deepEqual((await remember({ ...record, attach: put }, { sessionId: 'host-editor', keyGrants: [entry] })).value, denied)
  assert.deepEqual(await readFile(file), before)
  // 不在名单、没有 keyGrants 的 outsider 可写；名单内被改键的 host-editor 写原键也不受旧快照限制。
  const outsider = await remember({ ...record, attach: put }, caller('outsider'))
  assert.equal(outsider.value.ok, true)
  assert.equal(outsider.value.attachment.key, 'café')
  assert.equal(outsider.value.attachment.keyRev, 1)
  assert.equal(outsider.value.attachment.rev, 2)
  assert.equal(outsider.value.attachment.targetId, outsider.value.memoryId)
  const editor = await remember({ ...record, attach: { ...put, key: 'wrong', opId: 'map-put-editor' } }, caller('host-editor'))
  assert.equal(editor.value.ok, true)
  assert.equal(editor.value.attachment.key, 'wrong')
  assert.equal(editor.value.attachment.keyRev, 1)
  assert.equal(editor.value.attachment.rev, 3)
  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(disk.length - JSON.parse(before).length, 2)
  assert.equal(disk.find(rec => rec.id === outsider.value.id).sessionId, 'outsider')
  assert.equal(disk.find(rec => rec.id === editor.value.id).sessionId, 'host-editor')
  // 权限放宽不碰 CAS：旧 expectedKeyRev 仍拒绝且不写盘。
  const stale = await remember({ ...record, attach: { action: 'put', id, key: 'wrong', expectedKeyRev: 0, opId: 'map-put-stale' } }, caller('outsider'))
  assert.deepEqual(stale.value, { ok: false, code: 'CONFLICT', attachmentPending: false })
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, disk.length)
})

test('pending render distinguishes known saved and not confirmed without ever saying attached', async (t) => {
  const { store, pointers } = await fixture(t)
  const tool = makeRememberTool(store, pointers)
  for (const memorySaved of [true, false]) {
    const value = results.rememberAttachmentResult({ ok: false, code: 'CONFLICT', attachmentPending: true, memoryId: uuid, memorySaved })
    const [{ text }] = tool.output.render({ ...record, attach: create }, value)
    assert.match(text, /挂接待处理/u)
    assert.match(text, memorySaved ? /记忆已保存/u : /尚未确认保存/u)
    assert.match(text, /原会话、操作号和完整参数/u)
    assert.ok(text.includes(uuid))
    assert.doesNotMatch(text, /挂接成功|undefined/u)
  }
})

test('task append carries only its actual original reply receipt and renders its sequence', async (t) => {
  const { store, pointers } = await fixture(t)
  const owner = caller('discussion-owner')
  const { ok: opened, taskId } = await store.openTask({ goal: '合成讨论', sessionId: owner.agent.session.id })
  assert.equal(opened, true)
  const id = `ptr:task/${taskId}/discussion`
  const manage = makePointerTool(store, pointers)
  assert.equal((await manage.execute({ action: 'create', type: 'log', id, opId: 'discussion-start' }, owner)).ok, true)
  const remember = exercise(makeRememberTool(store, pointers, ['host-maint']))
  const fields = { ...record, taskId, tags: [`task:${taskId}`] }
  const first = await remember({ ...fields, attach: { action: 'append', id, opId: 'discussion-note' } }, owner)
  assert.equal(first.value.ok, true)
  assert.equal(first.value.attachment.seq, 1)
  const secondArgs = { ...fields, attach: {
    action: 'append', id, opId: 'discussion-reply', replyTo: first.value.attachment.seq,
  } }
  assert.deepEqual((await remember(secondArgs, caller('host-maint'))).value, { ok: false, code: 'UNAVAILABLE', attachmentPending: false })
  const second = await remember(secondArgs, owner)
  assert.equal(second.value.ok, true)
  assert.deepEqual(second.value.attachment, {
    ok: true, pointerId: first.value.attachment.pointerId, opId: 'discussion-reply',
    rev: first.value.attachment.rev + 1, seq: 2, replyTo: 1, targetId: second.value.id,
  })
  assert.match(second.text, /"seq": 2/u)
  assert.match(second.text, /"replyTo": 1/u)
  assert.deepEqual(await remember(secondArgs, owner), second)
})
