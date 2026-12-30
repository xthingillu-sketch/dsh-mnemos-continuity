import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkContext, OUTPUT_SCHEMA } from '../src/work-context.js'
import { createJournal } from '../src/context-journal.js'
import {
  createHub, createFakeCtx, createFakeSession, createFakeWork, assertSchema,
  appendSystemHead, appendUser, appendAssistantCall, appendToolCall, appendToolResult,
  assistantToolCallMessage, systemMessage,
} from './context-testkit.js'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-context-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function quiesce(session, def) {
  await def.helpers.settle(session)
  await new Promise((resolve) => setImmediate(resolve))
  await def.helpers.settle(session)
}

function resetEvents(session) { return session.events.filter((ev) => ev?.type === 'user/message' && ev.data?.source?.kind === 'mnemos-work-reset') }

test("a result with the wrong call ID cannot close a reset even when counts match",async t=>{
  const dir=await tempDir(t),hub=createHub(),ctx=createFakeCtx(hub)
  const session=createFakeSession({id:"isolated-pair",hub})
  const work=createFakeWork({w1:[{start:0,end:null}]})
  const tool=createWorkContext({ctx,work,journalDir:dir})
  t.after(()=>{tool.dispose();ctx.dispose()})
  appendSystemHead(session);appendUser(session,"retained")
  appendAssistantCall(session,[{id:"call_1",name:"mnemos_context"}])
  const c=appendToolCall(session,"call_1","mnemos_context")
  assert.equal((await tool.execute({action:"reset",note:"first"},{callId:"call_1",agent:{session}})).status,"pending")
  appendToolResult(session,"call_wrong","different receipt",c.seq)
  await quiesce(session,tool)
  assert.equal(resetEvents(session).length,0)
  assert.ok(await tool.helpers.pending(session.id))
})

test("reset refuses credential-like notes before the durable journal",async t=>{
  const dir=await tempDir(t),hub=createHub(),ctx=createFakeCtx(hub)
  const session=createFakeSession({id:"isolated",hub})
  const work=createFakeWork({w1:[{start:0,end:null}]})
  const tool=createWorkContext({ctx,work,journalDir:dir})
  t.after(()=>{tool.dispose();ctx.dispose()})
  appendSystemHead(session)
  appendAssistantCall(session,[{id:"call_1",name:"mnemos_context"}])
  appendToolCall(session,"call_1","mnemos_context")
  const res=await tool.execute({action:"reset",note:"sk-"+"z".repeat(32)},{callId:"call_1",agent:{session}})
  assert.equal(res.code,"SECRET_IN_NOTE")
  assert.equal(createJournal({dir}).exists(session.id),false)
})

test('负对照：没有提交工具结果前，重置不生效，也不吞原始消息', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-negative', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const resets = []
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: (sid, info) => resets.push({ sid, info }) })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '原始问题：负对照')
  appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  appendToolCall(session, 'call_1', 'mnemos_context')
  const result = await def.execute({ action: 'reset', note: '首注：负对照' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'pending')
  assertSchema(OUTPUT_SCHEMA, result)
  const before = session.surface.nodes
  const early = await def.helpers.settle(session)
  assert.equal(early.applied, false)
  assert.equal(early.reason, 'WAITING_BALANCE')
  assert.deepEqual(session.surface.nodes, before, '工具结果提交前 surface 不得改变')
  assert.equal(resetEvents(session).length, 0)
  assert.equal(resets.length, 0)
  assert.equal(session.seq, 6)
  // 原始记录都还在
  assert.equal(session.events[3].data.content[0].text, '原始问题：负对照')
  // 插件卸载后的事件不再处理
  def.dispose()
  ctx.dispose()
})

test('原生单调用：工具结果提交并配对平衡后，才把历史替换为首注；raw log 与后续指令保留', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-native', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const resets = []
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: (sid, info) => resets.push({ sid, info }) })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const original = appendUser(session, '原始问题：苹果的颜色？')
  const assistant = appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  const call = appendToolCall(session, 'call_1', 'mnemos_context')
  const note = '首注：继续核对苹果颜色。停点=待验证；原话见 seq=3。约束：不编造。'
  const result = await def.execute({ action: 'reset', note }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'pending')
  assert.equal(result.workId, 'w1')
  assert.equal(result.durable, true)
  assertSchema(OUTPUT_SCHEMA, result)
  // 插件确实还没在 execute 里 append
  assert.deepEqual(session.surface.nodes, [0, original.seq, assistant.seq])
  const toolResult = appendToolResult(session, 'call_1', '重置已排入', call.seq)
  await quiesce(session, def)
  const events = session.events
  const noteEvents = resetEvents(session)
  assert.equal(noteEvents.length, 1)
  const noteEvent = noteEvents[0]
  assert.equal(noteEvent.seq, 7)
  assert.equal(noteEvent.type, 'user/message')
  assert.equal(noteEvent.data.source.resetId, result.resetId)
  assert.equal(noteEvent.data.source.workId, 'w1')
  assert.equal(noteEvent.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + note)
  assert.equal(noteEvent.data.role, 'user')
  assert.deepEqual(noteEvent.surfaceOp, { op: 'replace', startSeq: original.seq, endSeq: toolResult.seq })
  for (const seq of [original.seq, assistant.seq, toolResult.seq]) assert.ok(noteEvent.sourceEventSeqs.includes(seq))
  // 头节点 system 保留，旧对话被首注替换
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq])
  // 没有多余的 system 触发事件（本次没有遮住任何 system/message 增量）
  assert.equal(events.length, 8)
  assert.equal(events.filter((ev) => ev.type === 'system/message').length, 1)
  // 原始日志原样保留
  assert.equal(events[original.seq].data.content[0].text, '原始问题：苹果的颜色？')
  assert.equal(events[toolResult.seq].data.message.toolCallId, 'call_1')
  // 模型可见消息只剩系统头 + 首注
  const derived = session.deriveMessages()
  assert.equal(derived.length, 2)
  assert.equal(derived[0].role, 'system')
  assert.equal(derived[0].content[0].text, 'SYSTEM HEAD 身份段')
  assert.equal(derived[1].content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + note)
  // onReset 恰好一次，带 sessionId 与信息
  assert.equal(resets.length, 1)
  assert.equal(resets[0].sid, 's-native')
  assert.equal(resets[0].info.resetId, result.resetId)
  assert.equal(resets[0].info.seq, 7)
  assert.equal(resets[0].info.workId, 'w1')
  // 账本清账
  assert.equal(createJournal({ dir }).exists('s-native'), false)
  // 后续用户指令不被遮住
  const next = appendUser(session, '后续用户指令：先别发，等我看过')
  await quiesce(session, def)
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq, next.seq])
  const after = session.deriveMessages()
  assert.equal(after.length, 3)
  assert.equal(after[2].content[0].text, '后续用户指令：先别发，等我看过')
  assert.ok(!after.some((m) => JSON.stringify(m).includes('苹果的颜色')))
  // 渲染不抛错
  const rendered = def.output.render({ action: 'reset' }, result)
  assert.ok(rendered[0].text.includes('重置已排入'))
})

test('同批两条调用：先提交重置那一条的结果不切，最后一条结果提交后才切', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-siblings', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '同批问题：两件事')
  const assistant = appendAssistantCall(session, [
    { id: 'call_1', name: 'mnemos_context' },
    { id: 'call_2', name: 'other_tool' },
  ])
  const call1 = appendToolCall(session, 'call_1', 'mnemos_context')
  const call2 = appendToolCall(session, 'call_2', 'other_tool')
  const result = await def.execute({ action: 'reset', note: '首注：同批' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(result.ok, true)
  const result1 = appendToolResult(session, 'call_1', '重置已排入', call1.seq)
  const before = session.surface.nodes
  assert.deepEqual(before, [0, 3, assistant.seq, result1.seq])
  const mid = await def.helpers.settle(session)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(mid.applied, false)
  assert.equal(mid.reason, 'WAITING_BALANCE')
  assert.deepEqual(session.surface.nodes, before, '还有未回结果的工具调用时不能切')
  assert.equal(resetEvents(session).length, 0)
  const result2 = appendToolResult(session, 'call_2', '另一结果', call2.seq)
  await quiesce(session, def)
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent)
  assert.equal(noteEvent.surfaceOp.startSeq, 3, '从 system 头之后开始遮')
  assert.equal(noteEvent.surfaceOp.endSeq, result2.seq, '遮到最后一条结果')
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq])
  const derived = session.deriveMessages()
  assert.equal(derived.length, 2)
})

test('被遮范围含后续 system/message 增量时，同批追加重建触发事件，头节点保持不动', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-system', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '一')
  const delta = session.append('system/message', {
    turn: 1, step: 1,
    message: systemMessage('系统增量：新约束', [{ name: 'extra', order: 1, state: 'active', contentIndex: 0 }]),
  }, { surfaceOp: 'append' })
  appendUser(session, '二')
  const assistant = appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  const call = appendToolCall(session, 'call_1', 'mnemos_context')
  await def.execute({ action: 'reset', note: '首注：带系统增量' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  const result = appendToolResult(session, 'call_1', 'ok', call.seq)
  await quiesce(session, def)
  const events = session.events
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent)
  assert.equal(noteEvent.surfaceOp.startSeq, 3)
  assert.equal(noteEvent.surfaceOp.endSeq, result.seq)
  assert.ok(noteEvent.sourceEventSeqs.includes(delta.seq))
  const dummy = events.find((ev) => ev.type === 'system/message' && ev.seq > noteEvent.seq)
  assert.ok(dummy, '应有触发 system-prompt 重建的空 system/message')
  assert.equal(dummy.surfaceOp, 'append')
  assert.equal(dummy.data.message.content.length, 0)
  assert.equal(dummy.data.message.source.kind, 'system-prompt')
  assert.equal(Object.hasOwn(dummy.data.message.source, 'sections'), false)
  assert.equal(dummy.data.turn, 1)
  assert.equal(dummy.data.step, 1)
  // 头节点 0 没被重写；首注与触发事件在 surface 上
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq, dummy.seq])
  assert.equal(events[0].type, 'system/message')
  assert.equal(events[0].data.message.source.sections[0].name, 'identity')
  // 原始 system 增量仍在日志
  assert.equal(events[delta.seq].data.message.content[0].text, '系统增量：新约束')
  // 下一步真实宿主会由 systemUpdates 重建头并清空 dummy；本假 Session 不折叠投影，只核对触发事件已提交
})

test('PTC 嵌套调用：用 tool/ptc-dispatch-start 的 subCallId 做锚点，父 run_code 结果提交后才切', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-ptc', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, 'PTC 之前的问题')
  const assistant = appendAssistantCall(session, [{ id: 'call_p', name: 'run_code' }])
  const parentCall = appendToolCall(session, 'call_p', 'run_code')
  const subId = 'call_p:ptc:1'
  const subArgs = { action: 'reset', note: '首注：PTC 内重置' }
  session.append('tool/ptc-dispatch-start', { rootCallId: 'call_p', parentCallId: 'call_p', subCallId: subId, name: 'mnemos_context', arguments: subArgs })
  const result = await def.execute(subArgs, { callId: subId, rootCallId: 'call_p', agent: { session } })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'pending')
  session.append('tool/ptc-dispatch', {
    rootCallId: 'call_p', parentCallId: 'call_p', subCallId: subId, name: 'mnemos_context', arguments: subArgs,
    isError: false, content: [{ type: 'text', text: '重置已排入' }],
  })
  const mid = await def.helpers.settle(session)
  assert.equal(mid.applied, false)
  assert.equal(mid.reason, 'WAITING_BALANCE')
  assert.equal(resetEvents(session).length, 0, '父 run_code 还没回结果，不能切')
  const parentResult = appendToolResult(session, 'call_p', '程序结果', parentCall.seq)
  await quiesce(session, def)
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent)
  assert.equal(noteEvent.surfaceOp.startSeq, 3)
  assert.equal(noteEvent.surfaceOp.endSeq, parentResult.seq)
  assert.ok(noteEvent.sourceEventSeqs.includes(assistant.seq))
  assert.ok(noteEvent.sourceEventSeqs.includes(parentResult.seq))
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq])
})

test('异步中断：插件换实例后，账本里的 pending 在下一个安全边界补生效；已生效的只清账不重复', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-recover', hub })
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const ctx1 = createFakeCtx(hub)
  const resets1 = []
  const def1 = createWorkContext({ ctx: ctx1, work, journalDir: dir, onReset: (sid, info) => resets1.push(info) })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '中断前的问题')
  appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  const call = appendToolCall(session, 'call_1', 'mnemos_context')
  const result = await def1.execute({ action: 'reset', note: '首注：中断后恢复' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(result.ok, true)
  assert.equal(createJournal({ dir }).exists(session.id), true, 'pending 必须已经落账本')
  // 模拟进程在工具结果提交前卸载：账本留盘，内存态清空，监听移除
  def1.dispose()
  ctx1.dispose()
  const before = session.surface.nodes
  // 卸载期间工具结果提交（没有监听者）
  const toolResult = appendToolResult(session, 'call_1', 'ok', call.seq)
  assert.deepEqual(session.surface.nodes, [0, 3, 4, toolResult.seq], '卸载期间只提交工具结果，没有替身去替我们切')
  assert.equal(resetEvents(session).length, 0)
  // 新实例（同一账本目录）启动
  const ctx2 = createFakeCtx(hub)
  const resets2 = []
  const def2 = createWorkContext({ ctx: ctx2, work, journalDir: dir, onReset: (sid, info) => resets2.push(info) })
  await quiesce(session, def2)
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent, '新实例应在安全边界把 pending 补生效')
  assert.equal(noteEvent.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + '首注：中断后恢复')
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq])
  assert.equal(resets2.length, 1)
  assert.equal(resets2[0].resetId, result.resetId)
  assert.equal(resets2[0].seq, noteEvent.seq)
  assert.equal(createJournal({ dir }).exists(session.id), false, '完成即清账')
  // 再模拟「已生效但 onReset/清账前崩溃」：账本重新挂回同 resetId，换第三个实例
  await createJournal({ dir }).write(session.id, { resetId: result.resetId, note: '首注：中断后恢复', workId: 'w1', callId: 'call_1', rootCallId: 'call_1', anchorSeq: call.seq, createdAt: 1 })
  const ctx3 = createFakeCtx(hub)
  const resets3 = []
  const def3 = createWorkContext({ ctx: ctx3, work, journalDir: dir, onReset: (sid, info) => resets3.push(info) })
  await quiesce(session, def3)
  const outcome = await def3.helpers.settle(session)
  assert.equal(resetEvents(session).length, 1, '已生效的重置不得重复追加')
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq])
  assert.equal(resets3.length, 1, '恢复时补调一次 onReset 清旧联想')
  assert.equal(resets3[0].recovered, true)
  assert.equal(createJournal({ dir }).exists(session.id), false)
  // 没有任何 pending 时 settle 为幂等空操作
  const noop = await def3.helpers.settle(session)
  assert.equal(noop.applied, false)
  assert.equal(noop.reason, 'NO_PENDING')
})

test('agent/pre-step 兜底：新用户消息还没 append 时先落重置，新指令排在首注之后', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-prestep', hub })
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  // 第一个实例只负责写下 pending，随后卸载；工具结果在没有监听者时提交，形成「已平衡但未施加」现场
  const ctx1 = createFakeCtx(hub)
  const def1 = createWorkContext({ ctx: ctx1, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '上一轮的问题')
  appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  const call = appendToolCall(session, 'call_1', 'mnemos_context')
  await def1.execute({ action: 'reset', note: '首注：pre-step 兜底' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  def1.dispose()
  ctx1.dispose()
  appendToolResult(session, 'call_1', 'ok', call.seq)
  // 第二个实例只装监听，不靠 session/event（当前已平衡且无新事件）
  const ctx2 = createFakeCtx(hub)
  const resets = []
  const def2 = createWorkContext({ ctx: ctx2, work, journalDir: dir, onReset: (sid, info) => resets.push(info) })
  // 新用户消息还没被循环 append：此刻走 agent/pre-step
  let nextCalled = false
  const decision = await hub.call('agent/pre-step', { agent: { session } }, async () => { nextCalled = true; return { kind: 'enter', messages: [] } })
  assert.equal(nextCalled, true, 'pre-step waterfall 必须放行 next()')
  assert.equal(decision && decision.kind, 'enter')
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent, 'pre-step 应把 pending 落成替换')
  assert.equal(resets.length, 1)
  // 循环随后 append 本轮新用户指令：它排在首注之后，不被遮
  const fresh = appendUser(session, '新用户指令：先看 A 再看 B')
  await quiesce(session, def2)
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq, fresh.seq])
  const derived = session.deriveMessages()
  assert.equal(derived.length, 3)
  assert.equal(derived[1].content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + '首注：pre-step 兜底')
  assert.equal(derived[2].content[0].text, '新用户指令：先看 A 再看 B')
  assert.ok(!derived.some((m) => JSON.stringify(m).includes('上一轮的问题')))
})

test('同一会话重复请求重置：后写首注取代未生效的旧请求，只落一条首注', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-twice', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '两连重置')
  appendAssistantCall(session, [{ id: 'call_a', name: 'mnemos_context' }, { id: 'call_b', name: 'mnemos_context' }])
  const callA = appendToolCall(session, 'call_a', 'mnemos_context')
  const callB = appendToolCall(session, 'call_b', 'mnemos_context')
  const first = await def.execute({ action: 'reset', note: '第一版首注' }, { callId: 'call_a', rootCallId: 'call_a', agent: { session } })
  const second = await def.execute({ action: 'reset', note: '第二版首注' }, { callId: 'call_b', rootCallId: 'call_b', agent: { session } })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.superseded, first.resetId)
  const ops = await def.execute({ action: 'ops' }, { agent: { session } })
  assert.equal(ops.pendingResets.length, 1)
  assert.equal(ops.pendingResets[0].resetId, second.resetId)
  appendToolResult(session, 'call_a', 'ok', callA.seq)
  appendToolResult(session, 'call_b', 'ok', callB.seq)
  await quiesce(session, def)
  const notes = resetEvents(session)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + '第二版首注')
  assert.equal(notes[0].data.source.resetId, second.resetId)
})

test('批内锚点后、闭合前插入的新用户指令：不被遮住，按新 id 追加在首注之后', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-miduser', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const old = appendUser(session, '旧问题：会被重置清掉')
  const assistant = appendAssistantCall(session, [{ id: 'call_r', name: 'mnemos_context' }, { id: 'call_o', name: 'other_tool' }])
  const callR = appendToolCall(session, 'call_r', 'mnemos_context')
  const callO = appendToolCall(session, 'call_o', 'other_tool')
  const result = await def.execute({ action: 'reset', note: '首注：清理旧上下文' }, { callId: 'call_r', rootCallId: 'call_r', agent: { session } })
  assert.equal(result.ok, true)
  // 锚点之后、批闭合之前，一条新用户指令被插进表面
  const inserted = appendUser(session, '插进来的新用户指令：这段必须保留')
  assert.ok(inserted.seq > callR.seq && inserted.seq > callO.seq)
  const r1 = appendToolResult(session, 'call_r', '重置已排入', callR.seq)
  const mid = await def.helpers.settle(session)
  assert.equal(mid.applied, false)
  assert.equal(mid.reason, 'WAITING_BALANCE')
  assert.equal(resetEvents(session).length, 0, '配对未闭合前不能切，也就不能吞掉插入的指令')
  const r2 = appendToolResult(session, 'call_o', '另一结果', callO.seq)
  await quiesce(session, def)
  const events = session.events
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent)
  assert.equal(noteEvent.surfaceOp.startSeq, old.seq)
  assert.equal(noteEvent.surfaceOp.endSeq, r2.seq)
  assert.ok(noteEvent.sourceEventSeqs.includes(inserted.seq), '插入指令的原文事件被遮（raw log 仍保留）')
  // 表面：system 头 + 首注 + 保留副本
  const copies = session.surface.nodes.map((seq) => events[seq]).filter((ev) => ev.type === 'user/message' && ev.data?.source?.kind !== 'mnemos-work-reset')
  assert.equal(copies.length, 1)
  assert.equal(copies[0].surfaceOp, 'append')
  assert.notEqual(copies[0].seq, inserted.seq)
  assert.notEqual(copies[0].data.id, inserted.data.id, '保留副本用新 id')
  assert.equal(copies[0].data.content[0].text, '插进来的新用户指令：这段必须保留')
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq, copies[0].seq])
  const derived = session.deriveMessages()
  assert.equal(derived.length, 3)
  assert.equal(derived[1].content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + '首注：清理旧上下文')
  assert.equal(derived[2].content[0].text, '插进来的新用户指令：这段必须保留')
  assert.ok(!derived.some((m) => JSON.stringify(m).includes('旧问题')), '锚点之前的旧用户消息仍被清掉')
  // raw log：插入指令的原事件还在
  assert.equal(events[inserted.seq].data.content[0].text, '插进来的新用户指令：这段必须保留')
})

test('workId 伪传：与调用所在工作不一致时拒绝，不落 pending、不写账本', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-forge', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }], w2: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  appendUser(session, '伪传测试')
  appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  const call = appendToolCall(session, 'call_1', 'mnemos_context')
  const forged = await def.execute({ action: 'reset', note: '伪传首注', workId: 'w2' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(forged.ok, false)
  assert.equal(forged.code, 'WORK_MISMATCH')
  assertSchema(OUTPUT_SCHEMA, forged)
  const ops = await def.execute({ action: 'ops' }, { agent: { session } })
  assert.equal(ops.pendingResets.length, 0)
  assert.equal(createJournal({ dir }).exists(session.id), false)
  assert.equal(resetEvents(session).length, 0)
  // 正确工作号可以受理；省略也取调用所在工作
  const ok = await def.execute({ action: 'reset', note: '正确工作号', workId: 'w1' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(ok.ok, true)
  assert.equal(ok.workId, 'w1')
  appendToolResult(session, 'call_1', 'ok', call.seq)
  await quiesce(session, def)
  assert.equal(resetEvents(session).length, 1)
})

test('冷扫描从宿主分批读：锚点/幂等核对不用逐事件读，也不缓存日志', async (t) => {
  const dir = await tempDir(t)
  const hub = createHub()
  const session = createFakeSession({ id: 's-batch', hub })
  const ctx = createFakeCtx(hub)
  const work = createFakeWork({ w1: [{ start: 0, end: null }] })
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendSystemHead(session)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const old = appendUser(session, '早先的原文')
  const assistant = appendAssistantCall(session, [{ id: 'call_1', name: 'mnemos_context' }])
  const call = appendToolCall(session, 'call_1', 'mnemos_context')
  const ranges = []
  const original = session.readEvents.bind(session)
  session.readEvents = async (from, to) => { ranges.push([from, to]); return original(from, to) }
  const result = await def.execute({ action: 'reset', note: '首注：分批读' }, { callId: 'call_1', rootCallId: 'call_1', agent: { session } })
  assert.equal(result.ok, true)
  assert.ok(ranges.length > 0, 'doReset 应经 readEvents 查锚点')
  for (const [from, to] of ranges) { assert.ok(to - from <= 64, '单批不超过 64 条'); assert.ok(to - from > 1, `不应逐事件读（${from},${to}）`) }
  // 覆盖整段日志的扫描
  assert.ok(ranges.some(([from, to]) => from === 0 && to === session.seq))
  appendToolResult(session, 'call_1', 'ok', call.seq)
  await quiesce(session, def)
  const noteEvent = resetEvents(session)[0]
  assert.ok(noteEvent)
  for (const [from, to] of ranges) assert.ok(to - from <= 64)
  // 生效后再读原始记录，取到的是宿主当时的原文（模块不留镜像）
  const view = await def.execute({ action: 'view', workId: 'w1', seq: old.seq }, { agent: { session } })
  assert.equal(view.items[0].text, '早先的原文')
  session.events[old.seq].data.content[0].text = '宿主侧已改写的文字'
  const reread = await def.execute({ action: 'view', workId: 'w1', seq: old.seq }, { agent: { session } })
  assert.equal(reread.items[0].text, '宿主侧已改写的文字', '模块没有缓存旧原文')
})
