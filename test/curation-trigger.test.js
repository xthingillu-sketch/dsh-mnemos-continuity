import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as trigger from '../src/curation-trigger.js'
const day=86400000,now=100*day
const row=(id,n,status='core',tags=[])=>({id,summary:'x'.repeat(n),source:'autobiography',category:'identity',identityStatus:status,tags,createdAt:day})
const core=row('rule',590),candidate=row('blocked',75,'candidate')
const revision={id:'r',tags:['identity-revision'],source:'internal',createdAt:now-2*day}
const due=(items,opts={})=>trigger.evaluateCurationDue({memories:new Map(items.map(m=>[m.id,m]))},{now,...opts})
test('pressure belongs to the candidate layer, not pointers or the other layer',()=>{
 assert.equal(due([core,candidate]).action,'identity')
 assert.equal(due([row('ptr',1600,'core',['identity-pointer']),row('bio',600,'core',['identity-portrait']),candidate]).due,false)
 assert.equal(due([core,{...candidate,supersededBy:'new'}]).due,false)
})
test('successful review consumes the old trigger, not the candidate; new pressure respects cooldown',()=>{
 const data=[core,candidate,revision];assert.equal(due(data).due,false)
 const newer={...candidate,id:'new',createdAt:now-1000}
 const opts={identityCandidateTrigger:1};assert.equal(due([...data,newer],opts).action,'identity')
 assert.equal(due([core,newer,{...revision,createdAt:now-60000}],opts).due,false)
 assert.equal(due([...data,{id:'exp',category:'experience',source:'autobiography',createdAt:day}]).action,'experience')
})
test('two heartbeat workers and a fresh restart share the dispatch cooldown',async()=>{
 const path=join(await mkdtemp(join(tmpdir(),'curation-')),'memory.json')
 const reserve=at=>trigger.reserveIdentityAttempt(path,24,at)
 assert.equal((await Promise.all([reserve(now),reserve(now)])).filter(Boolean).length,1)
 assert.equal(await reserve(now+day-1),false);assert.equal(await reserve(now+day),true)
})

test('experience reservations survive reload, exclude concurrent workers and are independent from identity',async()=>{
 const path=join(await mkdtemp(join(tmpdir(),"curation-")),"memory.json")
 const reserve=at=>trigger.reserveExperienceAttempt(path,7,at)
 assert.equal((await Promise.all([reserve(now),reserve(now)])).filter(Boolean).length,1)
 assert.equal(await trigger.reserveIdentityAttempt(path,24,now),true)
 const fresh=await import("../src/curation-trigger.js?restart")
 assert.equal(await fresh.reserveExperienceAttempt(path,7,now+day),false)
 assert.equal(await reserve(now+7*day),true)
})
test('heartbeat distinguishes failed curation dispatch from skip or recovery',async()=>{
 const {createHeartbeat,makeHeartbeatReporter}=await import("../src/heartbeat.js")
 const hb=createHeartbeat(),events=[],report=makeHeartbeatReporter(e=>events.push(e.code))
 let data={run:{ok:false,reason:"mock problem"}}
 hb.register("curation_due","test",()=>data)
 const run=async()=>{const r=await hb.run({});report(r);return r.results[0]}
 assert.equal((await run()).ok,false)
 data={run:{ok:false,skipped:true}};await run();data={due:false};await run()
 assert.deepEqual(events,["MAINTENANCE_FAILED"])
 data={run:{ok:true,dispatched:true}};await run()
 assert.deepEqual(events,["MAINTENANCE_FAILED","MAINTENANCE_RECOVERED"])
})

test('automatic curation never occupies a slot without an idle target; ambiguous sends retain it',async()=>{
 const {readFile}=await import('node:fs/promises')
 const {buildCurationDispatchMessage,pickIdleCurationAgent}=await import('../src/curation-dispatch.js')
 const source=await readFile(new URL('../src/index.js',import.meta.url),'utf8')
 const body=source.slice(source.indexOf('async function runAutoCuration('),source.indexOf('function makeCurateTool('))
 const run=Function('pickIdleCurationAgent','reserveIdentityAttempt','reserveExperienceAttempt','buildInjectedUserMessage','buildCurationDispatchMessage',body+';return runAutoCuration')(pickIdleCurationAgent,trigger.reserveIdentityAttempt,trigger.reserveExperienceAttempt,x=>x,buildCurationDispatchMessage)
 const store={dataFile:join(await mkdtemp(join(tmpdir(),'dispatch-test-')),'data.json')}
 const list=[],ctx={get:()=>({list:()=>list})};let sends=0
 const dispatch=()=>run(ctx,store,'experience')
 assert.equal((await dispatch()).skipped,true)
 list.push({status:'idle',id:'s1',followup:async()=>{sends++;throw new Error('private provider data')}})
 const bad=await dispatch();assert.equal(bad.ok,false);assert.doesNotMatch(bad.reason,/private/)
 assert.equal((await dispatch()).skipped,true);assert.equal(sends,1)
 list[0].followup=async()=>{sends++};const identity=await run(ctx,store,'identity')
 assert.equal(identity.dispatched,true);assert.equal(identity.applied,false);assert.equal(sends,2)
})
