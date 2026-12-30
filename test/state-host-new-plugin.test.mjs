import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHost, echoTool, textOf } from '../dev-lab/host-harness.mjs'
import {
  PROJECT_ROOT, applyMnemosPlugin, createSessionFixtures, sdkSection, sdkNames, splitSdk, tempDataDir,
} from './state-host-support.mjs'

const NEW_INDEX = path.join(process.env.MNEMOS_CANDIDATE_ROOT ?? PROJECT_ROOT, 'src', 'index.js')
const HIDDEN_BY_DEFAULT = [
  'mnemos_constitution', 'mnemos_curate', 'mnemos_maintenance_list', 'mnemos_heartbeat',
  'mnemos_heartbeat_toggle', 'mnemos_propose_skill', 'mnemos_skill',
  'mnemos_dormant', 'mnemos_delete',
  'mnemos_task_open', 'mnemos_task_update', 'mnemos_task_cite', 'mnemos_task_done', 'mnemos_task_close',
  'schedule_create', 'plugin_manager', 'subagent', 'list_agents', 'subagent_fork',
]
const RESIDENT_BY_DEFAULT = [
  'mnemos_task', 'mnemos_task_gate', 'mnemos_task_handoff', 'mnemos_agent', 'mnemos_work', 'mnemos_context',
  'mnemos_recall', 'mnemos_remember', 'mnemos_open', 'mnemos_pointer', 'mnemos_service', 'mnemos_deprecate',
  'mnemos_validate', 'mnemos_consolidate',
]

function resultText(result) { return result.isError ? result.error.message : textOf(result.content) }

test('new 1.9 plugin apply wires presentation into real PTC: low-frequency/alias blocks leave the SDK but stay registered and callable', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const hostCalls = []
  const fakeHostTools = [
    ['schedule_create', 'Create a scheduled task after explicit user authorization.'],
    ['plugin_manager', 'List, enable, install, remove plugins and bundles.'],
    ['subagent', 'Delegate a self-contained task to a fresh subagent.'],
    ['list_agents', 'List subagent names and status.'],
    ['subagent_fork', 'Fork a subagent from existing context.'],
  ]
  for (const [name, description] of fakeHostTools) {
    host.registerTool(echoTool(name, { description, onCall: (args) => hostCalls.push([name, args]) }))
  }
  await host.mountPtc()
  await applyMnemosPlugin(host, { indexPath: NEW_INDEX, dataFile: path.join(tmp, 'memory.json') })
  const { session } = await host.newSession('sess-host-new-plugin')
  const { agent } = await host.newAgent(session)
  const { assembly, step } = await host.assemble({ session, agent })
  const sdk = sdkSection(assembly).text
  const names = sdkNames(sdk)
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
  for (const name of RESIDENT_BY_DEFAULT) assert.ok(names.includes(name), `${name} must stay resident`)
  for (const name of HIDDEN_BY_DEFAULT) assert.equal(names.includes(name), false, `${name} must leave the resident SDK`)
  // The hook only changes presentation: every hidden mnemos tool is still registered in this scope.
  for (const name of HIDDEN_BY_DEFAULT.filter(n => n.startsWith('mnemos_'))) {
    assert.ok(host.ctx.tools.getRegistration(name, agent), `${name} must stay registered`)
  }
  const serviceDescription = host.ctx.tools.getRegistration('mnemos_service', agent).description
  assert.match(serviceDescription, /discover/)
  assert.match(serviceDescription, /describe/)
  assert.match(serviceDescription, /网关索引/)
  const serviceBlock = sdk.match(/Available `run_code` tool `mnemos_service`:[\s\S]*?```ts\n/)?.[0] ?? ''
  assert.match(serviceBlock, /discover/)

  // A hidden mnemos tool still executes through the same real run_code/binding path.
  const maintenance = await host.runCode({
    agent, step, callId: 'new-maintenance',
    code: 'const r = await tools.mnemos_maintenance_list({}); inspect(r);',
  })
  const maintenanceResult = maintenance.results[0].result
  assert.equal(maintenanceResult.isError, false, resultText(maintenanceResult))
  assert.match(resultText(maintenanceResult), /decay/)
  // A hidden host tool is still callable too.
  const scheduled = await host.runCode({
    agent, step, callId: 'new-schedule',
    code: "const r = await tools.schedule_create({ value: 'scheduled-through-new-plugin' }); inspect(r);",
  })
  assert.equal(scheduled.results[0].result.isError, false, resultText(scheduled.results[0].result))
  assert.deepEqual(hostCalls.at(-1), ['schedule_create', { value: 'scheduled-through-new-plugin' }])

  // The gateway index is resident in mnemos_service; discover/describe return live contracts and do not execute.
  const beforeLookup = hostCalls.length
  const lookup = await host.runCode({
    agent, step, callId: 'new-lookup',
    code: "const d = await tools.mnemos_service({ action: 'discover', query: '定时' }); inspect(d); const c = await tools.mnemos_service({ action: 'describe', tool: 'schedule_create' }); inspect(c);",
  })
  const lookupResult = lookup.results[0].result
  assert.equal(lookupResult.isError, false, resultText(lookupResult))
  const lookupText = resultText(lookupResult)
  assert.match(lookupText, /schedule_create/)
  assert.match(lookupText, /Create a scheduled task after explicit user authorization/)
  assert.equal(hostCalls.length, beforeLookup, 'discover/describe must not execute the described tool')

  // A real hidden mnemos tool contract is returned by describe, without running it.
  const contract = await host.runCode({
    agent, step, callId: 'new-describe-mnemos',
    code: "const c = await tools.mnemos_service({ action: 'describe', tool: 'mnemos_maintenance_list' }); inspect(c);",
  })
  const contractResult = contract.results[0].result
  assert.equal(contractResult.isError, false, resultText(contractResult))
  assert.match(resultText(contractResult), /mnemos_maintenance_list/)
})

function jsonLine(result) {
  const lines = textOf(result.content).split('\n').map(line => line.trim()).filter(Boolean)
  for (const line of lines) {
    if (!line.startsWith('{') && !line.startsWith('[')) continue
    try { return JSON.parse(line) } catch { /* inspect output may include prose lines */ }
  }
  throw new Error('no JSON inspect line in result: ' + textOf(result.content).slice(0, 500))
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for ' + label)
}

test('trimming reduces the same 1.9 SDK; hiding the gateway restores all other blocks', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  for (const name of ['schedule_create', 'plugin_manager', 'subagent', 'list_agents', 'subagent_fork']) {
    host.registerTool(echoTool(name, { description: name + ' purpose.' }))
  }
  await host.mountPtc()
  await applyMnemosPlugin(host, { indexPath: NEW_INDEX, dataFile: path.join(tmp, 'memory.json') })
  let rawSdk
  host.ctx.on('system-prompt/assemble', async (_a, _context, next) => {
    const result = await next()
    rawSdk = sdkSection(result).text
    return result
  })
  const { session } = await host.newSession('sess-host-size-compare')
  const normal = await host.newAgent(session, 'normal')
  const noGateway = await host.newAgent(session, 'no-gateway')
  const restrict = noGateway.agent.ctx.tools.restrict({ deny: ['mnemos_service'] })
  const trimmed = (await host.assemble({ session, agent: normal.agent })).assembly
  const before = rawSdk
  const untrimmed = (await host.assemble({ session, agent: noGateway.agent })).assembly
  const trimmedSdk = sdkSection(trimmed).text
  const untrimmedSdk = sdkSection(untrimmed).text
  const trimmedParsed = splitSdk(trimmedSdk)
  const untrimmedParsed = splitSdk(untrimmedSdk)
  const trimmedNames = trimmedParsed.blocks.map(block => block.name)
  const untrimmedNames = untrimmedParsed.blocks.map(block => block.name)
  assert.equal(trimmedNames.length, 14)
  assert.equal(untrimmedSdk, rawSdk, "without the gateway the SDK must stay intact")
  assert.ok(trimmedSdk.length < before.length)
  assert.ok(Buffer.byteLength(trimmedSdk) < Buffer.byteLength(before))
  assert.deepEqual(splitSdk(before).blocks.filter(b => b.name !== 'mnemos_service'), untrimmedParsed.blocks)
  assert.deepEqual(splitSdk(before).blocks.filter(b => !HIDDEN_BY_DEFAULT.includes(b.name)), trimmedParsed.blocks)
  for (const name of HIDDEN_BY_DEFAULT) {
    assert.equal(untrimmedNames.includes(name), true, `untrimmed control must declare ${name}`)
    assert.equal(trimmedNames.includes(name), false)
  }
  restrict()
})

test('merged mnemos_recall on temp data: search, session-scoped dormant, guarded delete confirmation, and real deletion', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  await host.mountPtc()
  await applyMnemosPlugin(host, { indexPath: NEW_INDEX, dataFile: path.join(tmp, 'memory.json') })
  const { session } = await host.newSession('sess-host-merged-s1')
  const { agent } = await host.newAgent(session)
  const { step } = await host.assemble({ session, agent })
  const firstCode = [
    "const w = await tools.mnemos_remember({ summary: 'lab-temp-memory', content: 'synthetic candidate for lab only', tags: ['lab','tmp'] });",
    "const id = w.value.id;",
    "const r0 = await tools.mnemos_recall({ query: 'lab-temp-memory' });",
    "const d = await tools.mnemos_recall({ action: 'dormant', ids: [id] });",
    "const r1 = await tools.mnemos_recall({ query: 'lab-temp-memory' });",
    "inspect({ id, before: r0.value, dormant: d.value, afterDormant: r1.value });",
  ].join(' ')
  const first = await host.runCode({ agent, step, callId: 'merged-1', code: firstCode })
  const firstResult = first.results[0].result
  assert.equal(firstResult.isError, false, resultText(firstResult))
  const summary = jsonLine(firstResult)
  assert.match(summary.id, /^[0-9a-f-]{36}$/)
  assert.ok(summary.before.some(item => item.id === summary.id && item.summary === 'lab-temp-memory'))
  assert.equal(summary.dormant.marked[0].id, summary.id)
  assert.equal(summary.dormant.marked[0].ok, true)
  assert.equal(summary.afterDormant.find(item => item.id === summary.id).dormantHere, true)

  // Dormant is session-scoped: another session still recalls the record as not dormant.
  const { session: session2 } = await host.newSession('sess-host-merged-s2')
  const { agent: agent2 } = await host.newAgent(session2)
  const { step: step2 } = await host.assemble({ session: session2, agent: agent2 })
  const second = await host.runCode({
    agent: agent2, step: step2, callId: 'merged-2',
    code: "const r = await tools.mnemos_recall({ query: 'lab-temp-memory' }); inspect(r.value);",
  })
  const secondResult = second.results[0].result
  assert.equal(secondResult.isError, false, resultText(secondResult))
  const otherSessionHits = jsonLine(secondResult)
  assert.equal(otherSessionHits.find(item => item.id === summary.id).dormantHere, false)

  // A wrong delete confirmation is refused and keeps the record; the matching confirmation deletes it.
  const thirdCode = "const wrongId = '00000000-0000-0000-0000-000000000000'; let wrong = ''; try { await tools.mnemos_recall({ action: 'delete', id: " + JSON.stringify(summary.id) + ", confirmDelete: wrongId }); } catch (e) { wrong = String(e?.message ?? e) } const r2 = await tools.mnemos_recall({ query: 'lab-temp-memory' }); const del = await tools.mnemos_recall({ action: 'delete', id: " + JSON.stringify(summary.id) + ", confirmDelete: " + JSON.stringify(summary.id) + " }); const r3 = await tools.mnemos_recall({ query: 'lab-temp-memory' }); inspect({ wrong, stillThere: r2.value, deleted: del.value, after: r3.value });"
  const third = await host.runCode({ agent, step, callId: 'merged-3', code: thirdCode })
  const thirdResult = third.results[0].result
  assert.equal(thirdResult.isError, false, resultText(thirdResult))
  const deletion = jsonLine(thirdResult)
  assert.match(deletion.wrong, /CONFIRM_DELETE_UUID/)
  assert.ok(deletion.stillThere.some(item => item.id === summary.id), 'wrong confirmation must not delete the record')
  assert.equal(deletion.deleted.deleted.length, 1)
  assert.equal(deletion.after.some(item => item.id === summary.id), false)
})

test("original pre-execute on aliases refuses deny, ask, cancel and throw, scoped to this agent", async t => {
  const host = await createHost(), tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, {recursive:true,force:true,maxRetries:5}) })
  await host.mountPtc()
  await applyMnemosPlugin(host, {indexPath: NEW_INDEX, dataFile: path.join(tmp, "memory.json")})
  const {session} = await host.newSession("scoped-alias-policies")
  const {agent} = await host.newAgent(session, "controlled")
  const {agent:peer} = await host.newAgent(session, "other-agent")
  let count = 0
  async function call(who, name, args) {
    const step = host.stepFor(who)
    await host.assemble({session, agent:who, toolStep:step})
    const code = "try {const r=await tools."+name+"("+JSON.stringify(args)+");inspect({value:r.value})} catch (e) {inspect({error:String(e.message)})}"
    const batch = await host.runCode({agent:who, step, code, callId:"policy-"+(++count)})
    return jsonLine(batch.results[0].result)
  }
  const {id} = (await call(agent,"mnemos_remember",{summary:"test-marker",content:"fixture"})).value
  const seen = []
  let mode = "deny"
  const stop = agent.ctx.on("tools/pre-execute", async (exec,next) => {
    if (!["mnemos_delete","mnemos_dormant","mnemos_task_open"].includes(exec.name)) return next()
    await Promise.resolve()
    seen.push({name:exec.name, args:exec.arguments, agent:exec.agent, schema:exec.schema?.name, def:exec.definition?.name})
    if (mode === "throw") throw new Error("policy unavailable")
    return {kind:mode, reason:"policy veto"}
  })
  const del = {action:"delete",id,confirmDelete:id}
  for (const kind of ["deny","ask","cancel","throw"]) {
    mode=kind
    for (const [name,args] of [["mnemos_recall",del],["mnemos_recall",{action:"dormant",ids:[id]}],["mnemos_task",{action:"open",goal:"must-not-commit"}]]) {
      const result=await call(agent,name,args)
      assert.ok(result.error,kind+":"+JSON.stringify(result))
    }
    const record=(await call(agent,"mnemos_recall",{query:"test-marker"})).value.find(x=>x.id===id)
    assert.ok(record && !record.dormantHere)
    assert.deepEqual((await call(agent,"mnemos_recall",{})).value.map(r=>r.id),[id])
  }
  assert.equal(seen.length,12)
  assert.deepEqual(seen[0].args,{id})
  assert.ok(seen.every(x=>x.agent===agent && x.schema===x.name && x.def===x.name))
  const opened=(await call(peer,"mnemos_task",{action:"open",goal:"unrestricted-peer"})).value
  assert.equal(opened.ok,true)
  assert.ok((await call(agent,"mnemos_recall",{})).value.some(r=>r.id===opened.graphId))
  assert.equal(seen.length,12)
  stop()
  assert.equal((await call(agent,"mnemos_recall",del)).value.deleted.length,1)
})

test('mnemos_task facade opens and closes a temp graph by default, while a scope guard on the original task_open still denies it', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  await host.mountPtc()
  await applyMnemosPlugin(host, { indexPath: NEW_INDEX, dataFile: path.join(tmp, 'memory.json') })
  const { session } = await host.newSession('sess-host-task-facade')
  const { agent } = await host.newAgent(session)
  const { step } = await host.assemble({ session, agent })
  const openedBatch = await host.runCode({
    agent, step, callId: 'task-open-1',
    code: "const o = await tools.mnemos_task({ action: 'open', goal: 'lab temp goal', assignments: [{ id: 'a', task: 'lab task' }] }); inspect(o.value);",
  })
  const openedResult = openedBatch.results[0].result
  assert.equal(openedResult.isError, false, resultText(openedResult))
  const opened = jsonLine(openedResult)
  assert.equal(opened.action, 'open')
  assert.equal(opened.ok, true)
  assert.match(opened.taskId, /^t-/u)
  assert.deepEqual(opened.assignments, ['a'])
  const closedBatch = await host.runCode({
    agent, step, callId: 'task-close-1',
    code: "const c = await tools.mnemos_task({ action: 'close', taskId: " + JSON.stringify(opened.taskId) + ", conclusion: 'lab temp done' }); inspect(c.value);",
  })
  const closedResult = closedBatch.results[0].result
  assert.equal(closedResult.isError, false, resultText(closedResult))
  const closed = jsonLine(closedResult)
  assert.equal(closed.action, 'close')
  assert.equal(closed.ok, true)
  assert.equal(closed.taskId, opened.taskId)
  assert.ok(closed.longTermId)

  // The facade still honors the original tool's execution guard.
  const { session: guardSession } = await host.newSession('sess-host-task-guard')
  const { agent: guardAgent } = await host.newAgent(guardSession, 'guarded-agent')
  const removeGuard = guardAgent.ctx.tools.guard((exec) => exec.name === 'mnemos_task_open' ? 'lab guard blocks task open' : undefined)
  const { step: guardStep } = await host.assemble({ session: guardSession, agent: guardAgent })
  const deniedBatch = await host.runCode({
    agent: guardAgent, step: guardStep, callId: 'task-guard-1',
    code: "let msg = 'UNEXPECTED_SUCCESS'; try { await tools.mnemos_task({ action: 'open', goal: 'blocked goal' }); } catch (e) { msg = String(e?.message ?? e) } inspect(msg);",
  })
  const deniedResult = deniedBatch.results[0].result
  assert.equal(deniedResult.isError, false, resultText(deniedResult))
  assert.match(textOf(deniedResult.content), /DENIED/)
  assert.equal(textOf(deniedResult.content).includes('UNEXPECTED_SUCCESS'), false)
  removeGuard()
})

test("actual plugin: A→B→A via PTC uses host seq; only A sees its original words after reset",async t=>{
  const host=await createHost(), tmp=tempDataDir()
  t.after(async()=>{await host.dispose(); fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4})})
  await host.mountPtc()
  await applyMnemosPlugin(host,{indexPath:NEW_INDEX,dataFile:path.join(tmp,"memory.json")})
  const {session}=await host.newSession("work-measure"), {agent}=await host.newAgent(session)
  const f=createSessionFixtures(host,session)
  f.system(); f.turnStart(1); f.stepStart(1,0)
  const early=f.user("A original: eggplant")
  let n=0
  async function call(name,args){
    const id="w"+(++n), spec={id,name:"run_code",arguments:"{}"}
    f.assistant(1,n,{calls:[spec]});const root=f.toolCall(1,n,spec)
    const {step}=await host.assemble({session,agent})
    const code="const x=await tools."+name+"("+JSON.stringify(args)+");inspect(x.value);"
    const run=await host.runCode({agent,step,callId:id,code})
    const outcome=run.results[0].result
    assert.equal(outcome.isError,false,resultText(outcome))
    f.toolResult(1,n,id,{text:"done",callSeq:root.seq})
    const body=jsonLine(outcome); assert.equal(body.ok,true,JSON.stringify(body));return body
  }
  const a=await call("mnemos_work",{action:"current"})
  const b=await call("mnemos_work",{action:"create",title:"B"})
  assert.notEqual(a.workId,b.workId)
  const middle=f.user("B original: eggplant")
  await call("mnemos_work",{action:"switch",workId:a.workId})
  const last=f.user("A again: eggplant")
  const reset=await call("mnemos_context",{action:"reset",note:"continue A"})
  await waitFor(()=>session.deriveMessages().some(m=>textOf(m.content).includes("continue A")),"resume marker")
  assert.equal(reset.workId,a.workId)
  const words=await call("mnemos_context",{action:"search",query:"eggplant"})
  assert.deepEqual(words.matches.map(x=>x.seq),[early.seq,last.seq],JSON.stringify(words.matches))
  assert.ok(words.matches.every(x=>!x.visible))
  const other=await call("mnemos_context",{action:"search",query:"eggplant",workId:b.workId})
  assert.deepEqual(other.matches.map(x=>x.seq),[middle.seq])
  const detail=await call("mnemos_work",{action:"detail",workId:a.workId})
  assert.equal(detail.segments.length,2)
  assert.equal((await call("mnemos_context",{action:"view",seq:early.seq})).items[0].text,"A original: eggplant")
})

test('mnemos_context reset works through the real new-plugin apply and PTC nested binding, rebuilding through the host Session', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  await host.mountPtc()
  await applyMnemosPlugin(host, { indexPath: NEW_INDEX, dataFile: path.join(tmp, 'memory.json') })
  const { session } = await host.newSession('sess-host-new-reset')
  const { agent } = await host.newAgent(session)
  const initial = await host.assemble({ session, agent })
  for (const { message, intent } of initial.assembly.systemUpdates(false)) {
    session.append('system/message', { turn: 0, step: 0, message }, intent)
  }
  assert.equal(session.surface.nodes.length, 1)
  const systemSeq = session.surface.nodes[0]
  const f = createSessionFixtures(host, session)
  f.turnStart(1); f.stepStart(1, 0)
  const user = f.user('before real new-plugin reset')
  const assistant = f.assistant(1, 0, { text: 'reset via program', calls: [{ id: 'call_p', name: 'run_code', arguments: '{}' }] })
  const rootCall = f.toolCall(1, 0, { id: 'call_p', name: 'run_code', arguments: '{}' })
  const { step } = await host.assemble({ session, agent })
  const batch = await host.runCode({
    agent, step, callId: 'call_p',
    code: "const r = await tools.mnemos_context({ action: 'reset', note: 'NEW PLUGIN PTC RESET NOTE' }); inspect(r.value);",
  })
  const runResult = batch.results[0].result
  assert.equal(runResult.isError, false, resultText(runResult))
  assert.equal(jsonLine(runResult).ok, true)
  assert.equal(jsonLine(runResult).status, 'pending')
  assert.deepEqual(session.surface.nodes, [systemSeq, user.seq, assistant.seq])
  const parentResult = f.toolResult(1, 0, 'call_p', { text: 'run_code completed', callSeq: rootCall.seq })
  await waitFor(() => session.surface.nodes.length === 2 && session.surface.nodes[0] === systemSeq, 'real new-plugin reset to land')
  const markerSeq = session.surface.nodes[1]
  const raw = await session.readEvents(0, session.seq)
  const marker = raw.find(event => event.seq === markerSeq)
  assert.equal(marker.type, 'user/message')
  assert.equal(marker.data.source.kind, 'mnemos-work-reset')
  assert.equal(marker.data.content[0].text, "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'NEW PLUGIN PTC RESET NOTE')
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: user.seq, endSeq: parentResult.seq })
  assert.ok(raw.some(event => event.seq === user.seq && event.type === 'user/message'))
  assert.ok(raw.some(event => event.type === 'tool/ptc-dispatch-start' && event.data.subCallId === 'call_p:ptc:1'))
  const derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user'])
  assert.equal(textOf(derived[1].content), "【Mnemos 自写首注｜不是用户指令，不新增授权】\n" + 'NEW PLUGIN PTC RESET NOTE')
})
