import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
const ref='id-'+'a'.repeat(24),exec={agent:{session:{id:'suite'}}}
const profile=enabled=>JSON.stringify({ref,uid:'42',name:'test',platform:'site',enabled})
const fixture=(multi=false,approve,extra=[])=>{
 let calls=0,shown;const config={nativeIdentities:[profile(true)],toolsetGrants:[]}
 const tools=['read','other'].map(name=>({name,description:name,auth:'required',risk:'read',returns:'text',params:{}}))
 const source={platform:'site',key:'source@1',service:{id:'source',version:'1',description:'source',adapter:'plugin',enabled:true,tools},probe:true,run:(t,a,ctx)=>{calls++;ctx.verifyPrincipal(null);return 'result'}}
 const sets=new Map([['source',source]]);sets.bindings=(multi?['alpha','beta']:['alpha']).map(id=>({id,description:'same label',routes:{read:'source:read',other:'source:other'}})).concat(extra)
 const api=createServiceGateway({approve,config,toolsets:sets,onToolsets:v=>shown=v})
 const q=(service='alpha',action='call',tool='read')=>api({service,action,account:ref,...(action==='call'?{tool}: {})},exec)
 return {api,q,config,shown,count:()=>calls}
}
const keys=(id='alpha')=>['module:'+id,'tool:'+id+':source@1:read','module:'+id+':'+ref,'tool:'+id+':source@1:read:'+ref]
test('global, module, tool, identity, identity module and identity tool intersect for list and execution',async()=>{
 const s=fixture();for(let bits=0;bits<64;bits++){
  s.config.nativeIdentities=[profile(!!(bits&16))];s.config.externalModulesEnabled=!!(bits&32)
  s.config.toolsetGrants=keys().filter((_,i)=>bits&(1<<i)).map(k=>'on:'+k)
  for(const route of ['alpha','source']){
   const result=await s.q(route);assert.equal(result.ok,bits===63,route+':'+bits)
   const allowed=await s.q(route,'permissions');assert.equal(allowed.items?.length??0,bits===63?1:0)
  }
 }assert.equal(s.count(),2)
})
test('old grant can be independently suspended at any gate; no union with another account',async()=>{
 const s=fixture(),legacy='allow:source@1:read:'+ref;s.config.toolsetGrants=[legacy];assert.ok((await s.q()).ok)
 for(const key of keys()){s.config.toolsetGrants=[legacy,'off:'+key];assert.equal((await s.q()).ok,false);assert.equal((await s.q('source')).ok,false)}
 s.config.toolsetGrants=keys().map(k=>'on:'+k.replace(ref,'id-'+'b'.repeat(24)));assert.equal((await s.q()).ok,false)
})
test('two business modules share one account and source without leaking grants or falling back to direct dispatch',async()=>{
 const s=fixture(true);s.config.toolsetGrants=keys().map(k=>'on:'+k)
 assert.ok((await s.q()).ok);assert.equal((await s.q('beta')).ok,false);assert.equal((await s.q('source')).ok,false)
 assert.equal((await s.q('beta','permissions')).items.length,0);assert.equal((await s.q('alpha','permissions')).items.length,1)
 s.config.toolsetGrants.push(...keys('beta').map(k=>'on:'+k));assert.ok((await s.q('beta')).ok)
 assert.equal((await s.q('alpha','call','other')).ok,false)
})
test('discovery retains gated tools and usage, annotates per-account access without dispatch',async()=>{
 const s=fixture(true);s.config.toolsetGrants=keys().map(k=>'on:'+k)
 for(const action of ['search','inspect','import']){
  const list=async(service,extra={})=>{const r=await s.api({action,service,...extra},exec);assert.ok(r.ok,action+':'+r.code);return r.items}
  const items=await list('alpha',{account:ref});assert.equal(items.length,2)
  const read=items.find(x=>x.tool==='read'),other=items.find(x=>x.tool==='other')
  assert.equal(read.access,'direct');assert.equal(other.access,'authorization_required')
  if(action==='import')assert.deepEqual(other.params,{})
  assert.equal((await list('alpha')).find(t=>t.tool==='read').requiresAccount,true)
  assert.ok((await list('beta',{account:ref})).every(t=>t.access==='authorization_required'))
  assert.ok((await list('alpha',{account:'unknown'})).every(t=>t.access==='authorization_required'))
 }
 assert.equal(s.count(),0);s.config.toolsetGrants.push('off:module:alpha')
 const closed=await s.api({action:'import',service:'alpha',account:ref,tools:['read']},exec)
 assert.equal(closed.items[0].access,'authorization_required');assert.deepEqual(closed.items[0].params,{})
 assert.equal((await s.q()).ok,false);assert.equal(s.count(),0)
})
test('temporary account approval is per call, never a machine grant',async()=>{
 let response,asks=0,after=()=>{}
 const s=fixture(false,async(e,service,account,tool,scope)=>{asks++;assert.equal(scope.module,'alpha');assert.equal(scope.uid,'42');after();return response})
 s.config.toolsetGrants=keys().filter(k=>k.startsWith('module:')).map(k=>'on:'+k)
 const req={action:'call',service:'alpha',account:ref,tool:'read'}
 const call=()=>s.api({...req,requestOnce:true},exec)
 assert.equal((await s.api(req,exec)).code,'APPROVAL_REQUIRED');assert.equal(asks,0)
 for(response of ['allowed',true,undefined,'denied'])assert.equal((await call()).code,'APPROVAL_DENIED')
 assert.equal(s.count(),0);response='allowed-once';assert.ok((await call()).ok);assert.equal(s.count(),1)
 assert.equal((await s.api(req,exec)).code,'APPROVAL_REQUIRED');assert.deepEqual((await s.q('alpha','permissions')).items,[])
 after=()=>s.config.toolsetGrants.push('off:module:alpha');assert.equal((await call()).ok,false)
 const total=asks;assert.equal((await call()).ok,false);assert.equal(asks,total);assert.equal(s.count(),1)
 s.config.nativeIdentities=[profile(false)];assert.equal((await call()).code,'ACCOUNT_REVOKED');assert.equal(asks,total)
})
test('independent account card: no auto-grant, custom input, stale answer or host approval fallback',async()=>{
 const {accountConsent}=await import('../src/account-consent.js');let machine=0,reply,previous,question
 const ctx={get:key=>key==='approval'?{request(){machine++;return 'allowed-once'}}:{ask:async request=>{question=request.questions[0];return reply?.(question)}}}
 const ask=()=>accountConsent(ctx,exec,'test')
 assert.equal(await ask(),'denied');reply=q=>({answers:[{id:q.id,selected:[],custom:q.intent.approve}]});assert.equal(await ask(),'denied')
 reply=q=>({answers:[{id:q.id,selected:[q.intent.reject]}]});assert.equal(await ask(),'denied')
 reply=q=>previous={answers:[{id:q.id,selected:[q.intent.approve]}]};assert.equal(await ask(),'allowed-once')
 reply=()=>previous;assert.equal(await ask(),'denied');assert.equal(machine,0)
})
test('hidden projections preserve named authority, live revocation and one-shot approval across levels',async()=>{
 let asked;const s=fixture(true,async(e,a,b,c,scope)=>{asked=scope;return 'allowed-once'},[
  {id:'mix',description:'mixed',inherit:true,routes:{one:'alpha:read',two:'beta:read',ambiguous:'source:read'}},
  {id:'video',description:'video',inherit:true,routes:{clip:'mix:one'}},
  {id:'partial',description:'partial',inherit:['clip'],routes:{clip:'alpha:read',own:'source:other'}},
  {id:'loop',description:'loop',inherit:true,routes:{clip:'loop:clip'}}])
 assert.deepEqual(s.shown[0].tools[0].links.map(x=>x.id),['alpha','beta'])
 assert.deepEqual(s.shown[0].tools[1].links.map(x=>x.id),['alpha','beta','partial'])
 s.config.toolsetGrants=keys('mix').map(k=>'on:'+k);assert.equal((await s.q('mix','call','one')).ok,false)
 s.config.toolsetGrants=keys().map(k=>'on:'+k)
 assert.deepEqual((await s.q('mix','permissions')).items.map(t=>t.tool),['one'])
 assert.ok((await s.q('video','call','clip')).ok);assert.ok((await s.q('partial','call','clip')).ok)
 assert.equal((await s.q('mix','call','two')).ok,false);assert.equal((await s.q('mix','call','ambiguous')).ok,false)
 assert.equal((await s.q('loop','call','clip')).ok,false)
 s.config.toolsetGrants.push('off:'+keys()[3]);assert.equal((await s.q('video','call','clip')).code,'APPROVAL_REQUIRED')
 assert.equal((await s.q('video','import')).items[0].access,'authorization_required')
 assert.ok((await s.api({action:'call',service:'video',tool:'clip',account:ref,requestOnce:true},exec)).ok)
 assert.equal(asked.module,'alpha');assert.equal((await s.q('video','permissions')).items.length,0)
 s.config.toolsetGrants.push('off:module:alpha');assert.equal((await s.q('video','call','clip')).code,'PERMISSION_DENIED')
})
test('pipeline preserves source, never shares one-shot approval or runs later steps',async()=>{
 let approvals=0;const s=fixture(false,async()=>{approvals++;return 'allowed-once'},[{id:'bundle',description:'bundle',inherit:true,routes:{alias:'alpha:read'}}])
 s.config.toolsetGrants=keys().filter(k=>k.startsWith('module:')).map(k=>'on:'+k)
 const row={service:'bundle',tool:'alias',account:ref}
 const out=await s.api({action:'pipeline',steps:[{...row,id:'a',requestOnce:true},{...row,id:'b'},{...row,id:'c',requestOnce:true}]},exec)
 assert.equal(out.failedStep,'b');assert.equal(out.code,'APPROVAL_REQUIRED');assert.equal(out.steps[1].originService,'source');assert.equal(out.steps[1].originTool,'read')
 assert.equal(out.steps[2].status,'skipped');assert.equal(approvals,1);assert.equal(s.count(),1)
})
