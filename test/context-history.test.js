import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createWorkContext, OUTPUT_SCHEMA, TOOL_NAME } from '../src/work-context.js'
import { resolveJournalDir } from '../src/context-journal.js'
import {
  createHub, createFakeCtx, createFakeSession, createFakeWork, assertSchema,
  appendSystemHead, appendUser, appendAssistantCall, appendToolCall, appendToolResult,
} from './context-testkit.js'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-context-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const PHRASE = '橘子三声'
const ORIGINAL = `A 的原话：暗号是「${PHRASE}」`

/**
 * A→B→A 会话（调用配对合法，表面平衡）：
 * 0 系统头 | 1 用户 A 初始原话 | 2 助手[call_a1] | 3 tool/call call_a1 | 4 结果 |
 * 5 用户 A 第二句 | 6 助手[call_late] | 7 tool/call call_late | 8 用户 B | 9 助手[call_b1] |
 * 10 tool/call call_b1 | 11 结果 | 12 call_late 迟到结果（落在 B 段）| 13 用户 B 第二句 |
 * 14 用户 A 第三段 | 15 助手 A 收尾。
 * 段：A = [0,8) ∪ [14,∞)，B = [8,14)。
 */
function buildABA() {
  const hub = createHub()
  const session = createFakeSession({ id: 's-aba', hub })
  appendSystemHead(session) // 0
  appendUser(session, ORIGINAL) // 1
  appendAssistantCall(session, [{ id: 'call_a1', name: 'lookup' }], `助手回应 A：记下了${PHRASE}`) // 2
  const callA = appendToolCall(session, 'call_a1', 'lookup') // 3
  appendToolResult(session, 'call_a1', `A 工具结果：${PHRASE}已核对`, callA.seq) // 4
  appendUser(session, `A 第二句：继续找${PHRASE}出处`) // 5
  appendAssistantCall(session, [{ id: 'call_late', name: 'slow_lookup' }], '助手追问 A') // 6
  const callLate = appendToolCall(session, 'call_late', 'slow_lookup') // 7
  appendUser(session, `B 的话：${PHRASE}也在这里，但属于 B`) // 8
  appendAssistantCall(session, [{ id: 'call_b1', name: 'lookup' }], `助手回应 B：记下了${PHRASE}`) // 9
  const callB = appendToolCall(session, 'call_b1', 'lookup') // 10
  appendToolResult(session, 'call_b1', `B 结果：${PHRASE}`, callB.seq) // 11
  appendToolResult(session, 'call_late', '迟到结果：call_late 属于 A 的事', callLate.seq) // 12
  appendUser(session, 'B 第二句：口哨') // 13
  appendUser(session, `回到 A：第三段补充${PHRASE}与结论`) // 14
  appendAssistantCall(session, [], `A 收尾：${PHRASE}确认`) // 15
  const work = createFakeWork({
    'work-a': [{ start: 0, end: 8 }, { start: 14, end: null }],
    'work-b': [{ start: 8, end: 14 }],
  })
  return { hub, session, work }
}

function execFor(session, callId = 'call_x') {
  return { callId, rootCallId: callId, agent: { session } }
}

test("partial history: fill missing sequences without duplicates or fail explicitly", async t => {
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: await tempDir(t) })
  t.after(() => { def.dispose(); ctx.dispose() })
  const read = session.readEvents.bind(session)
  session.readEvents = async (start, end) => {
    const events = await read(start, end)
    if (start !== 0) return events
    return [events[2], ...events.filter(e => e.seq !== 1).reverse()]
  }
  const request = { action: "search", workId: "work-a", query: PHRASE }
  const found = await def.execute(request, execFor(session))
  assert.deepEqual(found.matches.map(x => x.seq), [1, 2, 4, 5, 14, 15])
  const at = session.eventAt.bind(session)
  session.eventAt = seq => seq === 1 ? undefined : at(seq)
  for (const input of [request, {action: "ops"}, {action: "view", workId: "work-a"}]) {
    const missing = await def.execute(input, execFor(session))
    assert.equal(missing.ok, false)
    assert.equal(missing.code, "HISTORY_UNAVAILABLE")
  }
})

test('A→B→A：检索按工作段隔离，B 里同词不串到 A；精确原话与初始原话 rank0', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  assert.equal(TOOL_NAME, 'mnemos_context')
  const searchA = await def.execute({ action: 'search', workId: 'work-a', query: PHRASE }, execFor(session))
  assert.equal(searchA.ok, true)
  assertSchema(OUTPUT_SCHEMA, searchA)
  // 非精确：按 seq 从早到晚，A 的初始原话（seq 1）必须 rank0
  assert.deepEqual(searchA.matches.map((m) => m.seq), [1, 2, 4, 5, 14, 15])
  assert.equal(searchA.matches[0].seq, 1)
  assert.equal(searchA.matches[0].snippet, `A 的原话：暗号是「${PHRASE}」`)
  assert.equal(searchA.available, 6)
  for (const match of searchA.matches) assert.ok(match.snippet.includes(PHRASE), `seq=${match.seq}`)
  assert.ok(!searchA.matches.some((m) => [8, 9, 11].includes(m.seq)), 'B 的命中不能混进 A')
  const searchB = await def.execute({ action: 'search', workId: 'work-b', query: PHRASE }, execFor(session))
  assert.equal(searchB.ok, true)
  assertSchema(OUTPUT_SCHEMA, searchB)
  assert.deepEqual(searchB.matches.map((m) => m.seq), [8, 9, 11])
  assert.ok(searchB.matches.every((m) => m.visible === true))
  // 整条精确命中优先：用整句检索，A 初始原话 exact 且 rank0
  const exactQuery = await def.execute({ action: 'search', workId: 'work-a', query: ORIGINAL }, execFor(session))
  assert.equal(exactQuery.matches[0].seq, 1)
  assert.equal(exactQuery.matches[0].exact, true)
  assert.equal(exactQuery.available, 1)
  // view 单条给全文，与原文逐字一致
  const exact = await def.execute({ action: 'view', workId: 'work-a', seq: 1 }, execFor(session))
  assert.equal(exact.ok, true)
  assertSchema(OUTPUT_SCHEMA, exact)
  assert.equal(exact.items.length, 1)
  assert.equal(exact.items[0].text, ORIGINAL)
  // 跨工作单条：A 里不能按 seq 取 B 的话
  const cross = await def.execute({ action: 'view', workId: 'work-a', seq: 8 }, execFor(session))
  assert.equal(cross.ok, false)
  assert.equal(cross.code, 'NOT_FOUND')
  // 不给 workId 时按 seq 归属（B）
  const bySeq = await def.execute({ action: 'view', seq: 8 }, execFor(session))
  assert.equal(bySeq.ok, true)
  assert.equal(bySeq.workId, 'work-b')
  assert.equal(bySeq.items[0].text, `B 的话：${PHRASE}也在这里，但属于 B`)
  // 不存在的工作号：没有本会话段 → 空结果，不泄露任何事件
  const missing = await def.execute({ action: 'view', workId: 'not-in-this-session' }, execFor(session))
  assert.equal(missing.ok, true)
  assert.deepEqual(missing.items, [])
  assert.deepEqual(missing.segments, [])
  // 渲染
  const text = def.output.render({ action: 'search' }, searchA)[0].text
  assert.ok(text.includes('work-a'))
  assert.ok(text.includes('seq 1'))
})

test('view 分页：默认最新在前，beforeSeq 向更早翻页；asc + afterSeq 反向翻页；无重叠无漏', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  // A 的可回看条目（升序）：0 系统、1、2、3 工具调用、4、5、6、7 工具调用、14、15
  const seen = []
  const page1 = await def.execute({ action: 'view', workId: 'work-a', limit: 3 }, execFor(session))
  assert.equal(page1.ok, true)
  assertSchema(OUTPUT_SCHEMA, page1)
  assert.deepEqual(page1.items.map((i) => i.seq), [15, 14, 7])
  assert.equal(page1.order, 'desc')
  assert.equal(page1.hasMore, true)
  assert.equal(page1.nextSeq, 7)
  assert.equal(page1.cursorParam, 'beforeSeq')
  seen.push(...page1.items.map((i) => i.seq))
  let cursor = page1.nextSeq
  for (const expected of [[6, 5, 4], [3, 2, 1], [0]]) {
    const page = await def.execute({ action: 'view', workId: 'work-a', beforeSeq: cursor, limit: 3 }, execFor(session))
    assert.deepEqual(page.items.map((i) => i.seq), expected)
    seen.push(...page.items.map((i) => i.seq))
    if (page.hasMore) { assert.ok(Number.isInteger(page.nextSeq)); cursor = page.nextSeq }
    else assert.equal(page.nextSeq, undefined)
  }
  assert.ok(!seen.some((seq) => seq >= 8 && seq < 14), '全程没有 B 的 seq')
  assert.deepEqual([...seen].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 14, 15])
  // 工具调用条目带类型与标识
  const again = await def.execute({ action: 'view', workId: 'work-a', beforeSeq: 15, limit: 10 }, execFor(session))
  const callItem = again.items.find((i) => i.seq === 7)
  assert.equal(callItem.type, 'tool/call')
  assert.equal(callItem.toolName, 'slow_lookup')
  assert.equal(callItem.callId, 'call_late')
  assert.equal(again.items.find((i) => i.seq === 6).type, 'assistant/message')
  // asc + afterSeq
  const asc1 = await def.execute({ action: 'view', workId: 'work-a', order: 'asc', limit: 2 }, execFor(session))
  assert.deepEqual(asc1.items.map((i) => i.seq), [0, 1])
  assert.equal(asc1.cursorParam, 'afterSeq')
  assert.equal(asc1.hasMore, true)
  const asc2 = await def.execute({ action: 'view', workId: 'work-a', order: 'asc', afterSeq: asc1.nextSeq, limit: 2 }, execFor(session))
  assert.deepEqual(asc2.items.map((i) => i.seq), [2, 3])
  // 默认工作 = 最后事件所在段的工作（A）
  const implicit = await def.execute({ action: 'view' }, execFor(session))
  assert.equal(implicit.workId, 'work-a')
  assert.ok(!implicit.items.some((i) => [8, 9, 10, 11, 12, 13].includes(i.seq)))
  // 极长原文：列表项截断并标长度，单条全文可取
  const longText = '前缀-' + '长'.repeat(9000) + '-后缀' + PHRASE
  const longEv = appendUser(session, longText) // seq 16，A 开放段
  const list = await def.execute({ action: 'view', workId: 'work-a', limit: 1 }, execFor(session))
  const clipped = list.items[0]
  assert.equal(clipped.seq, longEv.seq)
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.textLength, longText.length)
  assert.ok(clipped.text.length <= 8000)
  const whole = await def.execute({ action: 'view', workId: 'work-a', seq: longEv.seq }, execFor(session))
  assert.equal(whole.items[0].truncated, undefined)
  assert.equal(whole.items[0].text, longText)
})

test('ops：在途调用与迟到回执按调用时的工作归属；按 workId 过滤；扫描分批读宿主', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  appendAssistantCall(session, [{ id: 'call_open', name: 'long_work' }], '发起一个慢调用') // 16，A 段
  const openCall = appendToolCall(session, 'call_open', 'long_work') // 17，A 段
  const ranges = []
  const original = session.readEvents.bind(session)
  session.readEvents = async (from, to) => { ranges.push([from, to]); return original(from, to) }
  const all = await def.execute({ action: 'ops' }, execFor(session))
  assert.equal(all.ok, true)
  assertSchema(OUTPUT_SCHEMA, all)
  assert.ok(ranges.length > 0, 'ops 应分批读宿主日志')
  for (const [from, to] of ranges) { assert.ok(to - from <= 64, '单批不超过 64 条'); assert.ok(to - from > 1, `不应逐事件读（${from},${to}）`) }
  const covered = new Set()
  for (const [from, to] of ranges) for (let seq = from; seq < to; seq++) covered.add(seq)
  assert.equal(covered.size, session.seq, 'ops 覆盖了整段日志')
  assert.deepEqual(all.inFlight.map((op) => op.callId), ['call_open'])
  assert.equal(all.inFlight[0].workId, 'work-a')
  assert.equal(all.inFlight[0].callSeq, openCall.seq)
  assert.equal(all.inFlight[0].kind, 'native')
  assert.equal(all.lateReceipts.length, 1)
  const late = all.lateReceipts[0]
  assert.equal(late.callId, 'call_late')
  assert.equal(late.callSeq, 7)
  assert.equal(late.resultSeq, 12)
  assert.equal(late.callWorkId, 'work-a')
  assert.equal(late.resultWorkId, 'work-b')
  assert.equal(late.attributedWorkId, 'work-a', '迟到回执归属发起调用时的工作')
  assert.equal(all.pendingResets.length, 0)
  const onlyA = await def.execute({ action: 'ops', workId: 'work-a' }, execFor(session))
  assert.deepEqual(onlyA.inFlight.map((op) => op.callId), ['call_open'])
  assert.deepEqual(onlyA.lateReceipts.map((op) => op.callId), ['call_late'])
  const onlyB = await def.execute({ action: 'ops', workId: 'work-b' }, execFor(session))
  assert.deepEqual(onlyB.inFlight, [], 'B 没有在途调用')
  assert.deepEqual(onlyB.lateReceipts, [], 'call_late 归属 A，不出现在 B 的迟到回执里')
  const rendered = def.output.render({ action: 'ops' }, all)[0].text
  assert.ok(rendered.includes('call_late'))
  assert.ok(rendered.includes('call_open'))
  const viaHelper = await def.helpers.ops(session, 'work-a')
  assert.deepEqual(viaHelper.lateReceipts.map((op) => op.callId), ['call_late'])
})

test('重置后回看仍能查旧记录（visible=false），首注与后续指令 visible=true', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const resets = []
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: (sid, info) => resets.push(info) })
  const assistant = appendAssistantCall(session, [{ id: 'call_reset', name: 'mnemos_context' }], '准备重置') // 16
  const call = appendToolCall(session, 'call_reset', 'mnemos_context') // 17
  const result = await def.execute({ action: 'reset', note: `首注：切入干净上下文后继续查${PHRASE}` }, { callId: 'call_reset', rootCallId: 'call_reset', agent: { session } })
  assert.equal(result.ok, true)
  assert.equal(result.workId, 'work-a')
  const toolResult = appendToolResult(session, 'call_reset', '重置已排入', call.seq) // 18
  await def.helpers.settle(session)
  await new Promise((resolve) => setImmediate(resolve))
  await def.helpers.settle(session)
  const noteEvent = session.events.find((ev) => ev?.type === 'user/message' && ev.data?.source?.kind === 'mnemos-work-reset')
  assert.ok(noteEvent)
  assert.equal(noteEvent.seq, 19)
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq])
  assert.equal(noteEvent.surfaceOp.startSeq, 1)
  assert.equal(noteEvent.surfaceOp.endSeq, toolResult.seq)
  assert.ok(noteEvent.sourceEventSeqs.includes(assistant.seq))
  assert.ok(noteEvent.sourceEventSeqs.includes(8), '会话级重置也遮住 B 段的可见消息')
  assert.equal(resets.length, 1)
  // 旧记录仍可回看：A 的旧原话与 B 的旧消息都 visible=false
  const oldA = await def.execute({ action: 'view', workId: 'work-a', seq: 1 }, execFor(session))
  assert.equal(oldA.ok, true)
  assert.equal(oldA.items[0].text, ORIGINAL)
  assert.equal(oldA.items[0].visible, false)
  const oldB = await def.execute({ action: 'view', workId: 'work-b', seq: 8 }, execFor(session))
  assert.equal(oldB.items[0].visible, false)
  // 检索仍能命中旧原话（且初始原话仍 rank0），标已遮蔽；首注也可被检索到
  const found = await def.execute({ action: 'search', workId: 'work-a', query: PHRASE }, execFor(session))
  assert.equal(found.matches[0].seq, 1)
  assert.equal(found.matches[0].visible, false)
  const noteMatch = found.matches.find((m) => m.reset === true)
  assert.ok(noteMatch, '首注是可回看条目并带 reset 标记')
  assert.equal(noteMatch.visible, true)
  assert.equal(noteMatch.seq, noteEvent.seq)
  // 旧调用仍是原始事实
  const ops = await def.execute({ action: 'ops' }, execFor(session))
  assert.ok(ops.lateReceipts.some((op) => op.callId === 'call_late'))
  // 后续新指令 visible=true 且不被遮
  const fresh = appendUser(session, '重置后的新指令')
  await new Promise((resolve) => setImmediate(resolve))
  await def.helpers.settle(session)
  assert.deepEqual(session.surface.nodes, [0, noteEvent.seq, fresh.seq])
  const freshView = await def.execute({ action: 'view', workId: 'work-a', seq: fresh.seq }, execFor(session))
  assert.equal(freshView.items[0].visible, true)
  const freshMatch = await def.execute({ action: 'search', workId: 'work-a', query: '重置后的新指令' }, execFor(session))
  assert.equal(freshMatch.matches[0].visible, true)
})

test('不缓存日志：宿主原文变了，下一次回看/检索立刻读到新内容', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  const before = await def.execute({ action: 'view', workId: 'work-a', seq: 1 }, execFor(session))
  assert.equal(before.items[0].text, ORIGINAL)
  const beforeSearch = await def.execute({ action: 'search', workId: 'work-a', query: PHRASE }, execFor(session))
  assert.equal(beforeSearch.matches[0].seq, 1)
  // 宿主侧改写该事件原文
  session.events[1].data.content[0].text = '宿主侧新文本：不再包含那个词'
  const after = await def.execute({ action: 'view', workId: 'work-a', seq: 1 }, execFor(session))
  assert.equal(after.items[0].text, '宿主侧新文本：不再包含那个词')
  const afterSearch = await def.execute({ action: 'search', workId: 'work-a', query: PHRASE }, execFor(session))
  assert.ok(!afterSearch.matches.some((m) => m.seq === 1), '检索也按宿主当前原文，不用旧缓存')
})

test('参数与失败路径：未知字段、越界、空查询、无工作、无会话、空/超长首注', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  const bad = async (args, code, exec = execFor(session)) => {
    const out = await def.execute(args, exec)
    assert.equal(out.ok, false, JSON.stringify(args))
    assert.equal(out.code, code, `${JSON.stringify(args)} → ${out.code}`)
    assertSchema(OUTPUT_SCHEMA, out)
    const rendered = def.output.render(args, out)
    assert.ok(rendered[0].text.includes(code))
  }
  await bad({ action: 'nope' }, 'INVALID_ARGS')
  await bad({ action: 'view', bogus: 1 }, 'INVALID_ARGS')
  await bad({ action: 'view', limit: 0 }, 'INVALID_ARGS')
  await bad({ action: 'view', limit: 51 }, 'INVALID_ARGS')
  await bad({ action: 'view', order: 'up' }, 'INVALID_ARGS')
  await bad({ action: 'view', seq: -1 }, 'INVALID_ARGS')
  await bad({ action: 'view', seq: 1, beforeSeq: 3 }, 'INVALID_ARGS')
  await bad({ action: 'view', afterSeq: 5, beforeSeq: 5 }, 'INVALID_ARGS')
  await bad({ action: 'view', workId: 7 }, 'INVALID_ARGS')
  await bad({ action: 'search', query: '' }, 'INVALID_ARGS')
  await bad({ action: 'search', query: 'x', limit: 31 }, 'INVALID_ARGS')
  await bad({ action: 'search', query: 'x'.repeat(201) }, 'INVALID_ARGS')
  await bad({ action: 'ops', workId: '' }, 'INVALID_ARGS')
  await bad({ action: 'reset', note: '  ' }, 'INVALID_ARGS')
  await bad({ action: 'reset', note: 'x'.repeat(8001) }, 'NOTE_TOO_LONG')
  await bad({ action: 'reset', note: 'ok', workId: '' }, 'INVALID_ARGS')
  await bad({ action: 'view', seq: 9999 }, 'NOT_FOUND')
  await bad({ action: 'view', workId: 'work-b', seq: 1 }, 'NOT_FOUND')
  await bad({ action: 'view' }, 'NO_SESSION', { agent: {} })
  await bad(null, 'INVALID_ARGS')
  // 没有 work 注入：view/search 明确报 NO_WORK；ops 仍可用（归属未知）
  appendAssistantCall(session, [{ id: 'call_open', name: 'long_work' }], '慢调用')
  const open = appendToolCall(session, 'call_open', 'long_work')
  const bare = createWorkContext({ ctx: createFakeCtx(createHub()), work: null, journalDir: dir, onReset: () => {} })
  const noWork = await bare.execute({ action: 'view' }, execFor(session))
  assert.equal(noWork.ok, false)
  assert.equal(noWork.code, 'NO_WORK')
  const noWorkSearch = await bare.execute({ action: 'search', query: PHRASE }, execFor(session))
  assert.equal(noWorkSearch.ok, false)
  assert.equal(noWorkSearch.code, 'NO_WORK')
  const opsNoWork = await bare.execute({ action: 'ops' }, execFor(session))
  assert.equal(opsNoWork.ok, true)
  assert.ok(opsNoWork.inFlight.some((op) => op.callId === 'call_open' && op.callSeq === open.seq))
  assert.equal(opsNoWork.inFlight.find((op) => op.callId === 'call_open').workId, undefined)
  assertSchema(OUTPUT_SCHEMA, opsNoWork)
})

test('渲染：view/search/ops 输出含原文与 seq，检索按命中序显示', async (t) => {
  const dir = await tempDir(t)
  const { hub, session, work } = buildABA()
  const ctx = createFakeCtx(hub)
  const def = createWorkContext({ ctx, work, journalDir: dir, onReset: () => {} })
  const view = await def.execute({ action: 'view', workId: 'work-a', limit: 2 }, execFor(session))
  const viewText = def.output.render({ action: 'view' }, view)[0].text
  assert.ok(viewText.includes('原始记录'))
  assert.ok(viewText.includes('seq 15'))
  assert.ok(viewText.includes(PHRASE))
  const search = await def.execute({ action: 'search', workId: 'work-b', query: PHRASE, limit: 2 }, execFor(session))
  const searchText = def.output.render({ action: 'search' }, search)[0].text
  assert.ok(searchText.includes('命中 3 条事件（显示 2 条'))
  assert.ok(searchText.includes('seq 8'))
  assert.ok(searchText.includes('seq 9'))
  assert.ok(!searchText.includes('seq 11'), 'limit=2 时不显示第三条')
})

test('账本路径以完整 dataFile 为基准：同目录不同库分开；同库稳定', async (t) => {
  const dir = await tempDir(t)
  const a = resolveJournalDir({ store: { dataFile: join(dir, 'memory.json') } })
  const b = resolveJournalDir({ store: { dataFile: join(dir, 'other.json') } })
  const aAgain = resolveJournalDir({ store: { dataFile: join(dir, 'memory.json') } })
  assert.equal(dirname(a), dirname(b))
  assert.notEqual(a, b, '同目录不同 dataFile 必须分开')
  assert.equal(a, aAgain)
  assert.equal(dirname(dirname(a)), dir, '落在 dataFile 同目录的 work-context/<hash> 下')
  assert.equal(resolveJournalDir({ store: {} }), null)
  assert.equal(resolveJournalDir({ store: {}, journalDir: join(dir, 'custom') }), join(dir, 'custom'))
})
