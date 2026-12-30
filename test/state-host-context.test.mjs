import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHost, echoTool, textOf } from '../dev-lab/host-harness.mjs'
import { createWorkContext } from '../src/work-context.js'
import { createSessionFixtures, tempDataDir } from './state-host-support.mjs'

function makeWork(assign, segmentsByWork) {
  return {
    at(_sessionId, seq) { const workId = assign(seq); return workId ? { workId } : null },
    async current(_sessionId, seq) { const workId = assign(seq); return workId ? { ok: true, workId } : { ok: false } },
    segments(_sessionId, workId) { return segmentsByWork ? segmentsByWork(workId) : [{ start: 0, end: null }] },
  }
}

function execFor(agent, { callId = 'call_1', rootCallId = callId, name = 'mnemos_context', args = {} } = {}) {
  return {
    callId, rootCallId, name, arguments: JSON.stringify(args), agent,
    signal: new AbortController().signal, token: Symbol('fixture-token'), host: undefined,
    deferContext() {}, concludeTurn() {},
  }
}

function journalCount(tool) {
  const dir = tool.helpers.journalDir
  if (!dir || !fs.existsSync(dir)) return 0
  return fs.readdirSync(dir).filter(name => name.endsWith('.json')).length
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for ' + label)
}

test('reset lands after the tool result, replaces model history with the note, keeps raw events, and keeps later instructions', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const journalDir = path.join(tmp, 'journal')
  const resets = []
  const work = makeWork(() => 'A')
  const tool = createWorkContext({
    ctx: host.ctx,
    store: { dataFile: path.join(tmp, 'memory.json') },
    work,
    journalDir,
    onReset: async (...args) => { resets.push(args) },
  })
  host.registerTool(tool)
  const { session } = await host.newSession('sess-context-a')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1)
  f.stepStart(1, 0)
  const user = f.user('A 原话：去查那条未摘录的线索 alpha-42')
  const assistant = f.assistant(1, 0, { text: 'reset now', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const args = { action: 'reset', note: 'RESUME: continue alpha-42 check' }
  const pending = await tool.execute(args, execFor(agent, { callId: 'call_1', args }))
  assert.equal(pending.ok, true)
  assert.equal(pending.action, 'reset')
  assert.equal(pending.status, 'pending')
  assert.equal(pending.sessionId, session.id)
  assert.equal(pending.workId, 'A')
  assert.equal(pending.durable, true)
  assert.match(pending.resetId, /^[0-9a-f-]{36}$/)
  // A pending reset changes nothing before its tool result is committed.
  assert.deepEqual(session.surface.nodes, [system.seq, user.seq, assistant.seq])
  assert.equal(journalCount(tool), 1)
  const pendingOnDisk = await tool.helpers.pending(session.id)
  assert.equal(pendingOnDisk.resetId, pending.resetId)
  const result = f.toolResult(1, 0, 'call_1', { text: 'reset queued', callSeq: call.seq })
  const settled = await tool.helpers.settle(session)
  assert.equal(settled.ok, true)
  f.stepEnd(1, 0)
  f.turnEnd(1)
  const markerSeq = session.surface.nodes[1]
  assert.deepEqual(session.surface.nodes, [system.seq, markerSeq])
  const raw = await session.readEvents(0, session.seq)
  const marker = raw.find(event => event.seq === markerSeq)
  assert.equal(marker.type, 'user/message')
  assert.equal(marker.data.source.kind, 'mnemos-work-reset')
  assert.equal(marker.data.source.resetId, pending.resetId)
  assert.equal(marker.data.source.workId, 'A')
  assert.equal(marker.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + args.note)
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: user.seq, endSeq: result.seq })
  assert.deepEqual(marker.sourceEventSeqs, [user.seq, assistant.seq, result.seq])
  // Raw originals stay in the immutable log.
  assert.ok(raw.some(event => event.seq === user.seq && event.type === 'user/message' && event.data.content[0].text.includes('alpha-42')))
  assert.ok(raw.some(event => event.seq === assistant.seq && event.type === 'assistant/message'))
  assert.ok(raw.some(event => event.seq === call.seq && event.type === 'tool/call'))
  assert.ok(raw.some(event => event.seq === result.seq && event.type === 'tool/result'))
  assert.equal(resets.length, 1)
  assert.equal(resets[0][0], session.id)
  assert.deepEqual({ resetId: resets[0][1].resetId, seq: resets[0][1].seq, surfaceNoteSeq: resets[0][1].surfaceNoteSeq, workId: resets[0][1].workId }, { resetId: pending.resetId, seq: markerSeq, surfaceNoteSeq: markerSeq, workId: 'A' })
  assert.equal(await tool.helpers.pending(session.id), null)
  assert.equal(journalCount(tool), 0)
  let derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user'])
  assert.equal(textOf(derived[1].content), "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + args.note)
  // A later user instruction is appended after the replacement and remains visible.
  const follow = f.user('follow-up after reset')
  assert.deepEqual(session.surface.nodes, [system.seq, markerSeq, follow.seq])
  derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user', 'user'])
  assert.equal(textOf(derived[1].content), "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + args.note)
  assert.equal(textOf(derived[2].content), 'follow-up after reset')
  // The old line can still be found and read from the raw log via the context tool.
  const search = await tool.execute({ action: 'search', query: 'alpha-42' }, execFor(agent, { callId: 'search-1' }))
  assert.equal(search.ok, true)
  const oldHit = search.matches.find(match => match.seq === user.seq)
  assert.ok(oldHit, 'raw user message must still be searchable')
  assert.equal(oldHit.visible, false)
  const view = await tool.execute({ action: 'view', seq: user.seq }, execFor(agent, { callId: 'view-1' }))
  assert.equal(view.ok, true)
  assert.equal(view.items[0].visible, false)
  assert.match(view.items[0].text, /alpha-42/)
})

test('two tool calls in one assistant step: the first result cannot cut; the cut waits for the second result', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const resets = []
  const tool = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir: path.join(tmp, 'journal'),
    onReset: async (...args) => { resets.push(args) },
  })
  host.registerTool(tool)
  const { session } = await host.newSession('sess-context-b')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1)
  f.stepStart(1, 0)
  const user = f.user('please reset and then do the other thing')
  const assistant = f.assistant(1, 0, { text: 'two calls', calls: [
    { id: 'call_1', name: 'mnemos_context', arguments: '{}' },
    { id: 'call_2', name: 'mnemos_other', arguments: '{}' },
  ] })
  const call1 = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const call2 = f.toolCall(1, 0, { id: 'call_2', name: 'mnemos_other', arguments: '{}' })
  const args = { action: 'reset', note: 'PAIR BALANCE NOTE' }
  const pending = await tool.execute(args, execFor(agent, { callId: 'call_1', args }))
  assert.equal(pending.ok, true)
  const result1 = f.toolResult(1, 0, 'call_1', { text: 'reset queued', callSeq: call1.seq })
  const settle1 = await tool.helpers.settle(session)
  assert.equal(settle1.ok, true)
  assert.equal(settle1.applied, false)
  assert.equal(settle1.reason, 'WAITING_BALANCE')
  assert.deepEqual(session.surface.nodes, [system.seq, user.seq, assistant.seq, result1.seq])
  assert.ok(await tool.helpers.pending(session.id), 'pending reset must survive an unbalanced step')
  assert.equal(resets.length, 0)
  const result2 = f.toolResult(1, 0, 'call_2', { text: 'other done', callSeq: call2.seq })
  await tool.helpers.settle(session) // the session/event microtask may already have applied it; verify by outcome
  assert.equal(await tool.helpers.pending(session.id), null)
  const markerSeq = session.surface.nodes[1]
  assert.deepEqual(session.surface.nodes, [system.seq, markerSeq])
  const raw = await session.readEvents(0, session.seq)
  const marker = raw.find(event => event.seq === markerSeq)
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: user.seq, endSeq: result2.seq })
  assert.deepEqual(marker.sourceEventSeqs, [user.seq, assistant.seq, result1.seq, result2.seq])
  assert.equal(resets.length, 1)
})

test('real PTC nested dispatch anchors at tool/ptc-dispatch-start and cuts after the parent run_code result', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const resets = []
  const tool = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir: path.join(tmp, 'journal'),
    onReset: async (...args) => { resets.push(args) },
  })
  host.registerTool(tool)
  await host.mountPtc()
  const { session } = await host.newSession('sess-context-ptc')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1)
  f.stepStart(1, 0)
  const user = f.user('ptc context before reset')
  const assistant = f.assistant(1, 0, { text: 'program', calls: [{ id: 'call_p', name: 'run_code', arguments: '{}' }] })
  const rootCall = f.toolCall(1, 0, { id: 'call_p', name: 'run_code', arguments: '{}' })
  const { step } = await host.assemble({ session, agent })
  const batch = await host.runCode({
    agent, step, callId: 'call_p',
    code: "const r = await tools.mnemos_context({ action: 'reset', note: 'PTC RESUME NOTE' }); inspect(r);",
  })
  const runResult = batch.results[0].result
  assert.equal(runResult.isError, false, runResult.isError ? runResult.error.message : '')
  assert.match(textOf(runResult.content), /pending/)
  const rawBefore = await session.readEvents(0, session.seq)
  const start = rawBefore.find(event => event.type === 'tool/ptc-dispatch-start' && event.data.subCallId === 'call_p:ptc:1')
  assert.ok(start, 'real PTC dispatch start event must exist')
  assert.equal(start.data.parentCallId, 'call_p')
  assert.equal(start.data.rootCallId, 'call_p')
  assert.equal(start.data.name, 'mnemos_context')
  const dispatchDone = rawBefore.find(event => event.type === 'tool/ptc-dispatch' && event.data.subCallId === 'call_p:ptc:1')
  assert.ok(dispatchDone, 'real PTC dispatch result event must exist')
  assert.ok(await tool.helpers.pending(session.id), 'nested reset must wait for the parent tool result')
  assert.deepEqual(session.surface.nodes, [system.seq, user.seq, assistant.seq])
  // The outer batch did not log its root result (no log step in this fixture); append the real outer result now.
  const parentResult = f.toolResult(1, 0, 'call_p', { text: 'run_code completed', callSeq: rootCall.seq })
  await tool.helpers.settle(session) // the queued session/event settle may win; verify the committed outcome
  assert.equal(await tool.helpers.pending(session.id), null)
  const markerSeq = session.surface.nodes[1]
  assert.deepEqual(session.surface.nodes, [system.seq, markerSeq])
  const raw = await session.readEvents(0, session.seq)
  const marker = raw.find(event => event.seq === markerSeq)
  assert.equal(marker.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'PTC RESUME NOTE')
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: user.seq, endSeq: parentResult.seq })
  assert.deepEqual(marker.sourceEventSeqs, [user.seq, assistant.seq, parentResult.seq])
  assert.equal(resets.length, 1)
})

test('interrupted pending reset recovers on a new instance once its tool result arrives', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const journalDir = path.join(tmp, 'journal')
  const resets = []
  const options = {
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir,
    onReset: async (...args) => { resets.push(args) },
  }
  const tool1 = createWorkContext(options)
  const unregister1 = host.registerTool(tool1)
  const { session } = await host.newSession('sess-context-recover')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1)
  f.stepStart(1, 0)
  const user = f.user('before crash')
  const assistant = f.assistant(1, 0, { text: 'reset', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const args = { action: 'reset', note: 'RECOVERED NOTE' }
  const pending = await tool1.execute(args, execFor(agent, { callId: 'call_1', args }))
  assert.equal(pending.ok, true)
  tool1.dispose() // simulate unloading the plugin while the reset is pending
  unregister1()
  assert.equal(journalCount(tool1), 1)
  const tool2 = createWorkContext(options)
  host.registerTool(tool2)
  const loaded = await tool2.helpers.pending(session.id)
  assert.equal(loaded.resetId, pending.resetId)
  const result = f.toolResult(1, 0, 'call_1', { text: 'reset queued', callSeq: call.seq })
  const settled = await tool2.helpers.settle(session)
  assert.equal(settled.ok, true)
  const markerSeq = session.surface.nodes[1]
  assert.deepEqual(session.surface.nodes, [system.seq, markerSeq])
  const raw = await session.readEvents(0, session.seq)
  const marker = raw.find(event => event.seq === markerSeq)
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: user.seq, endSeq: result.seq })
  assert.equal(resets.length, 1)
  assert.equal(resets[0][1].resetId, pending.resetId)
  assert.equal(journalCount(tool2), 0)
  assert.equal(await tool2.helpers.pending(session.id), null)
})

test('a reset marker already in the log is not applied twice when a new instance finds the leftover journal', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const journalDir = path.join(tmp, 'journal')
  const resets = []
  const options = {
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir,
    onReset: async (...args) => { resets.push(args) },
  }
  const tool1 = createWorkContext(options)
  const unregister1 = host.registerTool(tool1)
  const { session } = await host.newSession('sess-context-marker')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1)
  f.stepStart(1, 0)
  const user = f.user('before crash after replace')
  const assistant = f.assistant(1, 0, { text: 'reset', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const args = { action: 'reset', note: 'CRASHED NOTE' }
  const pending = await tool1.execute(args, execFor(agent, { callId: 'call_1', args }))
  assert.equal(pending.ok, true)
  const result = f.toolResult(1, 0, 'call_1', { text: 'reset queued', callSeq: call.seq })
  tool1.dispose() // the queued microtask sees a disposed instance and must not settle
  unregister1()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(session.surface.nodes, [system.seq, user.seq, assistant.seq, result.seq])
  assert.equal(journalCount(tool1), 1)
  // Simulate the state after the marker was committed but before onReset/journal cleanup finished.
  const markerMessage = host.llm.createUserMessage({
    content: [{ type: 'text', text: 'CRASHED NOTE' }],
    source: { kind: 'mnemos-work-reset', resetId: pending.resetId, workId: 'A' },
  })
  const marker = session.append('user/message', markerMessage, {
    surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: result.seq },
    sourceEventSeqs: [user.seq, assistant.seq, result.seq],
  })
  const tool2 = createWorkContext(options)
  host.registerTool(tool2)
  await tool2.helpers.settle(session)
  await waitFor(() => resets.length === 1, 'recovered onReset call')
  assert.equal(resets[0][1].recovered, true)
  assert.equal(resets[0][1].seq, marker.seq)
  const raw = await session.readEvents(0, session.seq)
  const markers = raw.filter(event => event.type === 'user/message' && event.data.source?.kind === 'mnemos-work-reset')
  assert.equal(markers.length, 1, 'marker must not be duplicated')
  assert.deepEqual(session.surface.nodes, [system.seq, marker.seq])
  assert.equal(journalCount(tool2), 0)
})

test('A -> B -> A segments isolate search by work, while ops attributes late receipts to the calling work', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const { session } = await host.newSession('sess-context-abab')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  f.system('SYSTEM HEAD')
  f.turnStart(1); f.stepStart(1, 0)
  const aStart = f.user('A-start unique-alpha 苹果')
  const partial = f.user('earlier partial A-again 苹果 trailer')
  const aAssistant = f.assistant(1, 0, { text: 'calling late tool', calls: [{ id: 'call_late', name: 'mnemos_other', arguments: '{}' }] })
  const aCall = f.toolCall(1, 0, { id: 'call_late', name: 'mnemos_other', arguments: '{}' })
  f.stepEnd(1, 0); f.turnEnd(1)
  f.turnStart(2); f.stepStart(2, 0)
  const bUser = f.user('B 同词 苹果')
  const sB = bUser.seq
  let sA2 = Infinity
  const work = {
    at(_sessionId, seq) {
      if (seq < sB) return { workId: 'A' }
      if (seq < sA2) return { workId: 'B' }
      return { workId: 'A' }
    },
    async current(sessionId, seq) { return { ok: true, workId: this.at(sessionId, seq).workId } },
    segments(_sessionId, workId) {
      if (workId === 'A') return [{ start: 0, end: sB }, { start: Number.isFinite(sA2) ? sA2 : bUser.seq + 10, end: null }]
      if (workId === 'B') return [{ start: sB, end: sA2 }]
      return []
    },
  }
  const tool = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work, journalDir: path.join(tmp, 'journal'), onReset: async () => {},
  })
  host.registerTool(tool)
  // Tool call from A is still in flight when B starts.
  const opsInFlight = await tool.execute({ action: 'ops' }, execFor(agent, { callId: 'ops-1' }))
  assert.equal(opsInFlight.ok, true)
  assert.ok(opsInFlight.inFlight.some(item => item.callId === 'call_late' && item.kind === 'native' && item.workId === 'A'), JSON.stringify(opsInFlight.inFlight))
  // The receipt lands during B.
  const lateResult = f.toolResult(2, 0, 'call_late', { text: 'late receipt from A', callSeq: aCall.seq })
  const opsLate = await tool.execute({ action: 'ops' }, execFor(agent, { callId: 'ops-2' }))
  assert.equal(opsLate.ok, true)
  assert.equal(opsLate.inFlight.some(item => item.callId === 'call_late'), false)
  const late = opsLate.lateReceipts.find(item => item.callId === 'call_late')
  assert.ok(late, JSON.stringify(opsLate.lateReceipts))
  assert.equal(late.callWorkId, 'A')
  assert.equal(late.resultWorkId, 'B')
  assert.equal(late.attributedWorkId, 'A')
  assert.equal(late.resultSeq, lateResult.seq)
  // B holds the same word; A's search must not mix B's copy, and B's search must not see A's.
  const searchA1 = await tool.execute({ action: 'search', workId: 'A', query: '苹果' }, execFor(agent, { callId: 'search-a1' }))
  assert.equal(searchA1.ok, true)
  assert.ok(searchA1.matches.some(match => match.seq === aStart.seq))
  assert.equal(searchA1.matches.some(match => match.seq === bUser.seq), false)
  const searchB = await tool.execute({ action: 'search', workId: 'B', query: '苹果' }, execFor(agent, { callId: 'search-b' }))
  assert.equal(searchB.ok, true)
  assert.deepEqual(searchB.matches.map(match => match.seq), [bUser.seq])
  const viewB = await tool.execute({ action: 'view', workId: 'B', order: 'asc' }, execFor(agent, { callId: 'view-b' }))
  assert.equal(viewB.ok, true)
  assert.equal(Object.hasOwn(viewB, 'available'), false)
  assert.ok(viewB.items.every(item => item.seq >= sB && item.seq < sA2), JSON.stringify(viewB.items.map(item => item.seq)))
  // A resumes: the same word in A2 belongs to A again, still not to B's copy.
  f.stepEnd(2, 0); f.turnEnd(2)
  f.turnStart(3); f.stepStart(3, 0)
  const aAgain = f.user('A-again 苹果')
  sA2 = aAgain.seq
  f.stepEnd(3, 0); f.turnEnd(3)
  const searchA2 = await tool.execute({ action: 'search', workId: 'A', query: '苹果' }, execFor(agent, { callId: 'search-a2' }))
  assert.equal(searchA2.ok, true)
  const seqs = searchA2.matches.map(match => match.seq)
  assert.ok(seqs.includes(aStart.seq))
  assert.ok(seqs.includes(aAgain.seq))
  assert.equal(seqs.includes(bUser.seq), false)
  // Exact whole-event hits rank before substring hits, while available counts all hits.
  const exactSearch = await tool.execute({ action: 'search', workId: 'A', query: 'A-again 苹果' }, execFor(agent, { callId: 'search-exact' }))
  assert.equal(exactSearch.ok, true)
  assert.equal(exactSearch.matches[0].seq, aAgain.seq)
  assert.equal(exactSearch.matches[0].exact, true)
  assert.ok(exactSearch.matches.some(match => match.seq === partial.seq && match.exact !== true))
  assert.ok(exactSearch.available >= 2)
  const original = await tool.execute({ action: 'search', workId: 'A', query: 'unique-alpha' }, execFor(agent, { callId: 'search-orig' }))
  assert.equal(original.ok, true)
  assert.ok(original.matches.some(match => match.seq === aStart.seq), 'original A words remain recoverable after returning from B')
  const viewOriginal = await tool.execute({ action: 'view', workId: 'A', seq: aStart.seq }, execFor(agent, { callId: 'view-orig' }))
  assert.equal(viewOriginal.ok, true)
  assert.equal(viewOriginal.items[0].seq, aStart.seq)
  assert.match(viewOriginal.items[0].text, /unique-alpha 苹果/)
})

test('journal write failure refuses the reset; onReset throwing does not roll back a committed replace', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  // Simulated journal failure: journalDir is a regular file, so writing one of its children fails.
  const badJournal = path.join(tmp, 'journal-is-a-file')
  fs.writeFileSync(badJournal, 'not a directory')
  const work = makeWork(() => 'A')
  const failing = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work, journalDir: badJournal, onReset: async () => {},
  })
  host.registerTool(failing)
  const { session } = await host.newSession('sess-context-journal-fail')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1); f.stepStart(1, 0)
  const user = f.user('journal failure case')
  const assistant = f.assistant(1, 0, { text: 'reset', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const args = { action: 'reset', note: 'SHOULD NOT APPLY' }
  const refused = await failing.execute(args, execFor(agent, { callId: 'call_1', args }))
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'JOURNAL_WRITE_FAILED')
  assert.equal(await failing.helpers.pending(session.id), null)
  f.toolResult(1, 0, 'call_1', { text: 'failed', callSeq: call.seq })
  const settled = await failing.helpers.settle(session)
  assert.equal(settled.ok, true)
  assert.equal(session.surface.nodes.includes(system.seq), true)
  assert.equal(session.surface.nodes.some(seq => seq !== system.seq), true)
  assert.equal(session.deriveMessages().some(message => message.role === 'user'), true)

  // onReset throwing must not undo the committed replacement (no journal so the reset is memory-only).
  let throws = 0
  const host2 = await createHost()
  t.after(() => host2.dispose())
  const tool = createWorkContext({
    ctx: host2.ctx, store: {}, work: makeWork(() => 'A'), onReset: async () => { throws += 1; throw new Error('hook failed') },
  })
  host2.registerTool(tool)
  const { session: s2 } = await host2.newSession('sess-context-onreset-throw')
  const { agent: a2 } = await host2.newAgent(s2)
  const g = createSessionFixtures(host2, s2)
  const sys2 = g.system('SYSTEM HEAD')
  g.turnStart(1); g.stepStart(1, 0)
  const u2 = g.user('onReset throw case')
  g.assistant(1, 0, { text: 'reset', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const c2 = g.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const p2 = await tool.execute({ action: 'reset', note: 'COMMITTED DESPITE HOOK' }, execFor(a2, { callId: 'call_1' }))
  assert.equal(p2.ok, true)
  const r2 = g.toolResult(1, 0, 'call_1', { text: 'queued', callSeq: c2.seq })
  await tool.helpers.settle(s2) // either the microtask settle or this call applies it
  assert.equal(throws, 1)
  assert.equal(await tool.helpers.pending(s2.id), null)
  assert.equal(s2.surface.nodes.length, 2)
  assert.equal(s2.surface.nodes[0], sys2.seq)
  const raw2 = await s2.readEvents(0, s2.seq)
  const marker2 = raw2.find(event => event.seq === s2.surface.nodes[1])
  assert.equal(marker2.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'COMMITTED DESPITE HOOK')
  assert.deepEqual(marker2.surfaceOp, { op: 'replace', startSeq: u2.seq, endSeq: r2.seq })
})

test('reset workId argument must match the work at the call anchor (WORK_MISMATCH refuses the reset)', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const resets = []
  const journalDir = path.join(tmp, 'journal')
  const tool = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir,
    onReset: async (...args) => { resets.push(args) },
  })
  host.registerTool(tool)
  const { session } = await host.newSession('sess-context-work-mismatch')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1); f.stepStart(1, 0)
  const user = f.user('call happens in work A')
  const assistant = f.assistant(1, 0, { text: 'reset request', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const forged = await tool.execute({ action: 'reset', note: 'WRONG WORK NOTE', workId: 'B' }, execFor(agent, { callId: 'call_1' }))
  assert.equal(forged.ok, false)
  assert.equal(forged.code, 'WORK_MISMATCH')
  assert.equal(await tool.helpers.pending(session.id), null)
  assert.equal(journalCount(tool), 0)
  assert.deepEqual(session.surface.nodes, [system.seq, user.seq, assistant.seq])
  const accepted = await tool.execute({ action: 'reset', note: 'RIGHT WORK NOTE', workId: 'A' }, execFor(agent, { callId: 'call_1' }))
  assert.equal(accepted.ok, true)
  assert.equal(accepted.status, 'pending')
  assert.equal(accepted.workId, 'A')
  const result = f.toolResult(1, 0, 'call_1', { text: 'queued', callSeq: call.seq })
  await tool.helpers.settle(session)
  const markerSeq = session.surface.nodes[1]
  assert.deepEqual(session.surface.nodes, [system.seq, markerSeq])
  const raw = await session.readEvents(0, session.seq)
  const marker = raw.find(event => event.seq === markerSeq)
  assert.equal(marker.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'RIGHT WORK NOTE')
  assert.equal(marker.data.source.workId, 'A')
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: user.seq, endSeq: result.seq })
  assert.equal(resets.length, 1)
  assert.equal(resets[0][1].workId, 'A')
})

test('a user message inserted after the reset anchor and before pair closure is re-appended after the note, with a new id', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const resets = []
  const tool = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir: path.join(tmp, 'journal'),
    onReset: async (...args) => { resets.push(args) },
  })
  host.registerTool(tool)
  const { session } = await host.newSession('sess-context-preserve-user')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1); f.stepStart(1, 0)
  const oldUser = f.user('initial prompt that may be hidden')
  const assistant = f.assistant(1, 0, { text: 'two calls', calls: [
    { id: 'call_r', name: 'mnemos_context', arguments: '{}' },
    { id: 'call_o', name: 'mnemos_other', arguments: '{}' },
  ] })
  const callR = f.toolCall(1, 0, { id: 'call_r', name: 'mnemos_context', arguments: '{}' })
  const callO = f.toolCall(1, 0, { id: 'call_o', name: 'mnemos_other', arguments: '{}' })
  const args = { action: 'reset', note: 'NOTE BEFORE NEW INSTRUCTION' }
  const pending = await tool.execute(args, execFor(agent, { callId: 'call_r', args }))
  assert.equal(pending.ok, true)
  // A new user instruction arrives after the anchor but before both tool results have committed.
  const inserted = f.user('新用户指令：保留我')
  const resultR = f.toolResult(1, 0, 'call_r', { text: 'reset queued', callSeq: callR.seq })
  const first = await tool.helpers.settle(session)
  assert.equal(first.ok, true)
  assert.equal(first.applied, false)
  assert.equal(first.reason, 'WAITING_BALANCE')
  assert.ok(await tool.helpers.pending(session.id))
  assert.ok(session.surface.nodes.includes(inserted.seq))
  f.toolResult(1, 0, 'call_o', { text: 'other done', callSeq: callO.seq })
  await tool.helpers.settle(session)
  assert.equal(await tool.helpers.pending(session.id), null)
  assert.equal(session.surface.nodes.length, 3)
  const [headSeq, noteSeq, copySeq] = session.surface.nodes
  assert.equal(headSeq, system.seq)
  const raw = await session.readEvents(0, session.seq)
  const note = raw.find(event => event.seq === noteSeq)
  const copy = raw.find(event => event.seq === copySeq)
  assert.equal(note.type, 'user/message')
  assert.equal(note.data.source.kind, 'mnemos-work-reset')
  assert.equal(note.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + args.note)
  assert.equal(copy.type, 'user/message')
  assert.notEqual(copy.data.id, inserted.data.id, 'the preserved instruction must get a new message id')
  assert.equal(copy.data.content[0].text, '新用户指令：保留我')
  assert.equal(copy.data.source.kind, 'user')
  assert.equal(copy.surfaceOp, 'append')
  assert.ok(raw.some(event => event.seq === inserted.seq && event.type === 'user/message'))
  assert.ok(raw.some(event => event.seq === oldUser.seq && event.type === 'user/message'))
  const derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user', 'user'])
  assert.equal(textOf(derived[1].content), "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + args.note)
  assert.equal(textOf(derived[2].content), '新用户指令：保留我')
  assert.equal(resets.length, 1)
})

test('a shadowed dynamic system increment is rebuilt by the real systemPrompt service on the next assembly, while the note survives', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  host.registerTool(echoTool('lab_keep', { description: 'Resident control tool.' }))
  await host.mountPtc()
  const tool = createWorkContext({
    ctx: host.ctx, store: { dataFile: path.join(tmp, 'memory.json') },
    work: makeWork(() => 'A'), journalDir: path.join(tmp, 'journal'), onReset: async () => {},
  })
  host.registerTool(tool)
  const { session } = await host.newSession('sess-context-system-rebuild')
  const { agent } = await host.newAgent(session)
  const f = createSessionFixtures(host, session)
  // 1. Commit the real initial system prompt through the real systemPrompt service.
  const a0 = await host.assemble({ session, agent })
  const u0 = a0.assembly.systemUpdates(false)
  assert.ok(u0.length >= 1)
  for (const { message, intent } of u0) session.append('system/message', { turn: 0, step: 0, message }, intent)
  const headSeq = session.surface.nodes[0]
  assert.equal(session.surface.nodes.length, 1)
  // 2. Register a dynamic section and commit the real incremental system update.
  const removeSection = host.ctx.systemPrompt.section({
    name: 'lab:dynamic', order: 300, interpolate: false, text: 'DYNAMIC INCREMENT TEXT',
  })
  const a1 = await host.assemble({ session, agent })
  const u1 = a1.assembly.systemUpdates(false)
  assert.ok(u1.length >= 1)
  for (const { message, intent } of u1) session.append('system/message', { turn: 1, step: 0, message }, intent)
  assert.equal(session.surface.nodes.length, 2)
  const incrementSeq = session.surface.nodes[1]
  assert.match(session.deriveMessages().map(message => textOf(message.content)).join('\n'), /DYNAMIC INCREMENT TEXT/)
  // 3. Reset after the incremental system node exists.
  f.turnStart(1); f.stepStart(1, 0)
  const user = f.user('question before system-aware reset')
  const assistant = f.assistant(1, 0, { text: 'reset', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const pending = await tool.execute({ action: 'reset', note: 'SYSTEM-AWARE RESET NOTE' }, execFor(agent, { callId: 'call_1' }))
  assert.equal(pending.ok, true)
  const result = f.toolResult(1, 0, 'call_1', { text: 'queued', callSeq: call.seq })
  await tool.helpers.settle(session)
  assert.equal(await tool.helpers.pending(session.id), null)
  // Old head stays; the shadowed dynamic system node is replaced by note + an empty system/message rebuild trigger.
  assert.deepEqual(session.surface.nodes.slice(0, 2), [headSeq, session.surface.nodes[1]])
  assert.equal(session.surface.nodes.length, 3)
  const [stillHead, noteSeq, emptySysSeq] = session.surface.nodes
  assert.equal(stillHead, headSeq)
  const rawAfterReset = await session.readEvents(0, session.seq)
  const noteEvent = rawAfterReset.find(event => event.seq === noteSeq)
  const emptySys = rawAfterReset.find(event => event.seq === emptySysSeq)
  assert.equal(noteEvent.data.source.kind, 'mnemos-work-reset')
  assert.deepEqual(noteEvent.surfaceOp, { op: 'replace', startSeq: incrementSeq, endSeq: result.seq })
  assert.ok(noteEvent.sourceEventSeqs.includes(incrementSeq))
  assert.equal(emptySys.type, 'system/message')
  assert.equal(emptySys.data.message.content.length, 0)
  assert.equal(emptySys.data.message.source.sections, undefined)
  let derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user'])
  assert.equal(textOf(derived[1].content), "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'SYSTEM-AWARE RESET NOTE')
  assert.equal(derived.map(message => textOf(message.content)).join('\n').includes('DYNAMIC INCREMENT TEXT'), false)
  // 4. The next real assembly rebuilds the head through systemUpdates and the note remains.
  const a2 = await host.assemble({ session, agent })
  const u2 = a2.assembly.systemUpdates(false)
  assert.ok(u2.length >= 1, 'after the rebuild trigger, the real systemPrompt service must emit a full replacement')
  for (const { message, intent } of u2) session.append('system/message', { turn: 1, step: 0, message }, intent)
  const rebuiltSeq = session.surface.nodes[0]
  assert.equal(rebuiltSeq === headSeq, false)
  assert.deepEqual(session.surface.nodes.slice(1), [noteSeq, emptySysSeq])
  derived = session.deriveMessages()
  const systems = derived.filter(message => message.role === 'system')
  assert.equal(systems.length, 1, 'only the rebuilt system head is model-visible; the empty system node is not sent')
  const rebuiltText = textOf(systems[0].content)
  assert.match(rebuiltText, /DYNAMIC INCREMENT TEXT/)
  assert.match(rebuiltText, /Program-only SDK bindings:/)
  assert.ok(derived.some(message => message.role === 'user' && textOf(message.content) === "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'SYSTEM-AWARE RESET NOTE'))
  removeSection()
})
