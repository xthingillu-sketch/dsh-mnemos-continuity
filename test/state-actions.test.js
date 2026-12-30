import { scopedPolicy } from "./policy-fixture.js"
import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { registerHooks } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { MemoryStore } from "../src/store.js"
import { checkToolOutput, TOOL_NAMES, checkDeclaredOutput } from "../src/tool-output.js"

// Only the host configuration DSL is absent in a plain Node checkout.
const stub = "const s = new Proxy(()=>s,{get:(_,k)=>k==='then'?undefined:s}); export default s"
const hooks = registerHooks({resolve(id, ctx, next) {
  return id === "@deepseek-ai/schemastery" ? {url:"data:text/javascript,"+encodeURIComponent(stub), shortCircuit:true} : next(id,ctx)
}})
const { apply } = await import("../src/index.js").finally(() => hooks.deregister())
const owner = { session: { id: "owner" } }, other = { session: { id: "other" } }
async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "mnemos-actions-"))
  t.after(() => rm(dir, {recursive:true,force:true,maxRetries:4}))
  const file = path.join(dir,"data.json")
  const store = new MemoryStore(file)
  const row = await store.remember({content:"fixture",summary:"example",sessionId:owner.session.id})
  const tools = new Map(), denied = new Set(), warnings = []
  const ctx = {
    get() {}, logger: { warn: s => warnings.push(s) },
    effect(fn, label) { if (label.startsWith("dsh-mnemos: mnemos_")) fn() },
    tools: { register(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name,tool) },
      getRegistration(name, scope) { return scope && !denied.has(name) ? tools.get(name) : undefined },
      checkGuards: exec => denied.has("guard:"+exec.name) ? {reason:"no"} : undefined },
  }
  const dispatch = scopedPolicy(ctx)
  apply(ctx,{dataFile:file,constitutionFile:path.join(dir,"constitution.json"),heartbeatIntervalMs:0,externalModulesEnabled:false})
  async function invoke(name,args,agent=owner) {
    const tool = tools.get(name)
    assert.ok(tool,"unregistered: "+name)
    const value = await dispatch({agent,name,arguments:args,definition:tool},call=>tool.execute(args,call))
    assert.equal(typeof tool.output.render(args,value)[0].text,"string")
    const checked = checkDeclaredOutput(name,tool.output.schema,value)
    assert.deepEqual(checked.errors ?? [],[],name)
    assert.deepEqual(warnings.filter(s=>s.includes("[mnemos-tool-output]")),[])
    return value
  }
  return {ctx,id:row.id,tools,denied,invoke,recall:(...args)=>invoke("mnemos_recall",...args),task:(...args)=>invoke("mnemos_task",...args)}
}


test("all merged task writes honor explicit policy approval and bound scope",async t=>{
  const {ctx,task,tools,id}=await setup(t)
  const req={action:"open",goal:"canary",assignments:[{id:"a",task:"report"}]}
  const {taskId,graphId}=await task(req)
  const seen=[]
  ctx.policy=async original=>{
    seen.push(original)
    return {kind:"ask"}
  }
  for(const input of [req,{action:"update",taskId,assign:"a",status:"pending",workerSessionId:"other"},
      {action:"cite",taskId,ids:[id]},{action:"done",taskId,text:"done"},{action:"close",taskId,conclusion:"done"}]){
    await assert.rejects(task(input),/TOOL_APPROVAL_REQUIRED/)
    const {action,...args}=input
    const original=seen.at(-1)
    assert.equal(original.name,"mnemos_task_"+action)
    assert.deepEqual(original.arguments,args)
    assert.ok(Object.isFrozen(original.arguments))
    if(args.ids) assert.ok(Object.isFrozen(original.arguments.ids))
  }
  const direct=tools.get("mnemos_task")
  await assert.rejects(direct.execute(req,{agent:owner}),/POLICY_UNAVAILABLE/)
  assert.equal(seen.length,5)
  delete ctx.policy
  const close=await task({action:"close",taskId,conclusion:"done"})
  assert.equal(close.ok,true,graphId)
  assert.equal(close.usesCount,0)
  assert.equal(close.doneCount,0)
})

test("a host without a guard interface can still search but cannot dispatch embedded writes",async t=>{
  const {ctx,id,recall,task}=await setup(t)
  delete ctx.tools.checkGuards
  assert.equal((await recall({}))[0].id,id)
  await assert.rejects(recall({action:"delete",id,confirmDelete:id}),/UNAVAILABLE/)
  await assert.rejects(task({action:"open",goal:"denied"}),/UNAVAILABLE/)
  assert.equal((await recall({}))[0].id,id)
})

test("published work actions use the host boundary and match every outbound schema",async t=>{
  const {invoke,id}=await setup(t)
  let seq=5
  const work=args=>invoke("mnemos_work",args,{session:{id:owner.session.id,seq:seq++}})
  const a=await work({action:"current"}); assert.ok(a.ok,a.code)
  const b=await work({action:"create",title:"other"}); assert.ok(b.ok,b.code)
  assert.notEqual(a.workId,b.workId)
  assert.ok((await work({action:"switch",workId:a.workId})).ok)
  assert.ok((await work({action:"add_ref",workId:a.workId,kind:"memory",target:id})).ok)
  const detail=await work({action:"detail",workId:a.workId})
  assert.equal(detail.references[0].validity,"valid")
  assert.equal(detail.segments.length,2)
  assert.equal((await work({action:"grant",workId:a.workId,sessionId:"reader"})).write,false)
  assert.ok((await work({action:"revoke",workId:a.workId,sessionId:"reader"})).ok)
  assert.ok((await work({action:"end",workId:a.workId})).ok)
})

test("the actual apply registry has one schema per entry; deferred tools are reachable offline, not executable by discovery",async t=>{
  const {invoke,tools,denied}=await setup(t)
  const service=args=>invoke("mnemos_service",args)
  assert.deepEqual(new Set(tools.keys()),new Set([...TOOL_NAMES,"mnemos_skill","mnemos_task","mnemos_agent","mnemos_context","mnemos_work"]))
  for(const [tool,def] of tools){
    assert.equal(def.parameters.type,"object",tool)
    const res=await service({action:"describe",tool})
    assert.ok(res.ok,tool)
    assert.deepEqual(res.result.parameters,def.parameters,tool)
    assert.deepEqual(res.result.output,def.output.schema,tool)
  }
  for(const [query,tool] of [["技能体","mnemos_skill"],["查看维护清单","mnemos_maintenance_list"],["把可复用的方法提议为新技能","mnemos_propose_skill"],["宪法","mnemos_constitution"]]){
    const res=await service({action:"discover",query})
    assert.ok(res.items.some(x=>x.tool===tool),query)
    denied.add(tool)
    assert.equal((await service({action:"describe",tool})).ok,false)
    assert.equal((await service({action:"discover",query})).items.some(x=>x.tool===tool),false)
  }
})

test("default recall remains an array; explicit dormant is scoped and reversible",async t=>{
  const {recall,id}=await setup(t)
  const original=await recall({query:"example"})
  assert.equal(original[0].id,id)
  const r=await recall({action:"dormant",ids:[id]})
  assert.equal(r.marked[0].sessionId,"owner")
  assert.equal((await recall({}))[0].dormantHere,true)
  assert.equal(Boolean((await recall({},other))[0].dormantHere),false)
  assert.equal((await recall({action:"dormant",ids:[id],unmark:true})).unmarked,true)
  assert.deepEqual(await recall({action:"search",query:"example"}),original)
})

test("neither query text, stray fields, invalid UUIDs, mismatches nor rejected operations delete",async t=>{
  const {recall,id,denied}=await setup(t)
  const remove={action:"delete",id,confirmDelete:id}
  assert.ok(Array.isArray(await recall({query:"delete "+id})))
  for (const bad of [{id},{...remove,action:"search"},{...remove,action:"typo"},{action:"delete",id},
      {...remove,confirmDelete:id+"0"},{...remove,query:"example"},{...remove,ids:[id]},
      {...remove,id:"*",confirmDelete:"*"},{action:"dormant",ids:[id],unmark:"false"}]) {
    await assert.rejects(recall(bad),/INVALID|CONFIRM/)
  }
  for (const key of ["mnemos_delete","guard:mnemos_delete"]) {
    denied.add(key); await assert.rejects(recall(remove),/UNAVAILABLE|DENIED/); denied.clear()
  }
  assert.equal((await recall({}))[0].id,id)
  assert.deepEqual((await recall(remove)).deleted,["example"])
  assert.deepEqual(await recall({query:"example"}),[])
  assert.deepEqual((await recall(remove)).deleted,[])
})

test("task actions reuse owner checks, signed delivery and the original close verdict",async t=>{
  const {task,invoke,denied,id,tools}=await setup(t)
  assert.ok(tools.has("mnemos_task_gate") && tools.has("mnemos_task_handoff"))
  const request={action:"open",goal:"work",assignments:[{id:"a",task:"report"}]}
  const opened=await task(request)
  assert.ok(opened.ok && opened.graphId && opened.taskId)
  const {taskId}=opened
  const update={action:"update",taskId,assign:"a",status:"pending",workerSessionId:"other"}
  assert.equal((await task(update,other)).ok,false)
  assert.ok((await task(update)).ok)
  const signed=await invoke("mnemos_task_handoff",{taskId,assign:"a",summary:"s",content:"c"},other)
  assert.ok(signed.handoffId)
  assert.ok((await task({action:"update",taskId,assign:"a",status:"done",handoffId:signed.handoffId})).ok)
  assert.ok((await task({action:"cite",taskId,ids:[id]})).ok)
  assert.ok((await task({action:"done",taskId,text:"verified"})).ok)
  const close={action:"close",taskId,conclusion:"result"}
  for (const bad of [{...close,abandoned:"false"},{...close,text:"wrong action"},{action:"close",taskId},{...request,taskId},{...close,action:"toString"}]) await assert.rejects(task(bad),/INVALID/)
  denied.add("mnemos_task_close"); await assert.rejects(task(close),/UNAVAILABLE/); denied.clear()
  assert.equal((await task(close,other)).ok,false)
  assert.equal((await task(close)).ok,true)
  assert.equal((await invoke("mnemos_task_close",{taskId,conclusion:"again"})).ok,false)
})

test("consolidated close must not bypass review; diagnostics identify action",async t=>{
  const {task}=await setup(t)
  const {taskId}=await task({action:"open",goal:"review",reviewGates:[{id:"gate",stage:"final",criteria:"pass"}]})
  assert.ok(taskId)
  const r=await task({action:"close",taskId,conclusion:"blocked"})
  assert.equal(r.ok,false); assert.equal(r.action,"close"); assert.ok(r.blockedGates?.length)
  assert.equal(checkToolOutput("mnemos_recall",{deleted:[],marked:[]}).ok,false)
  assert.equal(checkToolOutput("mnemos_recall",[{summary:"missing id"}]).ok,false)
})
