import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHost, echoTool } from '../dev-lab/host-harness.mjs'
import { MemoryStore } from '../src/store.js'
import { createWorkspaces } from '../src/workspaces.js'
import { applyMnemosPlugin, PROJECT_ROOT, tempDataDir } from './state-host-support.mjs'

const PROVIDER_INFO = {
  name: 'spawn', continuable: true, inheritsParentContext: false,
  capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
}

test('mnemos_agent real-host gate: scoped restrict, guard, pre-execute, full payload and implicit writes', async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  for (const name of ['subagent', 'send_message', 'list_agents', 'list_subagent_models']) {
    host.registerTool(echoTool(name, { description: name + ' fake native tool' }))
  }
  const store = new MemoryStore(path.join(tmp, 'memory.json'))
  await store.load()
  const work = createWorkspaces({ store })
  const entries = []
  const calls = { start: [], send: [] }
  const liveAgents = new Map()
  const subagents = {
    getProvider: (name) => name === 'spawn' ? PROVIDER_INFO : undefined,
    resolveMaxDepth: () => 1,
    startActivation: async (spec) => {
      calls.start.push(spec)
      entries.push({ id: spec.childId, kind: 'child', mode: 'continuable', label: spec.label, parentId: spec.parent?.session?.id, depth: 1, ...(spec.name ? { name: spec.name, path: spec.name } : {}) })
      liveAgents.set(spec.childId, { id: spec.childId, status: 'running', session: { id: spec.childId } })
      return { childId: spec.childId, name: spec.name ?? 'agent-1', messageId: 'msg-1' }
    },
    sendMessage: async (sender, target, content) => { calls.send.push({ sender, target, content }); return 'msg-2' },
    rootOf: (agent) => agent,
    resolveName: async (_agent, name) => entries.find(e=>e.name===name)?.id ?? name,
    listDescendants: async () => entries.map(entry => ({ ...entry })),
    capacityOf: () => ({ running: entries.filter(entry => entry.mode === 'continuable').length, limit: 8 }),
    namesOf: () => ({ self: 'lead' }),
    selectModel: async () => ({}),
  }
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'Prov 1' }],
    listModels: async () => [{ id: 'm1', name: 'Model 1' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    resolveCallConfig: async (config) => config,
  }
  host.ctx.provide('subagents', subagents)
  host.ctx.provide('agents', { get: (id) => liveAgents.get(id) })
  host.ctx.provide('llm', llm)
  const indexPath = path.join(process.env.MNEMOS_CANDIDATE_ROOT ?? PROJECT_ROOT, 'src', 'index.js')
  // Dispatch over the actual native registry so the scope is supplied by Cordis.
  const {NativeToolRegistry} = await host.load("@deepseek-ai/dsh-tools/pipeline")
  host.ctx.tools.setRoot(new NativeToolRegistry())
  await applyMnemosPlugin(host, {indexPath, dataFile: store.dataFile})
  const invoke = async (agent, args, id, name="mnemos_agent") => {
    const batch = await host.ctx.tools.execute({agent, signal:new AbortController().signal,
      calls:[{type:"tool-call",id,name,arguments:JSON.stringify(args)}]})
    const r=batch.results[0].result
    assert.equal(r.isError,false,r.error?.message)
    return r.value
  }

  // 1. No restriction: create passes the host gate and actually starts through the injected fake host services.
  const { session } = await host.newSession('sess-agent-gate-allowed')
  const { agent: parent } = await host.newAgent(session, 'parent-agent')
  parent.id = session.id
  parent.status = 'running'
  parent.model = { current: () => ({ provider: 'p1', model: 'm1' }) }
  parent.options = {}
  liveAgents.set(parent.id, parent)
  const created = await invoke(parent,{ action: 'create', description: 'lab gate allowed', prompt: 'lab gate allowed prompt', name: 'gate-worker' }, 'create-ok')
  assert.equal(created.ok, true, created.reason)
  assert.equal(created.action, 'create')
  assert.equal(created.status, 'started')
  assert.ok(created.childId)
  assert.equal(calls.start.length, 1)
  assert.equal(calls.start[0].childId, created.childId)

  // 2. Scope restriction of each native tool makes the matching facade action fail, before any host side effect.
  const { session: restrictedSession } = await host.newSession('sess-agent-gate-restricted')
  const { agent: restricted } = await host.newAgent(restrictedSession, 'restricted-agent')
  const lift = restricted.ctx.tools.restrict({ deny: ['subagent', 'send_message', 'list_agents', 'list_subagent_models'] })
  const cases = [
    ['create', { action: 'create', description: 'blocked create', prompt: 'must not start', name: 'blocked-worker' }, 'subagent'],
    ['reuse', { action: 'reuse', target: 'child-1', prompt: 'must not send' }, 'send_message'],
    ['list', { action: 'list' }, 'list_agents'],
    ['models', { action: 'models' }, 'list_subagent_models'],
  ]
  for (const [action, args, gateName] of cases) {
    assert.equal(restricted.ctx.tools.getRegistration(gateName, restricted), undefined, `${gateName} must be hidden in this scope`)
    const denied = await invoke(restricted, args, 'restricted-' + action)
    assert.equal(denied.ok, false, action)
    assert.equal(denied.action, action)
    assert.equal(denied.code, 'NATIVE_TOOL_RESTRICTED', `${action}: ${JSON.stringify(denied)}`)
  }
  assert.equal(calls.start.length, 1, 'restricted create must not reach startActivation')
  assert.equal(calls.send.length, 0, 'restricted reuse must not reach sendMessage')
  lift()

  // 3. A scope guard on the native tool denies the facade action even when the tool is visible.
  const removeGuard = restricted.ctx.tools.guard((exec) => exec.name === 'subagent' ? 'blocked' : undefined)
  const guarded = await invoke(restricted,{ action: 'create', description: 'guarded create', prompt: 'must not start', name: 'guarded-worker' }, 'create-guarded')
  assert.equal(guarded.ok, false)
  assert.equal(guarded.action, 'create')
  assert.equal(guarded.code, 'NATIVE_TOOL_GUARDED', JSON.stringify(guarded))
  assert.equal(calls.start.length, 1, 'guarded create must not reach startActivation')
  removeGuard()

  const beforeLedger = fs.readFileSync(store.dataFile+".agents.json","utf8")
  const seen = []
  let mode
  const stop = parent.ctx.on("tools/pre-execute", async (exec,next) => {
    if(!cases.some(([, ,name])=>name===exec.name)) return next()
    await Promise.resolve()
    seen.push([exec.name,exec.agent===parent,exec.definition?.name,exec.arguments])
    if(mode==="throw") throw new Error("denied")
    return {kind:mode,reason:"held by policy"}
  })
  for (mode of ["deny","ask","cancel","throw"]) {
    for (const [action, args, name] of cases) {
      const req = action === "reuse" ? {...args,target:"gate-worker",write:true} : args
      const r=await invoke(parent,req,mode+"-"+action)
      assert.equal(r.ok,false,mode+"/"+name)
      assert.match(r.code,/POLICY|APPROVAL/)
      assert.deepEqual(seen.at(-1).slice(0,3),[name,true,name])
    }
  }
  assert.equal(seen.length,16)
  assert.deepEqual(seen[1][3],{agent:"gate-worker",message:"must not send"})
  assert.equal(calls.start.length,1)
  assert.equal(calls.send.length,0)
  assert.equal(fs.readFileSync(store.dataFile+".agents.json","utf8"),beforeLedger)
  assert.equal((await work.access(created.childId,created.workId)).canWrite,false)
  stop()
  assert.equal((await invoke(parent,{action:"list"},"allowed-list")).ok,true)
  // A native check on the user text alone misses the actual decorated message.
  const req={action:"create",name:"hidden",orderId:"bound-test",description:"reserved",prompt:"probe",write:true}
  const again={action:"reuse",target:"gate-worker",orderId:"followup-test",prompt:"follow",write:true}
  for (const [input, name, field] of [[req,"subagent","prompt"],[again,"send_message","message"],[req,"mnemos_work","action"],[again,"mnemos_work","action"]]) {
    let veto
    const remove=parent.ctx.on("tools/pre-execute",async (original,next)=>{
      if(original.name!==name) return next()
      const arg=original.arguments[field]
      if(field==="action" ? arg!=="grant" : !arg.includes(created.workId)) return next()
      veto=original.arguments
      return {kind:"ask"}
    })
    const denied=await invoke(parent,input,"final-"+name+"-"+input.action)
    remove()
    assert.equal(denied.ok,false,`unapproved ${input.action}/${name}`)
    assert.equal(denied.code,"TOOL_APPROVAL_REQUIRED",JSON.stringify(denied))
    assert.ok(veto)
    assert.equal(calls.start.length,1)
    assert.equal(calls.send.length,0)
    if(name==="mnemos_work"){
      assert.equal(veto.workId,created.workId)
      assert.equal(veto.write,true)
      const after=await work.access(veto.sessionId,veto.workId)
      assert.equal(after.canWrite,false)
      assert.equal(after.invited,input.action==="reuse")
    }
    assert.equal(fs.readFileSync(store.dataFile+".agents.json","utf8"),beforeLedger)
  }
  const observed=[]
  const remove=parent.ctx.on("tools/pre-execute",async (original,next)=>{
    if(original.name==="send_message") observed.push(original.arguments)
    return next()
  })
  assert.equal((await invoke(parent,again,"confirmed-send")).ok,true)
  remove()
  assert.equal(calls.send.length,1)
  assert.deepEqual(observed.at(-1),{agent:again.target,message:calls.send[0].content[0].text})
  assert.match(observed.at(-1).message,/Mnemos/)

  const opened=await invoke(parent,{action:"open",goal:"bind via host",assignments:[{id:"x",task:"review"}]},"open","mnemos_task")
  assert.ok(opened.ok,opened.reason)
  const reqBind={...req,taskId:opened.taskId,assign:"x"}
  const saved=fs.readFileSync(store.dataFile+".agents.json","utf8")
  for (const gate of ["mnemos_task","mnemos_task_update"]) {
    let binding
    const clear=parent.ctx.on("tools/pre-execute",async (original,next)=>{
      if(original.name!==gate) return next()
      binding=original.arguments
      return {kind:"deny",reason:"no binding"}
    })
    const d=await invoke(parent,reqBind,"bound-"+gate)
    clear()
    assert.equal(d.code,"TOOL_POLICY_DENIED",JSON.stringify(d))
    assert.equal(binding.taskId,opened.taskId)
    assert.equal(binding.assign,"x")
    assert.ok(binding.workerSessionId)
    assert.equal((await work.access(binding.workerSessionId,created.workId)).invited,false)
    assert.equal(calls.start.length,1)
    assert.equal(fs.readFileSync(store.dataFile+".agents.json","utf8"),saved)
  }
  const ok=await invoke(parent,reqBind,"bound-ok")
  assert.ok(ok.ok,ok.reason)
  assert.equal(calls.start.length,2)
  await store.load()
  assert.equal(store.findOpenTask(opened.taskId).task.assignments[0].workerSessionId,ok.childId)
  assert.equal((await work.access(ok.childId,created.workId)).canWrite,true)
})
