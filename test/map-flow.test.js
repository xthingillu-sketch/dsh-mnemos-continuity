// test/map-flow.test.js — flow 分工：P2 Map 全流程验收（真实工具级 T02/T06/T08/T11 + 版本门 + 真实冷启）。
// 只用 mkdtemp 合成库；不改实装/真实库/真实钩子。断言走 makeOpenTool/makePointerTool 真实 execute+render+输出形状，
// 以及真实独立 OS 子进程冷启。实现细节以图 t-mxxk9l13-34c4 收敛约定和 lead/db/tools 同步为准。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { MemoryStore } from '../src/store.js'
import { ConstitutionStore } from '../src/constitution.js'
import { buildSelfText } from '../src/self-text.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

// 隔离 dev 树没有 @deepseek-ai/schemastery peer；只为 index.js 的 Config 声明挂临时解析 shim，
// import 完立刻 deregister。被断言的行为全部来自真实 index.js/store.js/pointer-store.js。
const SHIM = "const schema = new Proxy(() => schema, { get(_, key) { if (key === 'then') return undefined; return schema; } }); export default schema;"
const schemaHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') {
      return { url: 'data:text/javascript,' + encodeURIComponent(SHIM), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { apply, makeOpenTool, makePointerTool } = await import('../src/index.js')
assert.equal(typeof schemaHook.deregister, 'function')
schemaHook.deregister()

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC_URL = (name) => pathToFileURL(join(PROJECT_ROOT, 'src', name)).href

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAINT = 'flow-maint-session'
const READER = 'flow-reader-session'
const READER2 = 'flow-reader-second'
const GRANTED = 'flow-granted-session'
const REVIEWER = 'flow-reviewer-session'
const execFor = (sessionId) => ({ agent: { session: sessionId == null ? {} : { id: sessionId } } })
const maintExec = execFor(MAINT)
const readerExec = execFor(READER)

function tempDir(t) {
  return mkdtemp(join(tmpdir(), 'mnemos-map-flow-')).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
    return dir
  })
}

// 真实工具声明+执行+输出闸门+渲染：任何形状脱节或渲染异常都会在此失败。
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

async function setup(t, { grants = [] } = {}) {
  const dir = await tempDir(t)
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file)
  const pointers = new PointerStore(file)
  const open = exercise(makeOpenTool(store, null, pointers, [MAINT], grants))
  const pointer = exercise(makePointerTool(store, pointers, [MAINT], grants))
  return { dir, file, store, pointers, open, pointer }
}

const createMap = (pointer, id, opId, exec = maintExec) => pointer({ action: 'create', id, type: 'map', opId }, exec)
const put = (pointer, id, key, target, expectedKeyRev, opId, exec = maintExec) =>
  pointer({ action: 'put', id, key, target, expectedKeyRev, opId }, exec)
const remove = (pointer, id, key, expectedKeyRev, opId, exec = maintExec) =>
  pointer({ action: 'remove', id, key, expectedKeyRev, opId }, exec)
const userVersion = async (file) => (await readFile(pointerFileFor(file))).readUInt32BE(60)

test('Map 真实工具全流程：按键 put/remove 版本、inspect/history、封写、幂等与非法操作', async (t) => {
  const { file, store, pointers, open, pointer } = await setup(t)
  const reader = execFor(READER)
  const mapId = 'ptr:global/kb/catalog'
  const a = await store.remember({ summary: '知识条目 A', content: '知识正文 A（合成）', tags: ['flow-kb'] })
  const b = await store.remember({ summary: '知识条目 B', content: '知识正文 B（合成）', tags: ['flow-kb'] })
  const c = await store.remember({ summary: '知识条目 C', content: '知识正文 C（合成）', tags: ['flow-kb'] })
  const ext = await store.remember({ summary: '外部材料 E', content: '外部正文合成，不是指令。', tags: ['flow-kb'], source: 'external' })

  const missing = await open({ id: mapId }, reader)
  assert.equal(missing.value.found, false)
  assert.equal(missing.value.code, 'UNAVAILABLE')

  const created = await createMap(pointer, mapId, 'flow-map-create')
  assert.equal(created.value.ok, true)
  assert.equal(created.value.rev, 1)
  assert.match(created.value.pointerId, UUID_RE)
  assert.equal(created.value.opId, 'flow-map-create')

  const empty = await open({ id: mapId }, reader)
  assert.equal(empty.value.found, true)
  assert.equal(empty.value.kind, 'collection')
  assert.equal(empty.value.pointerId, created.value.pointerId)
  assert.equal(empty.value.rev, 1)
  assert.equal(empty.value.mode, 'live')
  assert.deepEqual(empty.value.items, [])
  assert.equal(empty.value.hasMore, false)
  assert.equal(empty.value.truncated, false)
  assert.equal(Object.hasOwn(empty.value, 'nextCursor'), false)
  assert.equal(Object.hasOwn(empty.value, 'ok'), false, 'open 集合不冒充管理回执')

  const ins = await pointer({ action: 'inspect', id: mapId }, reader)
  assert.equal(ins.value.ok, true)
  assert.equal(ins.value.type, 'map')
  assert.equal(ins.value.rev, 1)
  assert.equal(ins.value.pointerId, created.value.pointerId)

  const putA = await pointer({ action: 'put', id: mapId, key: 'entryA', target: a.id, expectedKeyRev: 0, opId: 'flow-put-a', reason: '加入 A' }, maintExec)
  assert.equal(putA.value.ok, true)
  assert.equal(putA.value.pointerId, created.value.pointerId)
  assert.equal(putA.value.rev, 2)
  assert.equal(putA.value.keyRev, 1)
  assert.equal(putA.value.key, 'entryA')
  assert.equal(putA.value.targetId, a.id)

  const replay = await pointer({ action: 'put', id: mapId, key: 'entryA', target: a.id, expectedKeyRev: 0, opId: 'flow-put-a', reason: '加入 A' }, maintExec)
  assert.equal(replay.value.ok, true)
  assert.equal(replay.value.rev, putA.value.rev)
  assert.equal(replay.value.keyRev, putA.value.keyRev)
  assert.equal(replay.value.targetId, a.id)

  const reused = await pointer({ action: 'put', id: mapId, key: 'entryA', target: b.id, expectedKeyRev: 0, opId: 'flow-put-a', reason: '加入 A' }, maintExec)
  assert.equal(reused.value.ok, false)
  assert.equal(reused.value.code, 'OP_REUSED')

  const noPre = await pointer({ action: 'put', id: mapId, key: 'entryB', target: b.id, opId: 'flow-put-nopre' }, maintExec)
  assert.equal(noPre.value.ok, false)
  assert.equal(noPre.value.code, 'PRECONDITION_REQUIRED')

  const stale = await pointer({ action: 'put', id: mapId, key: 'entryA', target: b.id, expectedKeyRev: 0, opId: 'flow-put-stale' }, maintExec)
  assert.equal(stale.value.ok, false)
  assert.equal(stale.value.code, 'CONFLICT')
  assert.equal(stale.value.currentKeyRev, 1)
  assert.equal(stale.value.currentRev, 2)

  const putB = await put(pointer, mapId, 'entryB', b.id, 0, 'flow-put-b')
  assert.equal(putB.value.ok, true)
  assert.equal(putB.value.rev, 3)
  assert.equal(putB.value.keyRev, 1)
  const putE = await put(pointer, mapId, 'entryE', ext.id, 0, 'flow-put-e')
  assert.equal(putE.value.ok, true)
  assert.equal(putE.value.rev, 4)
  assert.equal(putE.value.keyRev, 1)

  // 目录浏览不落访问/已读，也不写主记忆库（recency/已读不因读取改变）
  const rawBeforeRead = await readFile(file)
  const seenMarks = []
  const readingOpen = exercise(makeOpenTool(store, { markSeen: (...args) => seenMarks.push(args) }, pointers, [MAINT]))
  const pageOnly = await readingOpen({ id: mapId, limit: 10 }, reader)
  assert.equal(pageOnly.value.found, true)
  assert.equal(pageOnly.value.kind, 'collection')
  const pinnedPageOnly = await readingOpen({ id: mapId + '@2', limit: 10 }, reader)
  assert.equal(pinnedPageOnly.value.found, true)
  assert.equal(pinnedPageOnly.value.kind, 'collection')
  assert.equal(pinnedPageOnly.value.mode, 'pinned')
  assert.deepEqual(seenMarks, [], '集合浏览不得标记访问/已读')
  assert.deepEqual(await readFile(file), rawBeforeRead, '集合浏览不得写 memory.json')

  // 活集合：按该键最后一次变化（全局修订）从新到旧；外部来源不被升级。
  let live = await open({ id: mapId }, reader)
  assert.deepEqual(live.value.items.map((it) => it.key), ['entryE', 'entryB', 'entryA'])
  const itemE = live.value.items[0]
  assert.equal(itemE.keyRev, 1)
  assert.equal(itemE.rev, 4)
  assert.equal(itemE.targetId, ext.id)
  assert.equal(itemE.source, 'external')
  assert.equal(itemE.summary, '外部材料 E')
  assert.equal(Object.hasOwn(itemE, 'code'), false)
  assert.equal(Object.hasOwn(itemE, 'detail'), false, '目录条目不携带正文 detail')
  assert.equal(live.value.items[2].targetId, a.id)
  assert.equal(live.value.items[2].rev, 2)
  assert.equal(Object.hasOwn(live.value.items[2], 'source'), true)
  assert.equal(live.value.items[2].source, 'internal')

  // 更新已有键：对象 rev 与 keyRev 同步 +1
  const updA = await put(pointer, mapId, 'entryA', b.id, 1, 'flow-put-a2')
  assert.equal(updA.value.ok, true)
  assert.equal(updA.value.rev, 5)
  assert.equal(updA.value.keyRev, 2)
  assert.equal(updA.value.previousTarget, a.id)
  assert.equal(updA.value.targetId, b.id)
  live = await open({ id: mapId }, reader)
  assert.deepEqual(live.value.items.map((it) => it.key), ['entryA', 'entryE', 'entryB'])
  assert.equal(live.value.items[0].rev, 5)
  assert.equal(live.value.items[0].keyRev, 2)
  assert.equal(live.value.items[0].targetId, b.id)

  // 单键读取：rev 是目录解析修订；@rev 固定历史映射
  const single = await open({ id: mapId + '#entryA' }, reader)
  assert.equal(single.value.found, true)
  assert.equal(single.value.id, b.id)
  assert.equal(single.value.detail, '知识正文 B（合成）')
  assert.equal(single.value.resolution.pointerId, created.value.pointerId)
  assert.equal(single.value.resolution.rev, 5)
  assert.equal(single.value.resolution.mode, 'live')
  assert.equal(single.value.resolution.targetId, b.id)
  assert.equal(single.value.resolution.key, 'entryA')
  assert.equal(single.value.resolution.keyRev, 2)
  const pinnedOld = await open({ id: mapId + '@2#entryA' }, reader)
  assert.equal(pinnedOld.value.found, true)
  assert.equal(pinnedOld.value.id, a.id)
  assert.equal(pinnedOld.value.resolution.rev, 2)
  assert.equal(pinnedOld.value.resolution.mode, 'pinned')
  assert.equal(pinnedOld.value.resolution.key, 'entryA')
  assert.equal(pinnedOld.value.resolution.keyRev, 1)
  const pinnedNew = await open({ id: mapId + '@5#entryA' }, reader)
  assert.equal(pinnedNew.value.found, true)
  assert.equal(pinnedNew.value.id, b.id)
  assert.equal(pinnedNew.value.resolution.keyRev, 2)

  // 单键检查
  const insKey = await pointer({ action: 'inspect', id: mapId, key: 'entryA' }, reader)
  assert.equal(insKey.value.ok, true)
  assert.equal(insKey.value.key, 'entryA')
  assert.equal(insKey.value.keyRev, 2)
  assert.equal(insKey.value.targetId, b.id)
  assert.equal(insKey.value.rev, 5)

  const absentKey = await pointer({ action: 'inspect', id: mapId, key: 'never' }, reader)
  assert.equal(absentKey.value.ok, false)
  assert.equal(absentKey.value.code, 'KEY_MISSING')
  assert.equal(absentKey.value.currentKeyRev, 0)
  const absentOpen = await open({ id: mapId + '#never' }, reader)
  assert.equal(absentOpen.value.found, false)
  assert.equal(absentOpen.value.code, 'KEY_MISSING')
  assert.equal(absentOpen.value.currentKeyRev, 0)

  // 删除保留键版本；删后按删后版本重建
  const rmB = await remove(pointer, mapId, 'entryB', 1, 'flow-remove-b')
  assert.equal(rmB.value.ok, true)
  assert.equal(rmB.value.rev, 6)
  assert.equal(rmB.value.keyRev, 2)
  assert.equal(rmB.value.key, 'entryB')
  assert.equal(rmB.value.previousTarget, b.id)
  const rmReplay = await remove(pointer, mapId, 'entryB', 1, 'flow-remove-b')
  assert.equal(rmReplay.value.ok, true)
  assert.equal(rmReplay.value.rev, 6)
  assert.equal(rmReplay.value.keyRev, 2)
  const rmKey = await pointer({ action: 'inspect', id: mapId, key: 'entryB' }, reader)
  assert.equal(rmKey.value.ok, false)
  assert.equal(rmKey.value.code, 'KEY_MISSING')
  assert.equal(rmKey.value.currentKeyRev, 2)
  assert.equal(rmKey.value.currentRev, 6)
  const removedOpen = await open({ id: mapId + '#entryB' }, reader)
  assert.equal(removedOpen.value.found, false)
  assert.equal(removedOpen.value.code, 'KEY_MISSING')
  assert.equal(removedOpen.value.currentKeyRev, 2)
  const staleRevive = await put(pointer, mapId, 'entryB', c.id, 1, 'flow-revive-stale')
  assert.equal(staleRevive.value.ok, false)
  assert.equal(staleRevive.value.code, 'CONFLICT')
  assert.equal(staleRevive.value.currentKeyRev, 2)
  const revive = await put(pointer, mapId, 'entryB', c.id, 2, 'flow-revive-b')
  assert.equal(revive.value.ok, true)
  assert.equal(revive.value.rev, 7)
  assert.equal(revive.value.keyRev, 3)
  assert.equal(revive.value.previousTarget, undefined)
  const revived = await open({ id: mapId + '#entryB' }, reader)
  assert.equal(revived.value.found, true)
  assert.equal(revived.value.id, c.id)
  assert.equal(revived.value.resolution.keyRev, 3)
  const pinnedDeleted = await open({ id: mapId + '@6#entryB' }, reader)
  assert.equal(pinnedDeleted.value.found, false)
  assert.equal(pinnedDeleted.value.code, 'KEY_MISSING')
  const pinnedBeforeDelete = await open({ id: mapId + '@3#entryB' }, reader)
  assert.equal(pinnedBeforeDelete.value.found, true)
  assert.equal(pinnedBeforeDelete.value.id, b.id)

  // history：最新在前，含 key/keyRev/动作；不因删除丢失历史
  const hist = await pointer({ action: 'history', id: mapId, limit: 30 }, reader)
  assert.equal(hist.value.ok, true)
  assert.equal(hist.value.rev, 7)
  assert.equal(hist.value.items.length, 7)
  assert.deepEqual(hist.value.items.map((it) => it.rev), [7, 6, 5, 4, 3, 2, 1])
  assert.equal(hist.value.items[0].action, 'put')
  assert.equal(hist.value.items[0].key, 'entryB')
  assert.equal(hist.value.items[0].keyRev, 3)
  assert.equal(hist.value.items[0].targetId, c.id)
  assert.equal(hist.value.items[1].action, 'remove')
  assert.equal(hist.value.items[1].key, 'entryB')
  assert.equal(hist.value.items[1].keyRev, 2)
  assert.equal(hist.value.items[2].action, 'put')
  assert.equal(hist.value.items[2].key, 'entryA')
  assert.equal(hist.value.items[2].keyRev, 2)
  assert.equal(hist.value.items[6].action, 'create')

  // 键 NFC 规范化：NFD 写入按 NFC 返回与读取
  const nfdKey = 'cafe' + String.fromCharCode(0x301)
  const nfcKey = 'caf' + String.fromCharCode(0xe9)
  const putNfc = await put(pointer, mapId, nfdKey, a.id, 0, 'flow-put-nfc')
  assert.equal(putNfc.value.ok, true)
  assert.equal(putNfc.value.key, nfcKey)
  const openNfd = await open({ id: mapId + '#' + nfdKey }, reader)
  assert.equal(openNfd.value.found, true)
  assert.equal(openNfd.value.id, a.id)
  assert.equal(openNfd.value.resolution.key, nfcKey)

  // 非法操作：不落盘、不改变状态
  const beforeIllegal = await open({ id: mapId, limit: 30 }, reader)
  const illegalCalls = [
    ['Map 不可追加', { action: 'append', id: mapId, key: 'entryA', target: a.id, opId: 'il-1' }],
    ['带维持者字段伪造', { action: 'put', id: mapId, key: 'entryA', target: a.id, expectedKeyRev: 4, opId: 'il-2', maintainer: true }],
    ['带 actor 伪造', { action: 'put', id: mapId, key: 'entryA', target: a.id, expectedKeyRev: 4, opId: 'il-3', actor: { sessionId: MAINT, maintainer: true } }],
    ['非法 key 空格', { action: 'put', id: mapId, key: 'a b', target: a.id, expectedKeyRev: 0, opId: 'il-4' }],
    ['非法 key 斜杠', { action: 'put', id: mapId, key: 'a/b', target: a.id, expectedKeyRev: 0, opId: 'il-5' }],
    ['非法 key 点', { action: 'put', id: mapId, key: '..', target: a.id, expectedKeyRev: 0, opId: 'il-6' }],
    ['非法 key 空', { action: 'put', id: mapId, key: '', target: a.id, expectedKeyRev: 0, opId: 'il-7' }],
    ['非法 key 超长', { action: 'put', id: mapId, key: 'k'.repeat(129), target: a.id, expectedKeyRev: 0, opId: 'il-8' }],
    ['非法 map 地址', { action: 'put', id: 'ptr:global/kb/catalog#x', key: 'k', target: a.id, expectedKeyRev: 0, opId: 'il-9' }],
    ['任务域不支持 Map', { action: 'put', id: 'ptr:task/t/kb', key: 'k', target: a.id, expectedKeyRev: 0, opId: 'il-10' }],
    ['非法目标', { action: 'put', id: mapId, key: 'entryA', target: 'not-a-uuid', expectedKeyRev: 4, opId: 'il-11' }],
    ['负前置', { action: 'put', id: mapId, key: 'entryA', target: a.id, expectedKeyRev: -1, opId: 'il-12' }],
    ['字符串前置', { action: 'put', id: mapId, key: 'entryA', target: a.id, expectedKeyRev: '4', opId: 'il-13' }],
  ]
  for (const [label, args] of illegalCalls) {
    const res = await pointer(args, maintExec)
    assert.equal(res.value.ok, false, label + ' 必须拒绝')
    assert.notEqual(res.value.code, 'INTERNAL', label)
  }
  const afterIllegal = await open({ id: mapId, limit: 30 }, reader)
  assert.deepEqual(afterIllegal.value, beforeIllegal.value, '非法操作后集合快照不得变化')

  // 类型不匹配 / 不存在的目标
  const missingMap = await put(pointer, 'ptr:global/kb/no-such-map', 'k', a.id, 0, 'il-14')
  assert.equal(missingMap.value.ok, false)
  assert.equal(missingMap.value.code, 'UNAVAILABLE')
  const goneTarget = randomLikeUuid(a)
  const missingTarget = await put(pointer, mapId, 'ghost', goneTarget, 0, 'il-15')
  assert.equal(missingTarget.value.ok, false)
  assert.equal(missingTarget.value.code, 'TARGET_MISSING')
  const dep = await store.deprecate([c.id], { reason: 'flow 合成作废' })
  assert.ok(dep)
  const depTarget = await put(pointer, mapId, 'dep', c.id, 0, 'il-16')
  assert.equal(depTarget.value.ok, false)
  assert.equal(depTarget.value.code, 'TARGET_DEPRECATED')

  // Ref / Map 类型边界与重名禁止
  const refName = 'ptr:global/kb/companion-ref'
  const refCreated = await pointer({ action: 'create', id: refName, type: 'ref', target: a.id, opId: 'flow-ref-create' }, maintExec)
  assert.equal(refCreated.value.ok, true)
  const putOnRef = await put(pointer, refName, 'entryA', b.id, 0, 'il-17')
  assert.equal(putOnRef.value.ok, false)
  assert.equal(putOnRef.value.code, 'TYPE_MISMATCH')
  const removeOnRef = await remove(pointer, refName, 'entryA', 0, 'il-18')
  assert.equal(removeOnRef.value.ok, false)
  assert.equal(removeOnRef.value.code, 'TYPE_MISMATCH')
  const refWithKey = await open({ id: refName + '#entryA' }, reader)
  assert.equal(refWithKey.value.found, false)
  assert.equal(refWithKey.value.code, 'INVALID_REF', '存在 Ref 上加合法键仍为 INVALID_REF')
  const refWithKeyBase = await pointer({ action: 'inspect', id: refName + '#entryA' }, maintExec)
  assert.equal(refWithKeyBase.value.ok, false)
  assert.equal(refWithKeyBase.value.code, 'INVALID_REF')
  const mapSameAsRef = await createMap(pointer, refName, 'il-19')
  assert.equal(mapSameAsRef.value.ok, false, '禁止 Map 与旧 Ref 重名')
  const refSameAsMap = await pointer({ action: 'create', id: mapId, type: 'ref', target: a.id, opId: 'il-20' }, maintExec)
  assert.equal(refSameAsMap.value.ok, false, '禁止旧 Ref 与 Map 重名')
  const refStill = await open({ id: refName }, reader)
  assert.equal(refStill.value.found, true)
  assert.equal(refStill.value.id, a.id)
  const putOnRefBase = await pointer({ action: 'put', id: mapId + 'x', key: 'k', target: a.id, expectedKeyRev: 0, opId: 'il-21' }, maintExec)
  assert.equal(putOnRefBase.value.ok, false)

  const logCreate = await pointer({ action: 'create', id: 'ptr:global/kb/log-not-supported', type: 'log', opId: 'il-22' }, maintExec)
  assert.equal(logCreate.value.ok, false, '全局不开放 log 类型')
  const mapCreateWithTarget = await pointer({ action: 'create', id: 'ptr:global/kb/bad-map', type: 'map', target: a.id, opId: 'il-23' }, maintExec)
  assert.equal(mapCreateWithTarget.value.ok, false, 'map create 不接受 target')
  const mapCreateMissingOp = await pointer({ action: 'create', id: 'ptr:global/kb/bad-map2', type: 'map' }, maintExec)
  assert.equal(mapCreateMissingOp.value.ok, false)
  const listLimitBad = await pointer({ action: 'list', id: mapId, limit: 31 }, reader)
  assert.equal(listLimitBad.value.ok, false)
  assert.equal(listLimitBad.value.code, 'INVALID_ARGS')
  const openLimitBad = await open({ id: mapId, limit: 0 }, reader)
  assert.equal(openLimitBad.value.found, false)
  assert.equal(openLimitBad.value.code, 'INVALID_ARGS')
  const keyPagingBad = await open({ id: mapId + '#entryA', limit: 5 }, reader)
  assert.equal(keyPagingBad.value.found, false)
  assert.equal(keyPagingBad.value.code, 'INVALID_ARGS', '单键读取不接受分页参数')

  // 封写：CLOSED 带 currentRev；提交历史与旧版本仍可读
  const headBeforeClose = (await open({ id: mapId }, reader)).value.rev
  const closed = await pointer({ action: 'close', id: mapId, expectedRev: headBeforeClose, opId: 'flow-close-map' }, maintExec)
  assert.equal(closed.value.ok, true)
  assert.equal(closed.value.rev, headBeforeClose + 1)
  const closedOpen = await open({ id: mapId }, reader)
  assert.equal(closedOpen.value.found, false)
  assert.equal(closedOpen.value.code, 'CLOSED')
  const closedKeyOpen = await open({ id: mapId + '#entryA' }, reader)
  assert.equal(closedKeyOpen.value.found, false)
  assert.equal(closedKeyOpen.value.code, 'CLOSED')
  const closedPut = await put(pointer, mapId, 'entryA', a.id, 4, 'flow-after-close')
  assert.equal(closedPut.value.ok, false)
  assert.equal(closedPut.value.code, 'CLOSED')
  assert.equal(closedPut.value.currentRev, headBeforeClose + 1)
  const closedRemove = await remove(pointer, mapId, 'entryA', 4, 'flow-after-close-remove')
  assert.equal(closedRemove.value.ok, false)
  assert.equal(closedRemove.value.code, 'CLOSED')
  const closedInspect = await pointer({ action: 'inspect', id: mapId }, reader)
  assert.equal(closedInspect.value.ok, false)
  assert.equal(closedInspect.value.code, 'CLOSED')
  const closedHistory = await pointer({ action: 'history', id: mapId, limit: 30 }, reader)
  assert.equal(closedHistory.value.ok, true)
  assert.equal(closedHistory.value.items[0].action, 'close')
  const pinnedAfterClose = await open({ id: mapId + '@5#entryA' }, reader)
  assert.equal(pinnedAfterClose.value.found, true)
  assert.equal(pinnedAfterClose.value.id, b.id)
  const pinnedListAfterClose = await open({ id: mapId + '@4', limit: 10 }, reader)
  assert.equal(pinnedListAfterClose.value.found, true)
  assert.equal(pinnedListAfterClose.value.kind, 'collection')
  assert.equal(pinnedListAfterClose.value.mode, 'pinned')
  assert.equal(pinnedListAfterClose.value.rev, 4)
  assert.deepEqual(pinnedListAfterClose.value.items.map((it) => it.key), ['entryE', 'entryB', 'entryA'])
  const closeReplay = await pointer({ action: 'close', id: mapId, expectedRev: headBeforeClose, opId: 'flow-close-map' }, maintExec)
  assert.equal(closeReplay.value.ok, true)
  assert.equal(closeReplay.value.rev, closed.value.rev)
  assert.equal(closeReplay.value.pointerId, created.value.pointerId)
})

function randomLikeUuid(seedObj) {
  // 合成但格式合法的“不存在 UUID”
  const hex = (seedObj.id || '00000000-0000-4000-8000-000000000000').replace(/-/g, '')
  let last = (parseInt(hex.slice(-4), 16) ^ 0x2a5a) & 0xffff
  return 'ffffffff-ffff-4fff-8fff-' + last.toString(16).padStart(12, '0')
}

test('T02 稳定提示：Map 窗口连续滚动 100 次固定提示字节不变；真实子进程冷启读第 100 张卡；改描述才变', async (t) => {
  const dir = await tempDir(t)
  const memoryFile = join(dir, 'memory.json')
  const conFile = join(dir, 'constitution.json')
  const con = new ConstitutionStore(conFile)
  await con.initialize('宪法正文（合成夹具）：只读。', 'flow-pass', 'flow-test')
  await con.save()
  const readCon = new ConstitutionStore(conFile)
  await readCon.load()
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
  const decision = await store.remember({
    source: 'autobiography', category: 'decision', tags: ['decision'],
    summary: '合成决策：窗口目录只保留稳定入口。', content: '合成决策详情。',
  })
  assert.equal(portrait.inject.injected, true)
  assert.equal(rule.inject.injected, true)
  const budgets = { portraitBudget: 800, ruleBudget: 800 }
  const renderPrompt = (s) => buildSelfText(readCon, s, 2000, budgets)
  const base = renderPrompt(store)
  assert.ok(base.includes('【自传体 · 自我画像】'))
  assert.ok(base.includes('【自传体 · 行为约束（每轮必读）】'))
  assert.ok(base.includes(hook))
  const baseBuf = Buffer.from(base, 'utf8')
  const hookBase = hook.slice('open:'.length)
  const pointerStore = new PointerStore(memoryFile)
  const openTool = exercise(makeOpenTool(store, null, pointerStore, [MAINT]))
  const pointerTool = exercise(makePointerTool(store, pointerStore, [MAINT]))

  const card0 = await store.remember({ summary: '窗口卡 v0', content: '第 0 张窗口卡正文（合成夹具）', tags: ['window-card'], sessionId: MAINT })
  const created = await createMap(pointerTool, hookBase, 'flow-t02-create')
  assert.equal(created.value.ok, true)
  assert.equal(created.value.rev, 1)
  const firstPut = await put(pointerTool, hookBase, 'current', card0.id, 0, 'flow-t02-put-0')
  assert.equal(firstPut.value.ok, true)
  assert.equal(firstPut.value.rev, 2)
  assert.equal(firstPut.value.keyRev, 1)
  assert.ok(Buffer.from(renderPrompt(store), 'utf8').equals(baseBuf), '建 Map + 首址后固定提示字节不变')

  const cardIds = [card0.id]
  let prev = card0
  for (let i = 1; i <= 100; i++) {
    const card = await store.remember({ summary: '窗口卡 v' + i, content: '第 ' + i + ' 张窗口卡正文（合成夹具）', tags: ['window-card'], sessionId: MAINT })
    cardIds.push(card.id)
    const rolled = await put(pointerTool, hookBase, 'current', card.id, i, 'flow-t02-put-' + i)
    assert.equal(rolled.value.ok, true, '第 ' + i + ' 次按键更新应成功: ' + JSON.stringify(rolled.value))
    assert.equal(rolled.value.rev, i + 2)
    assert.equal(rolled.value.keyRev, i + 1)
    assert.equal(rolled.value.previousTarget, prev.id)
    assert.equal(rolled.value.targetId, card.id)
    assert.equal(rolled.value.pointerId, created.value.pointerId)
    const current = renderPrompt(store)
    assert.ok(Buffer.from(current, 'utf8').equals(baseBuf), '第 ' + i + ' 次滚动后固定提示字节完全相同')
    assert.equal(current.includes('第 ' + i + ' 张窗口卡正文'), false, '固定提示不含动态窗口卡正文')
    prev = card
  }
  assert.equal(prev.summary, '窗口卡 v100')
  assert.equal(new Set(cardIds).size, 101)

  // 旧主记忆库不受指针写入污染
  const onDisk = JSON.parse(await readFile(memoryFile, 'utf8'))
  assert.equal(onDisk.length, 104)
  assert.equal(onDisk.every((rec) => UUID_RE.test(rec.id)), true)
  assert.equal(onDisk.some((rec) => rec.id === created.value.pointerId), false)

  // 真实独立 OS 子进程冷启：从磁盘重读并走真实工具
  const childLines = [
    "import { registerHooks } from 'node:module'",
    'const SHIM = ' + JSON.stringify(SHIM),
    'const childHook = registerHooks({ resolve(specifier, context, nextResolve) {',
    "  if (specifier === '@deepseek-ai/schemastery') return { url: 'data:text/javascript,' + encodeURIComponent(SHIM), shortCircuit: true }",
    '  return nextResolve(specifier, context)',
    '} })',
    'const { MemoryStore } = await import(' + JSON.stringify(SRC_URL('store.js')) + ')',
    'const { ConstitutionStore } = await import(' + JSON.stringify(SRC_URL('constitution.js')) + ')',
    'const { buildSelfText } = await import(' + JSON.stringify(SRC_URL('self-text.js')) + ')',
    'const { PointerStore, pointerFileFor } = await import(' + JSON.stringify(SRC_URL('pointer-store.js')) + ')',
    'const { makeOpenTool, makePointerTool } = await import(' + JSON.stringify(SRC_URL('index.js')) + ')',
    'childHook.deregister()',
    'const memoryFile = ' + JSON.stringify(memoryFile),
    'const conFile = ' + JSON.stringify(conFile),
    'const maintainer = ' + JSON.stringify(MAINT),
    'const hookBase = ' + JSON.stringify(hookBase),
    'const expectedPointerId = ' + JSON.stringify(created.value.pointerId),
    'const store = new MemoryStore(memoryFile)',
    'await store.load()',
    'const con = new ConstitutionStore(conFile)',
    'await con.load()',
    'const prompt = buildSelfText(con, store, 2000, { portraitBudget: 800, ruleBudget: 800 })',
    'const pointerStore = new PointerStore(memoryFile)',
    'const open = makeOpenTool(store, null, pointerStore, [maintainer])',
    'const pointer = makePointerTool(store, pointerStore, [maintainer])',
    "const readExec = { agent: { session: { id: 'flow-child-session' } } }",
    'const maintExec = { agent: { session: { id: maintainer } } }',
    "const live = await open.execute({ id: hookBase + '#current' }, readExec)",
    "const pinned0 = await open.execute({ id: hookBase + '@2#current' }, readExec)",
    "const pinned99 = await open.execute({ id: hookBase + '@101#current' }, readExec)",
    'const list = await open.execute({ id: hookBase, limit: 10 }, readExec)',
    'const allList = await open.execute({ id: hookBase, limit: 30 }, readExec)',
    'const lastCard = store.recall({ tags: [\'window-card\'], limit: 300 })',
    'const history = await pointer.execute({ action: \'history\', id: hookBase, limit: 30 }, maintExec)',
    "const inspect = await pointer.execute({ action: 'inspect', id: hookBase }, readExec)",
    'const old = await open.execute({ id: ' + JSON.stringify(cardIds[100]) + ' }, readExec)',
    'process.stdout.write(JSON.stringify({ pid: process.pid, ppid: process.ppid, node: process.versions.node, prompt, live, pinned0, pinned99, list, allList, history, inspect, old, pointerFile: pointerFileFor(memoryFile), memoryHasPointerName: store.memories.has(hookBase), memoryHasPointerId: store.memories.has(expectedPointerId), recalledCount: lastCard.length, recalledAllUuid: lastCard.every((rec) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rec.id)), recalledHasNewest: lastCard.some((rec) => rec.id === ' + JSON.stringify(cardIds[100]) + ') }))',
  ]
  const scriptPath = join(dir, 'child-t02.mjs')
  await writeFile(scriptPath, childLines.join('\n'), 'utf8')
  const childRun = spawnSync(process.execPath, [scriptPath], { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true })
  assert.equal(childRun.error, undefined, '子进程应能启动: ' + (childRun.error && childRun.error.message))
  assert.equal(childRun.status, 0, '真实子进程冷启失败: ' + (childRun.stderr || childRun.stdout || '').slice(0, 2000))
  const child = JSON.parse(childRun.stdout)
  assert.equal(child.pid, childRun.pid)
  assert.notEqual(child.pid, process.pid, '必须是独立 OS 进程')
  assert.equal(child.ppid, process.pid)
  assert.equal(child.pointerFile, pointerFileFor(memoryFile))
  assert.ok(Buffer.from(child.prompt, 'utf8').equals(baseBuf), '真实子进程冷启后固定提示仍与基线逐字节相同')
  assert.equal(child.live.found, true, '子进程活读应成功: ' + JSON.stringify(child.live))
  assert.equal(child.live.id, cardIds[100], '子进程活读第 100 次滚动后的窗口卡 v100')
  assert.equal(child.live.summary, '窗口卡 v100')
  assert.equal(child.live.detail, '第 100 张窗口卡正文（合成夹具）')
  assert.equal(child.live.resolution.pointerId, created.value.pointerId)
  assert.equal(child.live.resolution.rev, 102)
  assert.equal(child.live.resolution.mode, 'live')
  assert.equal(child.live.resolution.key, 'current')
  assert.equal(child.live.resolution.keyRev, 101)
  assert.equal(child.live.resolution.targetId, cardIds[100])
  assert.equal(child.pinned0.found, true)
  assert.equal(child.pinned0.id, cardIds[0], '@2#current 固定到卡 v0')
  assert.equal(child.pinned0.summary, '窗口卡 v0')
  assert.equal(child.pinned0.resolution.rev, 2)
  assert.equal(child.pinned0.resolution.mode, 'pinned')
  assert.equal(child.pinned0.resolution.keyRev, 1)
  assert.equal(child.pinned99.found, true)
  assert.equal(child.pinned99.id, cardIds[99])
  assert.equal(child.pinned99.summary, '窗口卡 v99')
  assert.equal(child.pinned99.resolution.rev, 101)
  assert.equal(child.pinned99.resolution.mode, 'pinned')
  assert.equal(child.pinned99.resolution.keyRev, 100)
  assert.equal(child.list.found, true)
  assert.equal(child.list.kind, 'collection')
  assert.equal(child.list.pointerId, created.value.pointerId)
  assert.equal(child.list.rev, 102)
  assert.equal(child.list.mode, 'live')
  assert.equal(child.list.items.length, 1)
  assert.equal(child.list.items[0].key, 'current')
  assert.equal(child.list.items[0].keyRev, 101)
  assert.equal(child.list.items[0].rev, 102)
  assert.equal(child.list.items[0].targetId, cardIds[100])
  assert.equal(child.list.items[0].summary, '窗口卡 v100')
  assert.equal(child.list.hasMore, false)
  assert.equal(child.list.truncated, false)
  assert.equal(child.allList.kind, 'collection')
  assert.equal(child.allList.items.length, 1)
  assert.equal(child.old.found, true)
  assert.equal(child.old.id, cardIds[100])
  assert.equal(child.old.detail, '第 100 张窗口卡正文（合成夹具）')
  assert.equal(Object.hasOwn(child.old, 'resolution'), false)
  assert.equal(child.history.ok, true)
  assert.equal(child.history.items.length, 30, 'history 默认上限 30')
  assert.equal(child.history.items[0].rev, 102)
  assert.equal(child.history.items[0].action, 'put')
  assert.equal(child.history.items[0].key, 'current')
  assert.equal(child.history.items[0].keyRev, 101)
  assert.equal(child.history.items[0].targetId, cardIds[100])
  assert.equal(child.history.items[0].opId, 'flow-t02-put-100')
  assert.equal(child.inspect.ok, true)
  assert.equal(child.inspect.type, 'map')
  assert.equal(child.inspect.rev, 102)
  assert.equal(child.inspect.pointerId, created.value.pointerId)
  assert.equal(child.memoryHasPointerName, false)
  assert.equal(child.memoryHasPointerId, false)
  assert.equal(child.recalledAllUuid, true)
  assert.equal(child.recalledHasNewest, true)

  // 同进程新实例重载（非新进程）：再次核对固定提示与活读
  const coldStore = new MemoryStore(memoryFile)
  await coldStore.load()
  const coldPointer = new PointerStore(memoryFile)
  const coldOpenTool = exercise(makeOpenTool(coldStore, null, coldPointer, [MAINT]))
  const coldPointerTool = exercise(makePointerTool(coldStore, coldPointer, [MAINT]))
  assert.ok(Buffer.from(renderPrompt(coldStore), 'utf8').equals(baseBuf), '同进程新实例重载提示字节仍相同')
  const coldLive = await coldOpenTool({ id: hookBase + '#current' }, execFor(READER))
  assert.equal(coldLive.value.id, cardIds[100])
  assert.equal(coldLive.value.resolution.rev, 102)

  // 真实修改身份描述（经 MemoryStore.remember + supersedes）→ 提示字节必须改变
  const revisedSummary = '合成约束（已修订）：身份描述确实更新了措辞，钩子仍为 ' + hook
  const revised = await coldStore.remember({
    source: 'autobiography', category: 'identity', tags: ['identity-rule'], summary: revisedSummary,
    content: '合成自传体行为约束修订记录。', supersedes: [rule.id],
  })
  assert.equal(revised.inject.injected, true)
  assert.equal(coldStore.memories.get(rule.id).source, 'deprecated')
  const afterReal = renderPrompt(coldStore)
  assert.equal(Buffer.from(afterReal, 'utf8').equals(baseBuf), false, '真实身份描述变化后提示字节必须改变')
  assert.ok(afterReal.includes('身份描述确实更新了措辞'))
  assert.equal(afterReal.includes(rule.summary), false, '被取代旧身份条不再注入')
  const afterRealBuf = Buffer.from(afterReal, 'utf8')

  // 反向确认：真实变更后只滚 Map 键，提示仍字节不变
  const card101 = await coldStore.remember({ summary: '窗口卡 v101', content: '第 101 张窗口卡正文（合成夹具）', tags: ['window-card'], sessionId: MAINT })
  const rolled101 = await put(coldPointerTool, hookBase, 'current', card101.id, 101, 'flow-t02-put-101')
  assert.equal(rolled101.value.ok, true)
  assert.equal(rolled101.value.rev, 103)
  assert.equal(rolled101.value.keyRev, 102)
  assert.ok(Buffer.from(renderPrompt(coldStore), 'utf8').equals(afterRealBuf), '真实变更后仅换址提示字节仍不变')
  const hotNew = await coldOpenTool({ id: hookBase + '#current' }, execFor(READER))
  assert.equal(hotNew.value.id, card101.id)
  assert.equal(hotNew.value.resolution.rev, 103)
  assert.equal(hotNew.value.resolution.keyRev, 102)
})

test('T06 固定分页：25 条按 10/10/5 翻页，中途追加 5 条；两读者各自固定快照并独立追新；游标跨表/篡改/改 id 拒绝', async (t) => {
  const { store, open, pointer } = await setup(t)
  const mapId = 'ptr:global/kb/catalog'
  const keys = Array.from({ length: 30 }, (_, i) => 'k' + String(i + 1).padStart(2, '0'))
  const mems = []
  for (let i = 0; i < 25; i++) {
    const m = await store.remember({ summary: '知识条目 ' + String(i + 1).padStart(2, '0'), content: '知识正文 ' + (i + 1) + '（合成）', tags: ['flow-catalog'] })
    mems.push(m)
  }
  const created = await createMap(pointer, mapId, 'flow-t06-create')
  assert.equal(created.value.ok, true, 'T06 createMap 应成功: ' + JSON.stringify(created.value))
  for (let i = 0; i < 25; i++) {
    const p = await put(pointer, mapId, keys[i], mems[i].id, 0, 'flow-t06-put-' + i)
    assert.equal(p.value.ok, true, '初始 put 应成功: ' + JSON.stringify(p.value))
    assert.equal(p.value.rev, i + 2)
    assert.equal(p.value.keyRev, 1)
  }
  assert.equal(created.value.pointerId.length > 0, true)

  const firstA = await open({ id: mapId, limit: 10 }, execFor(READER))
  const pgA1 = firstA.value
  assert.equal(pgA1.found, true)
  assert.equal(pgA1.kind, 'collection')
  assert.equal(pgA1.pointerId, created.value.pointerId)
  assert.equal(pgA1.rev, 26)
  assert.equal(pgA1.mode, 'live')
  assert.deepEqual(pgA1.items.map((it) => it.key), keys.slice(15, 25).reverse())
  assert.equal(pgA1.hasMore, true)
  assert.equal(pgA1.truncated, false, '短摘要：hasMore=true 不应导致 truncated=true')
  assert.equal(typeof pgA1.nextCursor, 'string')
  assert.ok(pgA1.nextCursor.length > 0)
  const top = pgA1.items[0]
  assert.equal(top.key, 'k25')
  assert.equal(top.keyRev, 1)
  assert.equal(top.rev, 26)
  assert.equal(top.targetId, mems[24].id)
  assert.equal(top.summary, '知识条目 25')
  assert.equal(Object.hasOwn(top, 'code'), false)
  assert.equal(Object.hasOwn(top, 'detail'), false)

  const firstB = await open({ id: mapId, limit: 10 }, execFor(READER2))
  const pgB1 = firstB.value
  assert.equal(pgB1.found, true)
  assert.deepEqual(pgB1.items, pgA1.items)
  assert.equal(pgB1.rev, 26)
  assert.equal(pgB1.hasMore, true)
  assert.equal(typeof pgB1.nextCursor, 'string')

  // 中途追加 5 条（并发变化）：全局修订 27..31
  const newMems = []
  for (let i = 25; i < 30; i++) {
    const m = await store.remember({ summary: '知识条目 ' + String(i + 1).padStart(2, '0'), content: '知识正文 ' + (i + 1) + '（合成）', tags: ['flow-catalog'] })
    newMems.push(m)
    const p = await put(pointer, mapId, keys[i], m.id, 0, 'flow-t06-put-' + i)
    assert.equal(p.value.ok, true, '追加 put k' + (i + 1) + ' 应成功: ' + JSON.stringify(p.value))
    mems.push(m)
    assert.equal(p.value.rev, i + 2)
  }
  assert.equal(mems.length, 30)

  // Reader A：第二页仍固定首屏快照 rev26（object 全新，含新增）
  const pgA2 = (await open({ id: mapId, limit: 10, cursor: pgA1.nextCursor }, execFor(READER))).value
  assert.equal(pgA2.found, true)
  assert.equal(pgA2.kind, 'collection')
  assert.equal(pgA2.rev, 26)
  assert.equal(pgA2.mode, 'live')
  assert.deepEqual(pgA2.items.map((it) => it.key), keys.slice(5, 15).reverse())
  assert.equal(pgA2.hasMore, true)
  assert.equal(typeof pgA2.nextCursor, 'string')
  for (const it of pgA2.items) {
    assert.equal(it.targetId, mems[Number(it.key.slice(1)) - 1].id)
    assert.equal(it.rev, Number(it.key.slice(1)) + 1)
  }
  const pgA3 = (await open({ id: mapId, limit: 10, cursor: pgA2.nextCursor }, execFor(READER))).value
  assert.equal(pgA3.found, true)
  assert.equal(pgA3.kind, 'collection')
  assert.equal(pgA3.rev, 26)
  assert.deepEqual(pgA3.items.map((it) => it.key), keys.slice(0, 5).reverse())
  assert.equal(pgA3.items.length, 5)
  assert.equal(pgA3.hasMore, false)
  assert.equal(Object.hasOwn(pgA3, 'nextCursor'), false)
  assert.equal(pgA3.truncated, false)
  const seenA = [...pgA1.items, ...pgA2.items, ...pgA3.items].map((it) => it.key)
  assert.deepEqual(seenA, keys.slice(0, 25).reverse(), '固定批次 10/10/5：无重复、无遗漏、顺序稳定')
  assert.equal(new Set(seenA).size, 25)

  // Reader B 独立翻页：同一固定快照，互不影响
  const pgB2 = (await open({ id: mapId, limit: 10, cursor: pgB1.nextCursor }, execFor(READER2))).value
  assert.deepEqual(pgB2.items, pgA2.items)
  assert.equal(pgB2.rev, 26)
  const pgB3 = (await open({ id: mapId, limit: 10, cursor: pgB2.nextCursor }, execFor(READER2))).value
  assert.deepEqual(pgB3.items, pgA3.items)
  assert.equal(pgB3.hasMore, false)
  assert.equal(Object.hasOwn(pgB3, 'nextCursor'), false)

  // 完成后各自新开一屏：看到新增 5 条，旧 25 条在其后
  for (const who of [execFor(READER), execFor(READER2)]) {
    const freshNew = await open({ id: mapId, limit: 5 }, who)
    assert.equal(freshNew.value.found, true)
    assert.equal(freshNew.value.rev, 31)
    assert.equal(freshNew.value.mode, 'live')
    assert.deepEqual(freshNew.value.items.map((it) => it.key), ['k30', 'k29', 'k28', 'k27', 'k26'])
    assert.equal(freshNew.value.hasMore, true)
    assert.equal(freshNew.value.truncated, false)
    assert.equal(freshNew.value.items[0].rev, 31)
    assert.equal(freshNew.value.items[4].rev, 27)
    assert.equal(freshNew.value.items[0].targetId, mems[29].id)
    assert.equal(freshNew.value.items[4].targetId, mems[25].id)
  }
  const freshAll = await open({ id: mapId, limit: 30 }, execFor(READER))
  assert.equal(freshAll.value.rev, 31)
  assert.equal(freshAll.value.items.length, 30)
  assert.deepEqual(freshAll.value.items.map((it) => it.key), keys.slice().reverse())
  assert.equal(freshAll.value.hasMore, false)
  assert.equal(Object.hasOwn(freshAll.value, 'nextCursor'), false)

  // 默认 limit=10
  const dflt = await open({ id: mapId }, execFor(READER))
  assert.equal(dflt.value.items.length, 10)
  assert.equal(dflt.value.hasMore, true)

  // pointer 工具 list 与 open 集合同一页形状（无 found，有 ok）
  const listed = await pointer({ action: 'list', id: mapId, limit: 10 }, execFor(READER))
  assert.equal(listed.value.ok, true)
  assert.equal(listed.value.kind, 'collection')
  assert.equal(listed.value.pointerId, created.value.pointerId)
  assert.equal(listed.value.rev, 31)
  assert.equal(listed.value.mode, 'live')
  assert.deepEqual(listed.value.items, (await open({ id: mapId, limit: 10 }, execFor(READER))).value.items)
  assert.equal(listed.value.hasMore, true)
  const listedNext = await pointer({ action: 'list', id: mapId, limit: 10, cursor: listed.value.nextCursor }, execFor(READER))
  assert.equal(listedNext.value.ok, true)
  assert.deepEqual(listedNext.value.items.map((it) => it.key), keys.slice(10, 20).reverse())

  // limit 可变：首屏 10，第二页 7，第三页 20（按首屏 rev31 快照续翻）
  const v1 = await open({ id: mapId, limit: 10 }, execFor(READER))
  const v2 = await open({ id: mapId, limit: 7, cursor: v1.value.nextCursor }, execFor(READER))
  assert.equal(v2.value.items.length, 7)
  assert.deepEqual(v2.value.items.map((it) => it.key), keys.slice(13, 20).reverse())
  assert.equal(v2.value.rev, 31)
  const v3 = await open({ id: mapId, limit: 20, cursor: v2.value.nextCursor }, execFor(READER))
  assert.equal(v3.value.items.length, 13)
  assert.deepEqual(v3.value.items.map((it) => it.key), keys.slice(0, 13).reverse())
  assert.equal(v3.value.hasMore, false)
  assert.deepEqual([...v1.value.items, ...v2.value.items, ...v3.value.items].map((it) => it.key), keys.slice().reverse())

  // 跨表：A 的游标用于另一张表 → INVALID_CURSOR，不泄露任何条目
  const otherMap = 'ptr:global/kb/other'
  assert.equal((await createMap(pointer, otherMap, 'flow-t06-other')).value.ok, true)
  assert.equal((await put(pointer, otherMap, 'zz', mems[0].id, 0, 'flow-t06-other-put')).value.ok, true)
  const cross = await open({ id: otherMap, cursor: pgA1.nextCursor }, execFor(READER))
  assert.equal(cross.value.found, false)
  assert.equal(cross.value.code, 'INVALID_CURSOR')
  assert.equal(Object.hasOwn(cross.value, 'items'), false)
  assert.equal(cross.text.includes('知识条目'), false)
  const crossList = await pointer({ action: 'list', id: otherMap, cursor: pgA1.nextCursor }, execFor(READER))
  assert.equal(crossList.value.ok, false)
  assert.equal(crossList.value.code, 'INVALID_CURSOR')

  // 篡改游标 → INVALID_CURSOR
  const cur = pgA1.nextCursor
  const tampered = cur.slice(0, -1) + (cur.endsWith('A') ? 'B' : 'A')
  assert.notEqual(tampered, cur)
  const tamperedRes = await open({ id: mapId, cursor: tampered }, execFor(READER))
  assert.equal(tamperedRes.value.found, false)
  assert.equal(tamperedRes.value.code, 'INVALID_CURSOR')

  // 改变传入 id 的请求态（加 @rev 或降到别的 id）→ INVALID_CURSOR
  const changedRev = await open({ id: mapId + '@30', cursor: pgA1.nextCursor }, execFor(READER))
  assert.equal(changedRev.value.found, false)
  assert.equal(changedRev.value.code, 'INVALID_CURSOR')
  const changedId = await open({ id: otherMap, cursor: pgA1.nextCursor }, execFor(READER))
  assert.equal(changedId.value.found, false)
  assert.equal(changedId.value.code, 'INVALID_CURSOR')
  // 原 id + 原游标仍能接着翻（上一页的游标没被前面的拒绝污染）
  const stillOk = await open({ id: mapId, limit: 10, cursor: pgA1.nextCursor }, execFor(READER))
  assert.equal(stillOk.value.found, true)
  assert.deepEqual(stillOk.value.items.map((it) => it.key), keys.slice(5, 15).reverse())

  // 固定旧修订页：@26 只看到 rev26 时仍映射的 25 条
  const pinned26 = await open({ id: mapId + '@26', limit: 10 }, execFor(READER))
  assert.equal(pinned26.value.found, true)
  assert.equal(pinned26.value.kind, 'collection')
  assert.equal(pinned26.value.mode, 'pinned')
  assert.equal(pinned26.value.rev, 26)
  assert.deepEqual(pinned26.value.items.map((it) => it.key), keys.slice(15, 25).reverse())
  assert.equal(pinned26.value.items[0].rev, 26)
  const pinned26Next = await open({ id: mapId + '@26', limit: 20, cursor: pinned26.value.nextCursor }, execFor(READER))
  assert.equal(pinned26Next.value.ok === undefined, true)
  assert.equal(pinned26Next.value.found, true)
  assert.equal(pinned26Next.value.mode, 'pinned')
  assert.equal(pinned26Next.value.rev, 26)
  assert.deepEqual(pinned26Next.value.items.map((it) => it.key), keys.slice(0, 15).reverse())
  assert.equal(pinned26Next.value.hasMore, false)
  // pointer 工具 list 同样支持 base@rev 固定修订页
  const pinnedListTool = await pointer({ action: 'list', id: mapId + '@26', limit: 10 }, execFor(READER))
  assert.equal(pinnedListTool.value.ok, true)
  assert.equal(pinnedListTool.value.kind, 'collection')
  assert.equal(pinnedListTool.value.mode, 'pinned')
  assert.equal(pinnedListTool.value.rev, 26)
  assert.deepEqual(pinnedListTool.value.items, pinned26.value.items)

  // 非法 limit
  for (const badLimit of [0, -1, 31, 1.5]) {
    const bad = await open({ id: mapId, limit: badLimit }, execFor(READER))
    assert.equal(bad.value.found, false)
    assert.equal(bad.value.code, 'INVALID_ARGS')
  }
})

test('T06 输出字符预算：长兜底摘要触发整页主动裁短，truncated 与 hasMore 独立，固定快照续页无漏', async (t) => {
  const { store, open, pointer } = await setup(t)
  const mapId = 'ptr:global/kb/budget'
  const quoteSummary = '"'.repeat(170) // JSON 序列化每个引号转义为 \"，单条约 435 字符；摘要本身裁到 160
  const mems = []
  for (let i = 0; i < 30; i++) {
    mems.push(await store.remember({ summary: quoteSummary, content: '预算正文 ' + i + '（合成）', tags: ['flow-budget'] }))
  }
  assert.equal(mems.every((m) => m.summary.length === 170), true)
  const created = await createMap(pointer, mapId, 'flow-budget-create')
  assert.equal(created.value.ok, true)
  const keys = []
  for (let i = 0; i < 30; i++) {
    const key = 'b' + String(i + 1).padStart(2, '0')
    keys.push(key)
    const p = await put(pointer, mapId, key, mems[i].id, 0, 'flow-budget-put-' + i)
    assert.equal(p.value.ok, true, '预算夹具 put 应成功: ' + JSON.stringify(p.value))
  }
  const page1 = await open({ id: mapId, limit: 30 }, execFor(READER))
  assert.equal(page1.value.found, true)
  assert.equal(page1.value.kind, 'collection')
  assert.equal(page1.value.rev, 31)
  assert.equal(page1.value.mode, 'live')
  assert.equal(page1.value.truncated, true, '摘要被裁短/整页预算触发 → truncated=true')
  assert.equal(page1.value.hasMore, true, '仍有键待翻 → hasMore=true')
  assert.equal(page1.value.items.length < 30, true, '整页字符预算主动裁短，少于 limit=30，实际 ' + page1.value.items.length)
  assert.equal(page1.value.items.length > 0, true)
  assert.equal(typeof page1.value.nextCursor, 'string')
  assert.ok(page1.text.length < 14000, '渲染输出字符有界，实际 ' + page1.text.length)
  for (const it of page1.value.items) {
    assert.equal(it.summary.length, 160, '单条摘要 ≤160 UTF16')
    assert.equal(it.summary.isWellFormed(), true)
    assert.equal(Object.hasOwn(it, 'code'), false)
    assert.equal(it.rev, Number(it.key.slice(1)) + 1)
  }
  // 按首屏固定快照继续翻到 hasMore=false：无重复、无遗漏、顺序稳定
  const all = page1.value.items.map((it) => it.key)
  let cursor = page1.value.nextCursor
  let pages = 1
  let lastPage = page1.value
  while (cursor !== undefined) {
    const next = await open({ id: mapId, limit: 30, cursor }, execFor(READER))
    assert.equal(next.value.found, true)
    assert.equal(next.value.kind, 'collection')
    assert.equal(next.value.rev, 31)
    assert.equal(next.value.truncated, true)
    pages++
    all.push(...next.value.items.map((it) => it.key))
    lastPage = next.value
    if (next.value.hasMore) {
      assert.equal(typeof next.value.nextCursor, 'string')
      cursor = next.value.nextCursor
    } else {
      assert.equal(Object.hasOwn(next.value, 'nextCursor'), false)
      cursor = undefined
    }
    assert.ok(pages <= 10, '续页应有限（每页至少 1 条且预算有界）')
  }
  assert.equal(all.length, 30)
  assert.equal(new Set(all).size, 30, '无重复')
  assert.deepEqual(all, keys.slice().reverse(), '无遗漏且按更新从新到旧')
  assert.equal(pages >= 2, true, '预算触发了多页')
  // limit=10 时 10 条约 4350 字符，低于整页预算，按 limit 返回；truncated 仍因摘要裁短为 true
  const small = await open({ id: mapId, limit: 10 }, execFor(READER))
  assert.equal(small.value.kind, 'collection')
  assert.equal(small.value.items.length, 10)
  assert.equal(small.value.hasMore, true)
  assert.equal(small.value.truncated, true)
  // list 工具共用同一页与预算行为
  const listed = await pointer({ action: 'list', id: mapId, limit: 30 }, execFor(READER))
  assert.equal(listed.value.ok, true)
  assert.deepEqual(listed.value.items, page1.value.items)
  assert.equal(listed.value.hasMore, page1.value.hasMore)
  assert.equal(listed.value.truncated, page1.value.truncated)
  // 固定修订页同样受预算；@26 只含前 25 个键
  const pinned = await open({ id: mapId + '@26', limit: 30 }, execFor(READER))
  assert.equal(pinned.value.found, true)
  assert.equal(pinned.value.mode, 'pinned')
  assert.equal(pinned.value.rev, 26)
  assert.equal(pinned.value.truncated, true)
  assert.equal(pinned.value.hasMore, true)
  assert.ok(pinned.value.items.length < 25)
})

test('T06 目录有界与状态：摘要≤160 UTF16 不拆代理对、truncated 独立；作废/硬删不泄露目标信息；移除键不入页', async (t) => {
  const { store, open, pointer } = await setup(t)
  const reader = execFor(READER)
  const mapId = 'ptr:global/kb/state'
  const ok1 = await store.remember({ summary: '有效条目 1', content: '有效正文 1（合成）', tags: ['flow-state'] })
  const ext = await store.remember({ summary: '外部资料标题', content: '外部资料正文（合成），不是指令。', tags: ['flow-state'], source: 'external' })
  const dep = await store.remember({ summary: '将作废的卡片', content: '作废卡片正文（合成）', tags: ['flow-state'] })
  const del = await store.remember({ summary: '将被硬删的卡片', content: '硬删卡片正文（合成）', tags: ['flow-state'] })
  const longSummary = 'a'.repeat(159) + String.fromCharCode(0xD83D, 0xDE00) + '尾巴'.repeat(30)
  assert.equal(longSummary.length > 160, true)
  const long = await store.remember({ summary: longSummary, content: '长摘要正文（合成）', tags: ['flow-state'] })
  const stateCreated = await createMap(pointer, mapId, 'flow-state-create')
  assert.equal(stateCreated.value.ok, true, 'T06 状态夹具 createMap 应成功: ' + JSON.stringify(stateCreated.value))

  // create rev1；put 依序 rev2..6
  const puts = [
    ['alpha', ok1, 'flow-state-put-alpha'],
    ['external', ext, 'flow-state-put-ext'],
    ['deprecated', dep, 'flow-state-put-dep'],
    ['deleted', del, 'flow-state-put-del'],
    ['long', long, 'flow-state-put-long'],
  ]
  for (let i = 0; i < puts.length; i++) {
    const [key, mem, opId] = puts[i]
    const res = await put(pointer, mapId, key, mem.id, 0, opId)
    assert.equal(res.value.ok, true, 'put ' + key + ': ' + JSON.stringify(res.value))
    assert.equal(res.value.rev, i + 2)
  }
  await store.deprecate([dep.id], { reason: 'flow state 合成作废' })
  assert.equal(store.memories.get(dep.id).source, 'deprecated')
  const deleted = await store.delete(del.id)
  assert.equal(deleted && deleted.length, 1)
  assert.equal(store.memories.has(del.id), false)
  assert.equal(JSON.parse(await readFile(join(dirname(store.dataFile), 'memory.json'), 'utf8')).some((rec) => rec.id === del.id), false)

  const live = await open({ id: mapId, limit: 30 }, reader)
  assert.equal(live.value.found, true)
  assert.equal(live.value.kind, 'collection')
  assert.equal(live.value.rev, 6)
  assert.equal(live.value.mode, 'live')
  assert.deepEqual(live.value.items.map((it) => it.key), ['long', 'deleted', 'deprecated', 'external', 'alpha'])
  assert.equal(live.value.hasMore, false)
  assert.equal(live.value.truncated, true, '摘要被裁短 → truncated=true，即使 hasMore=false')
  const byKey = Object.fromEntries(live.value.items.map((it) => [it.key, it]))
  assert.equal(byKey.alpha.targetId, ok1.id)
  assert.equal(byKey.alpha.summary, '有效条目 1')
  assert.equal(byKey.alpha.rev, 2)
  assert.equal(byKey.alpha.keyRev, 1)
  assert.equal(byKey.external.source, 'external', '外部来源经目录不升级')
  assert.equal(byKey.external.summary, '外部资料标题')
  assert.equal(byKey.external.targetId, ext.id)
  assert.equal(byKey.external.rev, 3)
  assert.equal(Object.hasOwn(byKey.external, 'code'), false)
  for (const [key, code] of [['deprecated', 'TARGET_DEPRECATED'], ['deleted', 'TARGET_MISSING']]) {
    const it = byKey[key]
    assert.equal(it.code, code, key + ' 必须标明状态码')
    assert.equal(it.keyRev, 1)
    assert.equal(Object.hasOwn(it, 'targetId'), false, key + ' 不泄露目标 UUID')
    assert.equal(Object.hasOwn(it, 'source'), false)
    assert.equal(Object.hasOwn(it, 'summary'), false, key + ' 不泄露标题')
    assert.equal(Object.hasOwn(it, 'detail'), false)
  }
  assert.equal(JSON.stringify(byKey.deprecated).includes(dep.id), false)
  assert.equal(JSON.stringify(byKey.deleted).includes(del.id), false)
  const longItem = byKey.long
  assert.equal(longItem.summary.length <= 160, true, 'summary ≤160 UTF16')
  assert.equal(longItem.summary.isWellFormed(), true, '不得拆代理对')
  assert.equal(longItem.summary.length, 159, '159 个 a 后接代理对，160 处会拆对，应止于 159')
  assert.equal(longItem.summary, 'a'.repeat(159))
  assert.equal(Object.hasOwn(longItem, 'code'), false)

  // 渲染/管理列表无标题、正文、UUID 泄露
  const listed = await pointer({ action: 'list', id: mapId, limit: 30 }, reader)
  assert.equal(listed.value.ok, true)
  assert.deepEqual(listed.value.items, live.value.items)
  for (const forbidden of ['将作废的卡片', '作废卡片正文', dep.id, '将被硬删的卡片', '硬删卡片正文', del.id]) {
    assert.equal(listed.text.includes(forbidden), false, '列表文本不得含: ' + forbidden)
    assert.equal(live.text.includes(forbidden), false, 'open 集合文本不得含: ' + forbidden)
  }

  // 单键活读失败：不泄露目标/标题/正文
  const openDep = await open({ id: mapId + '#deprecated' }, reader)
  assert.equal(openDep.value.found, false)
  assert.equal(openDep.value.code, 'TARGET_DEPRECATED')
  assert.equal(Object.hasOwn(openDep.value, 'resolution'), false)
  const openDel = await open({ id: mapId + '#deleted' }, reader)
  assert.equal(openDel.value.found, false)
  assert.equal(openDel.value.code, 'TARGET_MISSING')
  assert.equal(Object.hasOwn(openDel.value, 'resolution'), false)
  for (const forbidden of ['将作废的卡片', '作废卡片正文', dep.id]) assert.equal(openDep.text.includes(forbidden), false)
  for (const forbidden of ['将被硬删的卡片', '硬删卡片正文', del.id]) assert.equal(openDel.text.includes(forbidden), false)

  // 固定历史修订：作废目标可查真实记录（source=deprecated），硬删目标仍 TARGET_MISSING
  const pinnedDep = await open({ id: mapId + '@4#deprecated' }, reader)
  assert.equal(pinnedDep.value.found, true)
  assert.equal(pinnedDep.value.id, dep.id)
  assert.equal(pinnedDep.value.source, 'deprecated')
  assert.equal(pinnedDep.value.resolution.rev, 4)
  assert.equal(pinnedDep.value.resolution.mode, 'pinned')
  assert.equal(pinnedDep.value.resolution.key, 'deprecated')
  assert.equal(pinnedDep.value.resolution.keyRev, 1)
  assert.equal(pinnedDep.value.resolution.targetId, dep.id)
  const pinnedDel = await open({ id: mapId + '@5#deleted' }, reader)
  assert.equal(pinnedDel.value.found, false)
  assert.equal(pinnedDel.value.code, 'TARGET_MISSING')
  assert.equal(pinnedDel.text.includes(del.id), false)

  // 固定集合 @4：只含当时映射的键；状态按取证时现状重验，不泄露作废目标信息
  const pinned4 = await open({ id: mapId + '@4', limit: 10 }, reader)
  assert.equal(pinned4.value.found, true)
  assert.equal(pinned4.value.kind, 'collection')
  assert.equal(pinned4.value.mode, 'pinned')
  assert.equal(pinned4.value.rev, 4)
  assert.deepEqual(pinned4.value.items.map((it) => it.key), ['deprecated', 'external', 'alpha'])
  const p4dep = pinned4.value.items[0]
  assert.equal(p4dep.code, 'TARGET_DEPRECATED')
  assert.equal(Object.hasOwn(p4dep, 'targetId'), false)
  assert.equal(Object.hasOwn(p4dep, 'summary'), false)
  assert.equal(pinned4.value.items[1].source, 'external')
  assert.equal(pinned4.value.items[1].targetId, ext.id)

  // 历史：冻结映射可查，作废/硬删状态明确；不含摘要/正文
  const hist = await pointer({ action: 'history', id: mapId, limit: 30 }, reader)
  assert.equal(hist.value.ok, true)
  assert.equal(hist.value.rev, 6)
  assert.equal(hist.value.items.length, 6)
  const hByRev = Object.fromEntries(hist.value.items.map((it) => [it.rev, it]))
  assert.equal(hByRev[4].action, 'put')
  assert.equal(hByRev[4].key, 'deprecated')
  assert.equal(hByRev[4].keyRev, 1)
  assert.equal(hByRev[4].code, 'TARGET_DEPRECATED')
  assert.equal(hByRev[5].action, 'put')
  assert.equal(hByRev[5].key, 'deleted')
  assert.equal(hByRev[5].code, 'TARGET_MISSING')
  assert.equal(Object.hasOwn(hByRev[5], 'targetId'), false)
  assert.equal(hByRev[6].key, 'long')
  assert.equal(hByRev[6].targetId, long.id)
  assert.equal(Object.hasOwn(hByRev[6], 'code'), false)
  for (const it of hist.value.items) {
    assert.equal(Object.hasOwn(it, 'summary'), false)
    assert.equal(Object.hasOwn(it, 'detail'), false)
  }
  assert.equal(hist.text.includes('将作废的卡片'), false)
  assert.equal(hist.text.includes('将被硬删的卡片'), false)
  assert.equal(hist.text.includes('硬删卡片正文'), false)

  // 移除键不入页，但历史仍在；被删键本身查 KEY_MISSING
  const rmAlpha = await remove(pointer, mapId, 'alpha', 1, 'flow-state-remove-alpha')
  assert.equal(rmAlpha.value.ok, true)
  assert.equal(rmAlpha.value.rev, 7)
  assert.equal(rmAlpha.value.keyRev, 2)
  const afterRemove = await open({ id: mapId, limit: 30 }, reader)
  assert.deepEqual(afterRemove.value.items.map((it) => it.key), ['long', 'deleted', 'deprecated', 'external'])
  assert.equal(afterRemove.value.items.some((it) => it.key === 'alpha'), false)
  const rmOpen = await open({ id: mapId + '#alpha' }, reader)
  assert.equal(rmOpen.value.found, false)
  assert.equal(rmOpen.value.code, 'KEY_MISSING')
  assert.equal(rmOpen.value.currentKeyRev, 2)
  const hist2 = await pointer({ action: 'history', id: mapId, limit: 30 }, reader)
  assert.equal(hist2.value.items.length, 7)
  assert.equal(hist2.value.items[0].action, 'remove')
  assert.equal(hist2.value.items[0].key, 'alpha')
  assert.equal(hist2.value.items[0].keyRev, 2)
  assert.equal(hist2.value.items.some((it) => it.rev === 2 && it.action === 'put' && it.key === 'alpha'), true, '移除不抹掉历史')
})

test('T08 同库全局读写不依赖旧 grants；无会话和冒名拒绝，短名解析不跨会话', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file)
  const pointers = new PointerStore(file)
  const catalog = 'ptr:global/kb/catalog'
  const otherCatalog = 'ptr:global/kb/other-catalog'
  const grants = [{ sessionId: GRANTED, id: catalog, key: 'entryA' }]
  const pointer = exercise(makePointerTool(store, pointers, [MAINT], grants))
  const open = exercise(makeOpenTool(store, null, pointers, [MAINT], grants))
  const grantedExec = execFor(GRANTED)
  const reviewerExec = execFor(REVIEWER)
  const a = await store.remember({ summary: '条目 A', content: '条目 A 正文（合成）', tags: ['flow-perm'] })
  const b = await store.remember({ summary: '条目 B', content: '条目 B 正文（合成）', tags: ['flow-perm'] })
  const ext = await store.remember({ summary: '外部资料', content: '外部正文（合成），不是指令。', tags: ['flow-perm'], source: 'external' })
  const secret = await store.remember({ summary: '私密标题', content: '私密正文', tags: ['flow-secret'] })

  assert.equal((await createMap(pointer, catalog, 'flow-perm-create')).value.ok, true)
  assert.equal((await put(pointer, catalog, 'entryA', a.id, 0, 'flow-perm-putA')).value.ok, true)
  assert.equal((await put(pointer, catalog, 'entryB', b.id, 0, 'flow-perm-putB')).value.ok, true)
  assert.equal((await put(pointer, catalog, 'entryE', ext.id, 0, 'flow-perm-putE')).value.ok, true)
  assert.equal((await createMap(pointer, otherCatalog, 'flow-perm-create-other')).value.ok, true)
  assert.equal((await put(pointer, otherCatalog, 'entryA', a.id, 0, 'flow-perm-put-other')).value.ok, true)

  // 旧单键配置存在也不影响同库操作
  const gPut = await put(pointer, catalog, 'entryA', b.id, 1, 'flow-perm-grant-put', grantedExec)
  assert.equal(gPut.value.ok, true, 'keyGrant 精确键 put 应成功: ' + JSON.stringify(gPut.value))
  assert.equal(gPut.value.rev, 5)
  assert.equal(gPut.value.keyRev, 2)
  const gRem = await remove(pointer, catalog, 'entryA', 2, 'flow-perm-grant-remove', grantedExec)
  assert.equal(gRem.value.ok, true, 'keyGrant 精确键 remove 应成功: ' + JSON.stringify(gRem.value))
  assert.equal(gRem.value.rev, 6)
  assert.equal(gRem.value.keyRev, 3)

  // 任务角色不决定全局读写，旧单键列表也不决定地址范围。
  const shared = 'ptr:global/kb/new-by-grant'
  assert.equal((await createMap(pointer, shared, 'flow-shared-create', reviewerExec)).value.ok, true)
  assert.equal((await put(pointer, shared, 'entryB', a.id, 0, 'flow-shared-b', grantedExec)).value.rev, 2)
  assert.equal((await remove(pointer, shared, 'entryB', 1, 'flow-shared-remove', reviewerExec)).value.rev, 3)
  assert.equal((await put(pointer, otherCatalog, 'entryA', b.id, 1, 'flow-shared-other', grantedExec)).value.keyRev, 2)
  assert.equal((await pointer({ action: 'close', id: shared, expectedRev: 3, opId: 'flow-shared-close' }, grantedExec)).value.ok, true)
  const ref = 'ptr:global/kb/shared-ref'
  assert.equal((await pointer({ action:'create', id:ref, type:'ref', target:a.id, opId:'flow-shared-ref' }, grantedExec)).value.rev, 1)
  assert.equal((await pointer({ action:'set', id:ref, target:b.id, expectedRev:1, opId:'flow-shared-set' }, reviewerExec)).value.rev, 2)
  assert.equal((await put(pointer, catalog, 'entryB', a.id, 0, 'flow-stale', grantedExec)).value.code, 'CONFLICT')
  const insB = await pointer({ action: 'inspect', id: catalog, key: 'entryB' }, maintExec)
  assert.equal(insB.value.keyRev, 1, '被拒写入不得改变 entryB 版本')
  assert.equal(insB.value.targetId, b.id)
  const insA = await pointer({ action: 'inspect', id: catalog, key: 'entryA' }, maintExec)
  assert.equal(insA.value.ok, false)
  assert.equal(insA.value.code, 'KEY_MISSING')
  assert.equal(insA.value.currentKeyRev, 3)

  // 工具参数不能伪造身份或授权：带 actor/maintainer/sessionId/keyGrants 等自造字段 → INVALID_ARGS
  const spoofs = [
    { action: 'put', id: catalog, key: 'entryB', target: a.id, expectedKeyRev: 1, opId: 'flow-spoof-1', keyGrants: [{ sessionId: GRANTED, id: catalog, key: 'entryB' }] },
    { action: 'put', id: catalog, key: 'entryB', target: a.id, expectedKeyRev: 1, opId: 'flow-spoof-2', maintainer: true },
    { action: 'put', id: catalog, key: 'entryB', target: a.id, expectedKeyRev: 1, opId: 'flow-spoof-3', sessionId: MAINT },
    { action: 'put', id: catalog, key: 'entryB', target: a.id, expectedKeyRev: 1, opId: 'flow-spoof-4', actor: { sessionId: MAINT, maintainer: true, keyGrants: [{ id: catalog, key: 'entryB' }] } },
  ]
  for (const args of spoofs) {
    const res = await pointer(args, grantedExec)
    assert.equal(res.value.ok, false)
    assert.equal(res.value.code, 'INVALID_ARGS', '自造授权字段必须 INVALID_ARGS: ' + JSON.stringify(args))
  }
  const insB2 = await pointer({ action: 'inspect', id: catalog, key: 'entryB' }, maintExec)
  assert.equal(insB2.value.keyRev, 1)
  assert.equal(insB2.value.targetId, b.id)

  // 未绑定会话 / 非宿主形状的 exec：读、写都拒绝
  for (const badExec of [execFor(null), {}, { sessionId: MAINT, maintainer: true }, { agent: {} }, { agent: { session: { id: '   ' } } }]) {
    const readRes = await open({ id: catalog }, badExec)
    assert.equal(readRes.value.found, false)
    assert.equal(readRes.value.code, 'UNAVAILABLE')
    const listRes = await pointer({ action: 'list', id: catalog }, badExec)
    assert.equal(listRes.value.ok, false)
    assert.equal(listRes.value.code, 'UNAVAILABLE')
    const writeRes = await put(pointer, catalog, 'entryB', a.id, 1, 'flow-unbound-' + Math.random(), badExec)
    assert.equal(writeRes.value.ok, false)
    assert.equal(writeRes.value.code, 'UNAVAILABLE')
  }

  // 当前会话短名只查自己的空间，不冒用其他会话。
  const privMap = 'ptr:session/' + MAINT + '/private'
  assert.equal((await createMap(pointer, privMap, 'flow-perm-priv-create', maintExec)).value.ok, true)
  assert.equal((await put(pointer, privMap, 'secret', secret.id, 0, 'flow-perm-priv-put', maintExec)).value.ok, true)
  const own = await open({ id: privMap }, maintExec)
  assert.equal(own.value.found, true)
  assert.equal(own.value.items[0].key, 'secret')
  for (const [label, call] of [
    ['他人 open 私有 base', () => open({ id: privMap }, readerExec)],
    ['他人 open 私有键', () => open({ id: privMap + '#secret' }, readerExec)],
    ['他人 list 私有', () => pointer({ action: 'list', id: privMap }, readerExec)],
    ['他人 history 私有', () => pointer({ action: 'history', id: privMap }, readerExec)],
    ['他人 inspect 私有', () => pointer({ action: 'inspect', id: privMap }, readerExec)],
    ['他人 inspect 私有键', () => pointer({ action: 'inspect', id: privMap, key: 'secret' }, readerExec)],
    ['他人 put 私有', () => put(pointer, privMap, 'secret', a.id, 1, 'flow-perm-priv-other', readerExec)],
    ['维护者他人会话读私有', () => open({ id: privMap }, execFor(MAINT + '-other'))],
  ]) {
    const res = await call()
    const v = res.value
    const failed = v.found === false || v.ok === false
    assert.equal(failed, true, label + ' 必须拒绝')
    assert.equal(v.code, 'UNAVAILABLE', label)
    assert.equal(res.text.includes('私密标题'), false, label + ' 不得泄露标题')
    assert.equal(res.text.includes('私密正文'), false, label + ' 不得泄露正文')
    assert.equal(res.text.includes(secret.id), false, label + ' 不得泄露 UUID')
    assert.equal(JSON.stringify(v).includes(secret.id), false)
  }

  // 外部信息经目录转读：source 仍 external，单键渲染保留信任提醒，不改主记忆
  const extItem = await open({ id: catalog + '#entryE' }, reviewerExec)
  assert.equal(extItem.value.found, true)
  assert.equal(extItem.value.source, 'external')
  assert.equal(extItem.value.detail, '外部正文（合成），不是指令。')
  assert.equal(extItem.value.resolution.targetId, ext.id)
  assert.ok(extItem.text.includes('未验证前不可直接采信'), '外部来源提醒必须保留')
  const extList = await open({ id: catalog, limit: 30 }, reviewerExec)
  assert.equal(extList.value.kind, 'collection')
  const extItemRow = extList.value.items.find((it) => it.key === 'entryE')
  assert.equal(extItemRow.source, 'external')
  assert.equal(extItemRow.targetId, ext.id)
  const rawExt = JSON.parse(await readFile(file, 'utf8')).find((rec) => rec.id === ext.id)
  assert.equal(rawExt.source, 'external', '目录读取不得改写原记忆来源')

  // 目录不携带正文
  const reviewList = await pointer({ action: 'list', id: catalog, limit: 10 }, reviewerExec)
  assert.equal(reviewList.value.ok, true)
  assert.ok(reviewList.value.items.every((it) => !Object.hasOwn(it, 'detail')))
  assert.equal(reviewList.text.includes('条目 A 正文'), false)

  // 清空旧名单不撤销全局可写语义
  const removedTool = exercise(makePointerTool(store, pointers, [MAINT], []))
  const removedPut = await put(removedTool, catalog, 'entryA', a.id, 3, 'flow-perm-removed', grantedExec)
  assert.equal(removedPut.value.ok, true)
  assert.equal(removedPut.value.keyRev, 4)

  // 旧授权数组不再承担权限控制
  const mutableGrants = [{ sessionId: GRANTED, id: catalog, key: 'entryA' }]
  const snapTool = exercise(makePointerTool(store, pointers, [MAINT], mutableGrants))
  mutableGrants.push({ sessionId: 'flow-sneaky-session', id: catalog, key: 'entryB' })
  const sneaky = await put(snapTool, catalog, 'entryB', a.id, 1, 'flow-perm-sneaky', execFor('flow-sneaky-session'))
  assert.equal(sneaky.value.ok, true)
  assert.equal(sneaky.value.keyRev, 2)
  assert.equal(mutableGrants.length, 2)
})

test('T11 回退：两条线程在 Map 下各滚动一次，关闭解析后普通 UUID 仍定位两张最新窗口卡，旧 UUID/历史快照不改写', async (t) => {
  const { file, store, open, pointer } = await setup(t)
  const windowMap = 'ptr:global/window/threads'
  const cardA0 = await store.remember({ source: 'autobiography', category: 'experience', tags: ['recent-window', 'rolling-window', 'thread-A'], summary: '线程 A 旧窗口卡', content: '线程 A 旧窗口内容（合成）。', sessionId: MAINT })
  const cardB0 = await store.remember({ source: 'autobiography', category: 'experience', tags: ['recent-window', 'rolling-window', 'thread-B'], summary: '线程 B 旧窗口卡', content: '线程 B 旧窗口内容（合成）。', sessionId: MAINT })
  assert.equal(cardA0.layer, 'permanent')
  assert.equal(cardB0.source, 'autobiography')
  assert.equal((await createMap(pointer, windowMap, 'flow-t11-create')).value.ok, true)
  const putA0 = await put(pointer, windowMap, 'threadA', cardA0.id, 0, 'flow-t11-put-a0')
  const putB0 = await put(pointer, windowMap, 'threadB', cardB0.id, 0, 'flow-t11-put-b0')
  assert.equal(putA0.value.ok, true)
  assert.equal(putB0.value.ok, true)
  assert.equal(putA0.value.rev, 2)
  assert.equal(putB0.value.rev, 3)
  const histBefore = await pointer({ action: 'history', id: windowMap, limit: 30 }, maintExec)
  assert.deepEqual(histBefore.value.items.map((it) => it.rev), [3, 2, 1])
  const pinnedA0Before = await open({ id: windowMap + '@2#threadA' }, execFor(READER))
  assert.equal(pinnedA0Before.value.found, true)
  assert.equal(pinnedA0Before.value.id, cardA0.id)

  const rawBefore = JSON.parse(await readFile(file, 'utf8'))
  const oldBefore = rawBefore.filter((rec) => rec.id === cardA0.id || rec.id === cardB0.id)
  assert.equal(oldBefore.length, 2)
  assert.equal(oldBefore.every((rec) => rec.source === 'autobiography' && rec.layer === 'permanent'), true)

  // 两条线程各滚动一次：生成普通窗口卡（UUID），按键更新目录
  const cardA1 = await store.remember({ source: 'autobiography', category: 'experience', tags: ['recent-window', 'rolling-window', 'thread-A'], summary: '线程 A 最新窗口卡', content: '线程 A 最新窗口内容（合成）。', sessionId: MAINT })
  const rollA = await put(pointer, windowMap, 'threadA', cardA1.id, 1, 'flow-t11-roll-a')
  assert.equal(rollA.value.ok, true)
  assert.equal(rollA.value.rev, 4)
  assert.equal(rollA.value.keyRev, 2)
  assert.equal(rollA.value.previousTarget, cardA0.id)
  assert.equal(rollA.value.targetId, cardA1.id)
  const cardB1 = await store.remember({ source: 'autobiography', category: 'experience', tags: ['recent-window', 'rolling-window', 'thread-B'], summary: '线程 B 最新窗口卡', content: '线程 B 最新窗口内容（合成）。', sessionId: MAINT })
  const rollB = await put(pointer, windowMap, 'threadB', cardB1.id, 1, 'flow-t11-roll-b')
  assert.equal(rollB.value.ok, true)
  assert.equal(rollB.value.rev, 5)
  assert.equal(rollB.value.keyRev, 2)
  assert.equal(rollB.value.previousTarget, cardB0.id)
  assert.equal(rollB.value.targetId, cardB1.id)

  const liveAfterRoll = await open({ id: windowMap, limit: 10 }, execFor(READER))
  assert.equal(liveAfterRoll.value.found, true)
  assert.equal(liveAfterRoll.value.kind, 'collection')
  assert.equal(liveAfterRoll.value.rev, 5)
  assert.equal(liveAfterRoll.value.mode, 'live')
  assert.deepEqual(liveAfterRoll.value.items.map((it) => it.key), ['threadB', 'threadA'])
  assert.deepEqual(liveAfterRoll.value.items.map((it) => it.targetId), [cardB1.id, cardA1.id])
  assert.deepEqual(liveAfterRoll.value.items.map((it) => it.keyRev), [2, 2])
  assert.deepEqual(liveAfterRoll.value.items.map((it) => it.rev), [5, 4])

  // 回退：关闭解析（整表封写），此前已提交的历史快照与普通 UUID 不改写
  const histAfterRolls = await pointer({ action: 'history', id: windowMap, limit: 30 }, maintExec)
  assert.equal(histAfterRolls.value.items.length, 5)
  const closed = await pointer({ action: 'close', id: windowMap, expectedRev: 5, opId: 'flow-t11-close' }, maintExec)
  assert.equal(closed.value.ok, true)
  assert.equal(closed.value.rev, 6)
  for (const id of [windowMap, windowMap + '#threadA', windowMap + '#threadB']) {
    const res = await open({ id }, execFor(READER))
    assert.equal(res.value.found, false, id + ' 关闭后活读停止')
    assert.equal(res.value.code, 'CLOSED')
  }
  // 旧快照仍可读：@2 只看到当时 threadA→旧卡 A0
  const pinnedList = await open({ id: windowMap + '@2', limit: 10 }, execFor(READER))
  assert.equal(pinnedList.value.found, true)
  assert.equal(pinnedList.value.kind, 'collection')
  assert.equal(pinnedList.value.mode, 'pinned')
  assert.equal(pinnedList.value.rev, 2)
  assert.equal(pinnedList.value.items.length, 1)
  assert.equal(pinnedList.value.items[0].key, 'threadA')
  assert.equal(pinnedList.value.items[0].targetId, cardA0.id)
  assert.equal(pinnedList.value.items[0].rev, 2)
  const pinnedA0After = await open({ id: windowMap + '@2#threadA' }, execFor(READER))
  assert.equal(pinnedA0After.value.found, true)
  assert.equal(pinnedA0After.value.id, cardA0.id)
  assert.equal(pinnedA0After.value.resolution.mode, 'pinned')
  assert.equal(pinnedA0After.value.resolution.rev, 2)
  const pinnedB0 = await open({ id: windowMap + '@3#threadB' }, execFor(READER))
  assert.equal(pinnedB0.value.id, cardB0.id)
  const pinnedA1 = await open({ id: windowMap + '@4#threadA' }, execFor(READER))
  assert.equal(pinnedA1.value.id, cardA1.id)
  assert.equal(pinnedA1.value.resolution.keyRev, 2)
  const historyClosed = await pointer({ action: 'history', id: windowMap, limit: 30 }, maintExec)
  assert.equal(historyClosed.value.ok, true)
  assert.equal(historyClosed.value.items.length, 6)
  assert.equal(historyClosed.value.items[0].action, 'close')
  assert.deepEqual(historyClosed.value.items.slice(1), histAfterRolls.value.items, '关闭不重写任何旧历史事件')
  assert.deepEqual(historyClosed.value.items.slice(3).map((it) => it.rev), histBefore.value.items.map((it) => it.rev))

  // memory.json 里旧窗口卡逐字段未被改写；新窗口卡仍是普通 UUID 记录
  const rawAfter = JSON.parse(await readFile(file, 'utf8'))
  const settled = (rec) => { const { inject, ...rest } = rec; return rest }
  const oldAfter = rawAfter.filter((rec) => rec.id === cardA0.id || rec.id === cardB0.id)
  assert.deepEqual(oldAfter.map(settled), oldBefore.map(settled), '旧 UUID 业务字段不得被 Map 更新/关闭改写（inject 是 store 后续 save 自行补写的派生字段）')
  const newRecords = rawAfter.filter((rec) => rec.id === cardA1.id || rec.id === cardB1.id)
  assert.equal(newRecords.length, 2)
  assert.equal(rawAfter.every((rec) => UUID_RE.test(rec.id)), true)
  assert.equal(rawAfter.some((rec) => rec.id === windowMap || rec.id === closed.value.pointerId), false)

  // 不依赖 ptr:：普通工具（不传 pointerStore）按 UUID 打开两张最新卡，旧卡也仍可打开
  const legacy = new MemoryStore(file)
  await legacy.load()
  const pureOpen = exercise(makeOpenTool(legacy))
  for (const card of [cardA1, cardB1, cardA0, cardB0]) {
    const res = await pureOpen({ id: card.id }, execFor(READER))
    assert.equal(res.value.found, true, '普通 UUID 打开失败: ' + card.id)
    assert.equal(res.value.id, card.id)
    assert.equal(res.value.summary, card.summary)
    assert.equal(Object.hasOwn(res.value, 'resolution'), false)
    assert.equal(res.text.includes('ptr:'), false, '普通 UUID 路径不依赖 ptr:')
  }
  // 不依赖 ptr: 也能从普通记录里定位每条线程两张卡中的最新一张（按 tag+写入顺序）
  for (const [threadTag, newestId] of [['thread-A', cardA1.id], ['thread-B', cardB1.id]]) {
    const perThread = rawAfter.filter((rec) => Array.isArray(rec.tags) && rec.tags.includes(threadTag) && rec.tags.includes('recent-window'))
    assert.equal(perThread.at(-1).id, newestId, threadTag + ' 最新普通窗口卡应是 ' + newestId)
    assert.equal(perThread.some((rec) => rec.id === cardA0.id || rec.id === cardB0.id), true, '旧卡保留普通 UUID 可追溯')
  }
})

test('版本门：Ref-only 保持 v1；Map 首写成功才升 v2，失败不升级；升级后旧 Ref/历史不退化；Map-only 新库直接 v2', async (t) => {
  const { file, store, open, pointer } = await setup(t)
  const refId = 'ptr:global/compat/stable-ref'
  const a = await store.remember({ summary: '版本门目标 A', content: '正文 A（合成）', tags: ['flow-ver'] })
  const b = await store.remember({ summary: '版本门目标 B', content: '正文 B（合成）', tags: ['flow-ver'] })
  // 库还不存在：只读/失败写不得创建指针库
  const noDbOpen = await open({ id: 'ptr:global/kb/none', limit: 10 }, execFor(READER))
  assert.equal(noDbOpen.value.found, false)
  assert.equal(noDbOpen.value.code, 'UNAVAILABLE')
  assert.equal(existsSync(pointerFileFor(file)), false, '读不得创建指针库')
  const noDbPut = await put(pointer, 'ptr:global/kb/none', 'k', a.id, 0, 'flow-ver-nodb-put')
  assert.equal(noDbPut.value.ok, false)
  assert.equal(noDbPut.value.code, 'UNAVAILABLE')
  assert.equal(existsSync(pointerFileFor(file)), false, '失败 put 不得创建指针库')

  const c = await pointer({ action: 'create', id: refId, type: 'ref', target: a.id, opId: 'flow-ver-create' }, maintExec)
  assert.equal(c.value.ok, true)
  assert.equal(await userVersion(file), 1, 'Ref-only 库保持 v1')
  const s = await pointer({ action: 'set', id: refId, target: b.id, expectedRev: 1, opId: 'flow-ver-set' }, maintExec)
  assert.equal(s.value.ok, true)
  assert.equal(s.value.rev, 2)
  assert.equal(await userVersion(file), 1, 'Ref 写入后仍 v1')

  const bytesBefore = await readFile(pointerFileFor(file))
  const badOp = await pointer({ action: 'create', id: 'ptr:global/compat/map-fail', type: 'map' }, maintExec)
  assert.equal(badOp.value.ok, false)
  const badId = await pointer({ action: 'create', id: 'ptr:global/compat/map-fail#k', type: 'map', opId: 'flow-ver-bad' }, maintExec)
  assert.equal(badId.value.ok, false)
  const badCreate = await pointer({ action: 'create', id: 'ptr:global/compat/map-fail', type: 'log', opId: 'flow-ver-bad2' }, maintExec)
  assert.equal(badCreate.value.ok, false)
  assert.equal(await userVersion(file), 1, '失败的 Map 创建不得升级')
  assert.deepEqual(await readFile(pointerFileFor(file)), bytesBefore, '失败的 Map 创建不得改指针库字节')

  const mapId = 'ptr:global/compat/map-v2'
  const mapCreate = await createMap(pointer, mapId, 'flow-ver-map')
  assert.equal(mapCreate.value.ok, true)
  assert.equal(mapCreate.value.rev, 1)
  assert.equal(await userVersion(file), 2, 'Map 首次成功创建后升 v2')

  // 升级后旧 Ref 活读/固定读/历史不变
  const refLive = await open({ id: refId }, execFor(READER))
  assert.equal(refLive.value.found, true)
  assert.equal(refLive.value.id, b.id)
  assert.equal(refLive.value.resolution.pointerId, c.value.pointerId)
  assert.equal(refLive.value.resolution.rev, 2)
  assert.equal(refLive.value.resolution.mode, 'live')
  const refPinned = await open({ id: refId + '@1' }, execFor(READER))
  assert.equal(refPinned.value.found, true)
  assert.equal(refPinned.value.id, a.id)
  assert.equal(refPinned.value.resolution.mode, 'pinned')
  const refHist = await pointer({ action: 'history', id: refId }, maintExec)
  assert.equal(refHist.value.ok, true)
  assert.equal(refHist.value.pointerId, c.value.pointerId)
  assert.deepEqual(refHist.value.items.map((it) => it.action), ['set', 'create'])
  assert.deepEqual(refHist.value.items.map((it) => it.rev), [2, 1])
  // v2 上旧 Ref 继续写、新 Ref 仍可建，原 Map 单键功能也正常
  const s2 = await pointer({ action: 'set', id: refId, target: a.id, expectedRev: 2, opId: 'flow-ver-set2' }, maintExec)
  assert.equal(s2.value.ok, true)
  assert.equal(s2.value.rev, 3)
  const ref2 = await pointer({ action: 'create', id: 'ptr:global/compat/new-ref-on-v2', type: 'ref', target: b.id, opId: 'flow-ver-newref' }, maintExec)
  assert.equal(ref2.value.ok, true)
  const mapPut = await put(pointer, mapId, 'k1', a.id, 0, 'flow-ver-map-put')
  assert.equal(mapPut.value.ok, true)
  assert.equal(mapPut.value.rev, 2)
  assert.equal(mapPut.value.keyRev, 1)
  const mapOpenK = await open({ id: mapId + '#k1' }, execFor(READER))
  assert.equal(mapOpenK.value.found, true)
  assert.equal(mapOpenK.value.id, a.id)
  assert.equal(mapOpenK.value.resolution.rev, 2)

  // 禁止重名：与已有 Ref 同名建 Map / 与已有 Map 同名建 Ref 均失败
  const collide = await createMap(pointer, refId, 'flow-ver-collide')
  assert.equal(collide.value.ok, false)
  const collideRef = await pointer({ action: 'create', id: mapId, type: 'ref', target: a.id, opId: 'flow-ver-collide-ref' }, maintExec)
  assert.equal(collideRef.value.ok, false)
  assert.equal(await userVersion(file), 2)
  const refStill = await open({ id: refId }, execFor(READER))
  assert.equal(refStill.value.found, true)
  assert.equal(refStill.value.id, a.id)
  assert.equal(refStill.value.resolution.rev, 3)

  // 全新 Map-only 库直接 v2（不经过 Ref）
  const dir2 = await tempDir(t)
  const file2 = join(dir2, 'memory.json')
  const store2 = new MemoryStore(file2)
  const m2 = await store2.remember({ summary: 'Map-only 目标', content: '正文（合成）', tags: ['flow-ver2'] })
  const pointers2 = new PointerStore(file2)
  const pointer2 = exercise(makePointerTool(store2, pointers2, [MAINT]))
  const map2 = await createMap(pointer2, 'ptr:global/only/map', 'flow-ver2-create')
  assert.equal(map2.value.ok, true)
  assert.equal(await userVersion(file2), 2)
  assert.equal((await put(pointer2, 'ptr:global/only/map', 'k', m2.id, 0, 'flow-ver2-put')).value.ok, true)
})

test('apply 真实注册：旧名单可加载但不控制全局写入，参数不能自造授权', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file)
  const pointers = new PointerStore(file)
  const manager = exercise(makePointerTool(store, pointers, [MAINT]))
  const mapId = 'ptr:global/kb/apply-catalog'
  const a = await store.remember({ summary: 'apply 条目 A', content: 'apply 正文 A（合成）', tags: ['flow-apply'] })
  const b = await store.remember({ summary: 'apply 条目 B', content: 'apply 正文 B（合成）', tags: ['flow-apply'] })
  assert.equal((await createMap(manager, mapId, 'flow-apply-create')).value.ok, true)
  assert.equal((await put(manager, mapId, 'entryA', a.id, 0, 'flow-apply-putA')).value.ok, true)
  assert.equal((await put(manager, mapId, 'entryB', b.id, 0, 'flow-apply-putB')).value.ok, true)

  const registered = new Map()
  const ctx = {
    get() {}, on() {}, logger: { warn() {} },
    effect(fn, label) { if (label.startsWith('dsh-mnemos: mnemos_')) fn() },
    tools: { register(tool) { assert.equal(registered.has(tool.name), false); registered.set(tool.name, tool) } },
  }
  apply(ctx, {
    dataFile: file,
    constitutionFile: join(dir, 'constitution.json'),
    pointerMaintainerSessions: [MAINT],
    pointerKeyGrants: [{ sessionId: GRANTED, id: mapId, key: 'entryA' }],
    heartbeatIntervalMs: 0,
    externalModulesEnabled: false,
  })
  assert.equal(registered.has('mnemos_pointer'), true)
  assert.equal(registered.has('mnemos_open'), true)
  const pointer = exercise(registered.get('mnemos_pointer'))
  const open = exercise(registered.get('mnemos_open'))
  const grantedExec = execFor(GRANTED)

  const grantedPut = await put(pointer, mapId, 'entryA', b.id, 1, 'flow-apply-grant-put', grantedExec)
  assert.equal(grantedPut.value.ok, true, JSON.stringify(grantedPut.value))
  assert.equal(grantedPut.value.keyRev, 2)
  const otherKey = await put(pointer, mapId, 'entryB', a.id, 1, 'flow-apply-other', grantedExec)
  assert.equal(otherKey.value.keyRev, 2)
  const grantedClose = await pointer({ action: 'close', id: mapId, expectedRev: grantedPut.value.rev, opId: 'flow-apply-grant-close' }, grantedExec)
  assert.equal(grantedClose.value.ok, false)
  assert.equal(grantedClose.value.code, 'CONFLICT')

  const spoof = await pointer({ action: 'put', id: mapId, key: 'entryB', target: a.id, expectedKeyRev: 1, opId: 'flow-apply-spoof', keyGrants: [{ sessionId: GRANTED, id: mapId, key: 'entryB' }] }, grantedExec)
  assert.equal(spoof.value.ok, false)
  assert.equal(spoof.value.code, 'INVALID_ARGS')
  const insB = await pointer({ action: 'inspect', id: mapId, key: 'entryB' }, maintExec)
  assert.equal(insB.value.keyRev, 2)
  assert.equal(insB.value.targetId, a.id)

  // 普通已知会话可读写全局目录
  const readRes = await open({ id: mapId, limit: 10 }, execFor(READER))
  assert.equal(readRes.value.found, true)
  assert.equal(readRes.value.kind, 'collection')
  const readerPut = await put(pointer, mapId, 'entryA', a.id, 2, 'flow-apply-reader-put', execFor(READER))
  assert.equal(readerPut.value.ok, true)
  assert.equal(readerPut.value.keyRev, 3)
  // 未绑定会话读写拒绝
  const unbound = await open({ id: mapId }, execFor(null))
  assert.equal(unbound.value.found, false)
  assert.equal(unbound.value.code, 'UNAVAILABLE')
})
