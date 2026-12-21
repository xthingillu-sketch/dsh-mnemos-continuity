import {ServiceFault} from '../src/service-pipeline.js'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync,mkdtempSync,writeFileSync,unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
const definition={name:'local_health',source:'sample',revision:1,tags:['设备概况'],purpose:'设备概况｜输入设备名，返回状态和容量。',alternative:'只看容量用 sample.size。',inputs:['device'],steps:[['state','state','运行状态'],['size','size','剩余容量']]}
function setup(handler,reviewRecipe){
 const dir=mkdtempSync(join(tmpdir(),'mnemos-caps-')),path=join(dir,'local_health.json'),log=[]
 copyFileSync('test/fixtures/capabilities/ollama_installed_and_running.json',join(dir,'ollama_installed_and_running.json'))
 const tools=['state','size'].map(name=>({name,description:name,auth:'none',risk:'read',returns:'text',params:{device:{type:'string',required:true,description:'设备名'}}}))
 const row={key:'sample@1',service:{id:'sample',description:'test',enabled:true,adapter:'plugin',version:'1',tools},run:(name,args)=>{log.push(name);return handler?handler(name,args):args.device}}
 const config={toolsetGrants:['on:module:sample','on:tool:sample:sample@1:state','on:tool:sample:sample@1:size']}
 const session={id:'test'},clock={now:Date.now()}
 const api=createServiceGateway({catalog:[ollamaCatalog],recipes:true,reviewRecipe,recipeClock:()=>clock.now,recipeDirectory:dir,config,toolsets:new Map([['sample',row]])})
 const ask=(action,extra={})=>api({service:'recipes',action,...extra},{agent:{session}})
 const call=extra=>ask('call',{tool:'local_health',args:{device:'demo'},...extra})
 const save=d=>writeFileSync(path,JSON.stringify(d))
 return {ask,call,save,log,config,path,dir,session,clock}
}
test('same gateway discovers, runs, updates and retires a declaration without granting any extra rights',async()=>{
 const s=setup();const find=()=>s.ask('search',{query:'设备概况'})
 assert.equal((await find()).items.length,0);s.save(definition);assert.equal((await find()).items.length,1)
 const {version}=await s.ask('import',{tools:['local_health']});const result=await s.call({version});assert.deepEqual(result.result,{state:'demo',size:'demo'})
 s.save({...definition,revision:2});assert.equal((await s.call({version})).code,'VERSION_MISMATCH')
 s.config.toolsetGrants.pop();const fail=await s.call();assert.equal(fail.failedStep,'size');assert.equal(fail.code,'PERMISSION_DENIED')
 unlinkSync(s.path);assert.equal((await find()).items.length,0);assert.equal((await s.call()).code,'UNKNOWN_TOOL');assert.deepEqual(s.log,['state','size','state'])
})
test('a declaration cannot supply executable, auth, identity or approval; invalid updates retire only that recipe',async()=>{
 const s=setup();s.save(definition);assert.ok((await s.call()).ok)
 for(const patch of [{requestOnce:true},{account:'self'},{direct:true},{command:'x'},{source:'recipes'},{inputs:[]},{steps:[['x','state','a'],['x','size','b']]}]){s.save({...definition,...patch});assert.equal((await s.call()).code,'UNKNOWN_TOOL')}
 assert.equal(s.log.length,2)
})
test('duplicate purpose, same operation under a different name and vague summaries are rejected with diagnostics',async()=>{
 const s=setup();s.save(definition)
 const check=async(other,code)=>{
  const {readRecipes}=await import('../src/service-recipes.js')
  writeFileSync(join(s.path,'..','duplicate.json'),JSON.stringify({...definition,name:'duplicate',...other}))
  const issues=[];const plans=readRecipes(x=>typeof x==='string',join(s.path,'..'),issues)
  assert.equal(plans.filter(x=>x.source==='sample').length,1);assert.ok(issues.some(x=>x.code===code),JSON.stringify(issues))
 }
 await check({purpose:'综合工具'},'UNCLEAR_PURPOSE')
 await check({purpose:'运行总览｜输入设备名，返回已用容量和状态。'},'DUPLICATE_PLAN')
 await check({steps:[['first','different','状态'],['second','size','容量']]},'DUPLICATE_PURPOSE')
})
test('single-purpose search stays narrow; rejecting a bad recipe exposes only a safe diagnostic',async()=>{
 const s=setup();s.save(definition)
 assert.equal((await s.ask('search',{query:'sample.size'})).items.length,0)
 assert.equal((await s.ask('search',{query:'设备概况'})).items[0].tool,'local_health')
 s.save({...definition,command:'not public'});const response=await s.ask('status')
 assert.ok(response.items.some(x=>x.name==='local_health'&&x.code==='INVALID_DEFINITION'))
 assert.ok(!JSON.stringify(response).includes('not public'));assert.equal(s.log.length,0)
})
const chained={...definition,steps:[...definition.steps,['tail','size','复查']],flow:{size:{bind:{device:['state','items',0,'name']}}}}
test('field mapping is typed data, never an authority or a raw command',async()=>{
 const s=setup((name,args)=>name==='state'?{items:[{name:'mapped'}]}:args.device);s.save(chained)
 const out=await s.call();assert.equal(out.ok,true);assert.deepEqual([out.result.size,out.result.tail],['mapped','demo'])
 const info=(await s.ask('import',{tools:['local_health']})).items[0];assert.deepEqual(info.steps[1].dependsOn,['state'])
 for(const value of [true,{},null,'-x','a\nb']){
  const x=setup(()=>({items:[{name:value}]}));x.save(chained);const r=await x.call()
  assert.equal(r.code,'BINDING_TYPE');assert.equal(r.failedStep,'size');assert.deepEqual(x.log,['state'])
 }
})
test('optional failure skips dependent optional work, continues independent steps and reports partial',async()=>{
 const s=setup((name,args)=>{if(name==='state')throw new ServiceFault('HTTP_FAILED');return args.device})
 s.save({...chained,flow:{state:{optional:true},size:{...chained.flow.size,optional:true}}});const r=await s.call()
 assert.equal(r.ok,false);assert.equal(r.outcome,'partial');assert.equal(r.failedStep,'state');assert.equal(r.steps[1].code,'DEPENDENCY_FAILED');assert.deepEqual(r.result,{tail:'demo'})
 assert.deepEqual(s.log,['state','size']);assert.ok(!JSON.stringify(r).includes('private'))
 s.save({...chained,flow:{state:{optional:true},...chained.flow}});const blocked=await s.call();assert.equal(blocked.outcome,'failed');assert.equal(blocked.steps[2].status,'skipped')
})
test('missing result field identifies the producer; authority failures always stop even optional steps',async()=>{
 const s=setup();s.save(chained);const x=await s.call();assert.equal(x.code,'BINDING_MISSING');assert.match(x.reason,/state/)
 s.config.toolsetGrants.push('off:tool:sample:sample@1:state');s.save({...definition,flow:{state:{optional:true}}})
 const r=await s.call();assert.equal(r.code,'PERMISSION_DENIED');assert.equal(r.outcome,'failed');assert.equal(r.steps[1].status,'skipped');assert.deepEqual(s.log,['state'])
})
test('cycles, unknown steps, authority fields, reserved paths and invalid flow options reject at registration',async()=>{
 const s=setup();for(const flow of [{state:{dependsOn:['size']}},{bad:{}},{size:{optional:'yes'}},{size:{bind:{account:['state','name']}}},{size:{bind:{device:['state','constructor']}}},{size:{bind:{device:['size','name']}}}]){
  s.save({...definition,flow});assert.equal((await s.call()).code,'UNKNOWN_TOOL');assert.ok((await s.ask('status')).items.some(x=>x.code==='INVALID_FLOW'))
 }assert.equal(s.log.length,0)
})
test('unclassified provider error must not be downgraded into optional success',async()=>{
 const s=setup(()=>{throw Error('unknown')});s.save({...definition,flow:{state:{optional:true}}});const r=await s.call()
 assert.equal(r.outcome,'failed');assert.deepEqual(s.log,['state']);assert.equal(r.steps[1].status,'skipped')
})
test('a missing optional field is recoverable without using the original argument as fallback',async()=>{
 const s=setup();s.save({...chained,flow:{size:{...chained.flow.size,optional:true}}});const r=await s.call()
 assert.equal(r.outcome,'partial');assert.equal(r.code,'BINDING_MISSING');assert.deepEqual(s.log,['state','size']);assert.equal(r.result.tail,'demo')
})
const proposal={definition,why:'复用设备状态与容量联查',example:{device:'demo'},fixtures:{state:'ready',size:'ok'}}
test('proposal must pass a synthetic run and isolated review; version history survives a fresh gateway',async()=>{
 let seen=0;const s=setup(undefined,async data=>{seen++;assert.equal(data.definition.name,definition.name);assert.ok(!('fixtures' in data));return 'approve'})
 const propose=args=>s.ask('propose',{args})
 assert.equal((await propose({...proposal,verdict:'approve'})).code,'INVALID_INPUT')
 assert.equal((await propose({...proposal,example:{}})).code,'INVALID_ARGUMENTS')
 assert.equal((await propose({...proposal,fixtures:{}})).code,'FIXTURE_REQUIRED');assert.equal(seen,0)
 const initial=await propose(proposal);assert.ok(initial.ok,initial.code);assert.equal(seen,1);assert.deepEqual(s.log,[])
 assert.equal((await s.call()).ok,true);assert.equal((await propose(proposal)).code,'REVISION_CONFLICT')
 const next=await propose({...proposal,definition:{...definition,revision:2}});assert.ok(next.ok,next.code)
 const fresh=createServiceGateway({recipes:true,recipeDirectory:s.dir})
 const history=await fresh({action:'history',service:'recipes',tool:definition.name},{agent:{session:{id:'fresh'}}});assert.deepEqual(history.items.map(x=>x.revision),[2,1]);assert.ok(history.items[0].active)
 assert.ok(!JSON.stringify(history).includes('demo'));assert.equal((await s.ask('history',{tool:'../path'})).ok,false)
})
test('denied, missing and stale approvals never publish or overwrite another revision',async()=>{
 for(const [review,code] of [[undefined,'REVIEW_UNAVAILABLE'],[async()=> 'reject','REVIEW_REJECTED'],[async()=>true,'REVIEW_UNAVAILABLE']]){
  const s=setup(undefined,review);assert.equal((await s.ask('propose',{args:proposal})).code,code);assert.equal((await s.call()).code,'UNKNOWN_TOOL')
 }
 const s=setup(undefined,async()=>{s.save({...definition,revision:8});return 'approve'})
 assert.equal((await s.ask('propose',{args:proposal})).code,'REVISION_CONFLICT');assert.equal((await s.call()).ok,true)
})
test('review stream must finish normally, match the exact definition, and have no tools',async()=>{
 const {reviewWithModel}=await import('../src/recipe-review.js')
 const check=(decision,kind='stop')=>reviewWithModel({async *stream(req){
  assert.ok(!req.tools);assert.equal(req.messages.length,1)
  yield {type:'text-delta',text:JSON.stringify(decision)};yield {type:'finish',reason:{kind}}
 }},{provider:'fixture',model:'fixture'},{definition})
 const yes={name:definition.name,verdict:'approve',steps:['state','size']}
 assert.equal(await check(yes),'approve');assert.equal(await check({...yes,steps:['state']}),undefined)
 await assert.rejects(check(yes,'error'));assert.equal(await check({...yes,verdict:'reject'}),'reject')
})
test('competing approvals for the same version produce a single winner',async()=>{
 let resolve;const barrier=new Promise(r=>resolve=r);let n=0
 const s=setup(undefined,async()=>{if(++n===2)resolve();await barrier;return 'approve'})
 const results=await Promise.all([1,2].map(()=>s.ask('propose',{args:proposal})))
 assert.equal(results.filter(r=>r.ok).length,1);assert.equal(results.find(r=>!r.ok).code,'REVISION_CONFLICT')
})
const reusable={...definition,reuseSeconds:30}
test('explicit resume reuses an immutable scalar prefix once and statistics persist without input or output',async()=>{
 let broken=true;const s=setup(name=>{if(name==='size'&&broken)throw new ServiceFault('HTTP_FAILED');return 'private-output'})
 s.save(reusable);const first=await s.call();assert.ok(first.checkpoint);assert.equal(first.failedStep,'size')
 broken=false;const resume={checkpoint:first.checkpoint};const r=await s.call(resume)
 assert.ok(r.ok,r.code);assert.equal(r.steps[0].status,'reused');assert.deepEqual(s.log,['state','size','size'])
 assert.equal((await s.call(resume)).code,'CHECKPOINT_INVALID')
 const fresh=createServiceGateway({recipes:true,recipeDirectory:s.dir})
 const stats=await fresh({action:'stats',service:'recipes',tool:definition.name},{agent:{session:{id:'test'}}})
 assert.equal(stats.items[0].attempts,2);assert.equal(stats.items[0].reused,1);assert.equal(stats.items[0].errors.HTTP_FAILED,1);assert.equal(stats.items[0].complete,1)
 assert.ok(!/demo|private-output/.test(JSON.stringify(stats)))
})
test('resume refuses changed input, policy, revision, expired state or different session',async()=>{
 for(const change of ['input','policy','revision','expiry','session']){
  const s=setup(name=>{if(name==='size')throw new ServiceFault('HTTP_FAILED');return 'ready'})
  s.save(reusable);const {checkpoint}=await s.call();assert.ok(checkpoint)
  if(change==='policy')s.config.toolsetGrants.push('off:tool:sample:sample@1:state')
  if(change==='revision')s.save({...reusable,revision:2})
  if(change==='expiry')s.clock.now+=31000
  if(change==='session')s.session.id='other'
  const r=await s.call({checkpoint,...(change==='input'?{args:{device:'other'}}:{})});assert.equal(r.code,'CHECKPOINT_INVALID');assert.equal(s.log.length,2)
 }
})
test('no opt-in, file references and unclassified errors never create a checkpoint',async()=>{
 for(const [d,value,code] of [[definition,'ready','HTTP_FAILED'],[reusable,'C:/private/output','HTTP_FAILED'],[reusable,'ready','FAILED']]){
  const s=setup(name=>{if(name==='size')throw new ServiceFault(code);return value});s.save(d);const r=await s.call();assert.equal(r.failedStep,'size');assert.ok(!r.checkpoint)
 }
})
test('a replacement must be present, is disclosed and never dispatched automatically',async()=>{
 const s=setup();s.save({...definition,replacedBy:'ollama_installed_and_running'})
 const r=await s.call();assert.equal(r.code,'RECIPE_REPLACED');assert.match(r.reason,/ollama_installed_and_running/);assert.equal(s.log.length,0)
 assert.equal((await s.ask('search',{query:'设备概况'})).items.length,0)
 s.save({...definition,replacedBy:'missing'});assert.equal((await s.call()).ok,true)
})
test('failed storage never masks a successful business result or leaks its contents',async()=>{
 const s=setup();s.save(definition);writeFileSync(join(s.dir,'.usage'),'unreadable')
 const r=await s.call();assert.equal(r.ok,true);assert.ok(r.statsWarning);assert.equal((await s.ask('stats')).code,'STATS_UNAVAILABLE')
})
test('recovery cannot be delegated through arbitrary calls and permission loss prevents reuse',async()=>{
 const s=setup(name=>{if(name==='size')throw new ServiceFault('HTTP_FAILED');return 'ok'});s.save(reusable)
 const r=await s.call();assert.ok(r.checkpoint);const next=await s.call({requestOnce:true,checkpoint:r.checkpoint});assert.equal(next.code,'CHECKPOINT_INVALID');assert.equal(s.log.length,2)
 const other=await s.ask('call',{service:'sample',tool:'state',args:{device:'demo'},checkpoint:r.checkpoint});assert.equal(other.code,'INVALID_INPUT');assert.equal(s.log.length,2)
})
