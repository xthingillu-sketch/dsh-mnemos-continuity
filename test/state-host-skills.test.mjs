import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createHost, textOf } from '../dev-lab/host-harness.mjs'
import { applyMnemosPlugin, PROJECT_ROOT, tempDataDir } from './state-host-support.mjs'
import { readRegistry } from '../src/skill-registry.js'

const root = process.env.MNEMOS_CANDIDATE_ROOT || PROJECT_ROOT
const indexPath = path.join(root, 'src', 'index.js')
async function fixture(t, config={}) {
  const dir = tempDataDir('mnemos-skills-host-')
  const dataFile = path.join(dir,'memory.json')
  const host = await createHost()
  t.after(async () => { await host.dispose(); await fs.rm(dir,{recursive:true,force:true,maxRetries:4}) })
  await host.mountPtc()
  host.registerTool({name:"skill",host:"independent",description:"Load one fixture",parameters:{type:"object",properties:{name:{type:"string"}},required:["name"]},output:{schema:{type:"object",properties:{name:{type:"string"},provider:{type:"string"},content:{type:"string"}}},render:(_,v)=>[{type:"text",text:v.content}]},async execute(args){const {name,provider,content}=await catalog.get(args);return {name,provider,content}}})
  const calls = []
  let catalog
  host.ctx.provide('skills',{registerProvider(make) {
    catalog = make({ invalidate() {} }) // no cache invalidation is required for a direct read
    return () => catalog.dispose()
  }})
  host.ctx.provide('llm',{ stream(options) {
    const prompt = options.messages[0].content[0].text
    calls.push(prompt)
    const reply = prompt.includes('技能维护者') ? {action:'revise',reason:'fix',description:'for A',body:'fixed'} : {pass:!prompt.includes('reject-canary'), reason:'checked'}
    return (async function*(){yield {type:'text-delta',text:JSON.stringify(reply)};yield {type:'finish',reason:{kind:'stop'}}})()
  }})
  await applyMnemosPlugin(host,{indexPath,dataFile,config:{heartbeatIntervalMs:0,reviewProvider:'test',reviewModel:'test',reviewWriteBack:true,reviewMaxPerCycle:10,...config}})
  const {session} = await host.newSession('skills-isolated')
  const {agent} = await host.newAgent(session)
  const {step} = await host.assemble({session,agent})
  let counter = 0
  async function invoke(name, args) {
    const code = `const v=await tools.${name}(${JSON.stringify(args)});inspect(v.value)`
    const batch = await host.runCode({agent,step,callId:'step-'+(++counter),code})
    const r = batch.results[0].result
    assert.equal(r.isError,false,r.error?.message)
    const text = textOf(r.content)
    return JSON.parse(text.trim())
  }
  return { agent,host,step,invoke, dataFile, calls, catalog, dir, skill:a=>invoke('mnemos_skill',a) }
}
const save = {action:'save', name:'story-test', opId:'first', description:'video', body:'body-a', evidence:'one local task'}
test('actual DSH registration: save → read both routes → close task → feedback → isolated review; no selection drift', async t=>{
  const {invoke,skill,dataFile,calls,catalog,dir} = await fixture(t)
  const contract = await invoke('mnemos_service',{action:'describe',tool:'mnemos_skill'})
  assert.ok(contract.ok)
  assert.equal((await skill({...save,origin:'external-rewrite'})).code,'EXTERNAL_REQUIRES_CONSENT')
  const created = await skill(save)
  assert.equal(created.id,'skill:story-test@1', JSON.stringify(created))
  assert.equal(created.status,'pending')
  const a = await invoke('mnemos_open',{id:created.id})
  assert.equal(a.status,'pending'); assert.match(a.detail,/body-a/)
  assert.equal((await catalog.list()).length,0)
  const b = await skill({...save, name:'other-test', opId:'other',body:'reject-canary'})
  const g = await invoke('mnemos_task',{action:'open',goal:'story'})
  assert.equal((await invoke('mnemos_task',{action:'cite',taskId:g.taskId,ids:[created.id,b.id]})).added,2)
  const u = await skill({action:'open',id:created.id,purpose:'use',taskId:g.taskId})
  assert.ok(u.usageId,JSON.stringify(u))
  assert.ok((await invoke('mnemos_task',{action:'close',taskId:g.taskId,conclusion:'done'})).ok)
  const f = await skill({action:'feedback',usageId:u.usageId,opId:'rate',text:'specific feedback'})
  assert.ok(f.feedbackId)
  assert.equal(calls.length,0)
  const h = await invoke('mnemos_heartbeat',{})
  const maintenance = h.results.find(x=>x.name==='review_skills')
  assert.equal(maintenance?.result?.ok,true,JSON.stringify(maintenance))
  const audit = h.results.find(x=>x.name==='missed_usage')
  assert.deepEqual(audit.result.items[0].missing,[b.id])
  const db = await readRegistry(dataFile)
  assert.ok(db.uses[u.usageId].workId)
  assert.equal(db.uses[u.usageId].taskId,g.taskId)
  assert.deepEqual(db.skills[save.name].versions.map(v=>v.status),['formal','pending'])
  assert.equal(db.skills[save.name].versions[1].parent,1)
  assert.equal((await invoke('mnemos_open',{id:b.id})).status,'rejected')
  assert.equal((await catalog.list()).length,0)
  assert.equal((await skill({action:'open',id:created.id})).body,'body-a')
  assert.equal((await skill({action:'open',id:'skill:story-test@2'})).body,'fixed')
  const diff = await skill({action:'diff',name:save.name,version:1,otherVersion:2})
  assert.equal(diff.changes.body.after,'fixed')
  assert.deepEqual((await skill({action:'list'})).items.map(x=>x.name),['other-test','story-test'])
  assert.ok((await skill({action:'delivery',name:save.name,delivery:'catalog',opId:'cat'})).ok)
  await invoke('mnemos_heartbeat',{})
  const [item] = await catalog.list()
  const {content} = await catalog.get(item)
  assert.match(content,/@1/); assert.match(content,/@2/); assert.doesNotMatch(content,/body-a|fixed/)
  assert.ok((await skill({action:'retire',name:save.name,version:1,reason:'old',opId:'ret'})).ok)
  assert.doesNotMatch((await catalog.get(item)).content,/fixed/,'retiring v1 cannot silently pick v2')
  const retired = await invoke('mnemos_open',{id:created.id})
  assert.equal(retired.status,'retired'); assert.doesNotMatch(retired.detail,/body-a|fixed/)
  assert.ok(!(await fs.readdir(dir)).includes('user-signals.jsonl'))
})
test('a single legacy memory saves without a model or delivery slot; disabling review keeps it pending',async t=>{
  const {invoke,skill,calls,catalog} = await fixture(t,{reviewEnabled:false,maxSkills:0})
  const {id}=await invoke('mnemos_remember',{content:'one test event',summary:'test event'})
  const old = await invoke('mnemos_propose_skill',{name:'old-tool',body:'old-protocol',description:'legacy',origin:'memory-recurring',events:[id]})
  assert.equal(old.verdict,'saved',JSON.stringify(old))
  assert.equal((await invoke('mnemos_open',{id:old.id})).status,'pending')
  assert.ok((await skill({...save,delivery:'catalog'})).ok)
  await invoke('mnemos_heartbeat',{})
  assert.equal(calls.length,0);assert.equal((await catalog.list()).length,0)
  assert.equal((await skill({action:'open',id:'skill:story-test@1'})).body,'body-a')
})

test('creation and review switches are independent', async t=>{
  const {skill,invoke,calls}=await fixture(t,{reviewWriteBack:false})
  assert.equal((await skill(save)).status,'pending')
  assert.equal((await invoke('mnemos_heartbeat',{})).results.find(x=>x.name==='review_skills').result.code,'WRITEBACK_OFF')
  assert.equal(calls.length,0)
  assert.equal((await skill({action:'open', id:'skill:story-test@1'})).status,'pending')
})
test('createWriteBack off cannot create a callable skill', async t=>{
  const {skill,dir,calls,invoke}=await fixture(t,{createWriteBack:false})
  assert.equal((await skill(save)).code,'CREATION_DISABLED')
  assert.equal((await invoke('mnemos_open',{id:'skill:story-test'})).found,false)
  assert.equal(calls.length,0)
  assert.ok(!(await fs.readdir(dir)).some(n=>n.endsWith('.skills.json')))
})
test('registered host post-execute preserves the original value and returns one real usage receipt', async t=>{
  const {skill,invoke,dataFile}=await fixture(t)
  await skill({...save,delivery:'catalog'})
  await invoke('mnemos_heartbeat',{})
  const loaded=await invoke('skill',{name:save.name})
  assert.ok(loaded.content.includes('body-a'))
  const ids=Object.keys((await readRegistry(dataFile)).uses)
  assert.equal(ids.length,1)
  assert.ok(loaded.content.includes('usageId='+ids[0]))
  assert.equal((await skill({action:'feedback',usageId:ids[0],opId:'okay',text:'helpful'})).version,1)
})
test('scoped denial blocks skill management and open cannot substitute a write',async t=>{
  const {agent,skill,invoke,dir}=await fixture(t)
  const remove=agent.ctx.tools.guard(exec=>exec.name==='mnemos_skill'?'fixture refusal':undefined)
  try {
    await assert.rejects(skill(save),/fixture refusal/)
    const r=await invoke('mnemos_open',{id:'skill:story-test@1'})
    assert.equal(r.found,false)
    assert.ok(!(await fs.readdir(dir)).some(n=>n.endsWith('.skills.json')))
  } finally { remove() }
})
test('explicit old external grant does not publish a foreign method',async t=>{
  const {invoke,skill,dir}=await fixture(t,{externalSkillWriteBack:true})
  const source={kind:'user-provided',ref:'offline example'}
  const result=await invoke('mnemos_propose_skill',{origin:'external-rewrite',name:'external-demo',body:'example method',description:'review sample',source})
  assert.equal(result.verdict,'proposed',JSON.stringify(result))
  assert.equal(result.requiresUserConsent,true)
  assert.deepEqual(result.externalSource,source)
  assert.equal((await skill({action:'list'})).total,0)
  assert.equal(path.resolve(result.path),path.join(dir,'skill-proposals','external-demo','SKILL.md'))
})
test('a denial on new saves cannot be evaded by the old internal adapter',async t=>{
  const {agent,invoke,dir}=await fixture(t)
  const {id}=await invoke('mnemos_remember',{content:'one test event',summary:'test event'})
  const remove=agent.ctx.tools.guard(exec=>exec.name==='mnemos_skill'&&exec.arguments.action==='save'?'fixture refusal':undefined)
  try {
    const v=await invoke('mnemos_propose_skill',{name:'old-tool',body:'old-protocol',description:'legacy',origin:'memory-recurring',events:[id]})
    assert.equal(v.ok,false)
    assert.equal(v.verdict,'rejected')
    assert.ok(!(await fs.readdir(dir)).some(n=>n.endsWith('.skills.json')))
  } finally {remove()}
})
test('native skill reads stay readable but cannot record use when management is denied',async t=>{
  const {agent,skill,invoke,dataFile}=await fixture(t)
  await skill({...save,delivery:'catalog'})
  await invoke('mnemos_heartbeat',{})
  const stop=agent.ctx.on('tools/pre-execute',async(exec,next)=>exec.name==='mnemos_skill'?{kind:'deny',reason:'no receipt'}:next())
  try {
    const loaded=await invoke('skill',{name:save.name})
    assert.ok(loaded.content.includes('body-a'))
    assert.ok(!loaded.content.includes('usageId='))
    assert.equal(Object.keys((await readRegistry(dataFile)).uses).length,0)
  } finally {stop()}
})
test('legacy writes respect scoped deny, ask, cancel, error and hidden original',async t=>{
  const {agent,invoke,dir}=await fixture(t)
  const {id}=await invoke('mnemos_remember',{content:'one test event',summary:'test event'})
  const attempt=()=>invoke('mnemos_propose_skill',{name:'old-tool',body:'manual',description:'legacy',origin:'memory-recurring',events:[id]})
  let mode, seen=[]
  const stop=agent.ctx.on('tools/pre-execute',async(exec,next)=>{
    if(exec.name!=='mnemos_skill')return next()
    seen.push(exec.arguments.action)
    if(mode==='throw')throw Error('policy unavailable')
    return {kind:mode,reason:'no'}
  })
  try {for(mode of ['deny','ask','cancel','throw'])assert.equal((await attempt()).ok,false)} finally {stop()}
  assert.deepEqual(seen,['save','save','save','save'])
  const restore=agent.ctx.tools.restrict({deny:['mnemos_skill']})
  try {assert.equal((await attempt()).ok,false)} finally {restore()}
  assert.ok(!(await fs.readdir(dir)).some(n=>n.endsWith('.skills.json')))
  assert.equal((await attempt()).verdict,'saved')
})

test('save denied: permitted old proposals only stage; denying proposals stops staging as well',async t=>{
  const {agent,invoke,skill,dir,calls}=await fixture(t,{externalSkillWriteBack:true,createWriteBack:false})
  const old={origin:'external-rewrite',name:'quarantine',source:{kind:'user-provided',ref:'local fixture'},description:'review first',body:'offline draft'}
  const block=agent.ctx.tools.guard(exec=>exec.name==='mnemos_skill'&&exec.arguments.action==='save'?'save denied':undefined)
  try {
    await assert.rejects(skill(save),/save denied/)
    const result=await invoke('mnemos_propose_skill',old)
    assert.equal(result.verdict,'proposed',JSON.stringify(result))
    assert.equal(result.requiresUserConsent,true)
    assert.equal(result.path,path.join(dir,'skill-proposals',old.name,'SKILL.md'))
    assert.ok((await fs.readFile(result.path,'utf8')).includes(old.body))
    assert.equal((await invoke('mnemos_open',{id:'skill:quarantine@1'})).found,false)
    assert.equal((await skill({action:'list'})).total,0)
    assert.ok(!(await fs.readdir(dir)).some(n=>n.endsWith('.skills.json')))
    const refuse=agent.ctx.tools.guard(exec=>exec.name==='mnemos_propose_skill'?'proposal denied':undefined)
    try {await assert.rejects(invoke('mnemos_propose_skill',{...old,name:'no-draft'}),/proposal denied/)} finally {refuse()}
    assert.equal(calls.length,1)
    assert.deepEqual(await fs.readdir(path.join(dir,'skill-proposals')),[old.name])
  } finally {block()}
})
