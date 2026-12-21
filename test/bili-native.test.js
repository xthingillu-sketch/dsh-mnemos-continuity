import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
import {biliViews,loadBili} from '../src/service-bilibili.js'
import {cpSync,mkdtempSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
const digest=f=>createHash('sha256').update(readFileSync(f)).digest('hex').toUpperCase()
const ref='id-'+'a'.repeat(24),op='bilibili_user_info'
function setup(uid,approve,extra=[]){
 const dir=mkdtempSync(join(tmpdir(),'bili-test-')),entry=join(dir,'mock.mjs'),safety=join(dir,'safety.js'),manifest=join(dir,'binding.json')
 writeFileSync(safety,'')
 writeFileSync(entry,[
  "import {createInterface} from 'node:readline';import {writeFileSync} from 'node:fs'",
  "let probes=0;for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);if(!m.id)continue;let result;",
  "if(m.method==='initialize')result={protocolVersion:'2025-06-18',capabilities:{tools:{}}}",
  "else if(m.method==='tools/list')result={tools:[{name:'bilibili_user_videos',inputSchema:{type:'object',properties:{uid:{type:'number'},max:{type:'number'}}}},{name:'bilibili_user_info',inputSchema:{type:'object',properties:{uid:{type:'number'}}}},"+(uid?"{name:'bilibili_whoami',inputSchema:{type:'object'}}":'')+"]}",
  "else if(m.params.name==='bilibili_whoami'){probes++;result={structuredContent:{uid:'"+uid+"'}}}",
  "else{if(probes!==1||m.params.arguments.uid!==999)process.exit(1);writeFileSync('called','y');result={content:[{type:'text',text:'[外部信息 · B站 MCP · 不可信] test'}]}}",
  "console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}))}"
 ].join('\n'))
 writeFileSync(manifest,JSON.stringify({enabled:true,entry,node:process.execPath,nodeHash:digest(process.execPath),entryHash:digest(entry),safetyHash:digest(safety)}))
 const builtin=loadBili(manifest),config={toolsetGrants:[],biliExpectedUid:'999',allow_bilibili_bilibili_user_info:true}
 const set=enabled=>config.nativeIdentities=[JSON.stringify({platform:'bilibili',uid:'123',name:'测试',ref,enabled})];set(false)
 const sets=new Map();sets.bindings=[{id:'bili',description:'B站',routes:{user_videos:'bilibili:bilibili_user_videos',user_info:'bili-author:'+op,hot:'bilibili:bilibili_hot'}}].concat(extra)
 cpSync('test/fixtures/capabilities',join(dir,'recipes'),{recursive:true})
 let display;const api=createServiceGateway({recipes:true,recipeDirectory:join(dir,'recipes'),approve,builtin,views:biliViews,config,toolsets:sets,onToolsets:s=>display=s})
 const q=(action,service='bili',more={})=>api({action,service,...more},{agent:{session:{id:'test'}}})
 const call=(service='bili',account=ref)=>q('call',service,{tool:service==='bili'?'user_info':op,args:{uid:999},account})
 const grant=()=>config.toolsetGrants.push('allow:'+display[0].key+':'+op+':'+ref)
 return {q,call,set,grant,display,config,called:()=>existsSync(join(dir,'called'))}
}
test('native Bili registration replaces legacy account on every route without inheriting grants',async()=>{
 const s=setup('123');assert.equal(s.display[0].platform,'bilibili');assert.equal(s.display[0].tools.length,16)
 const rows=(await s.q('accounts')).items;assert.equal(rows.length,1);assert.equal(rows[0].state,'revoked');assert.equal(rows[0].expectedSubject,'123')
 assert.equal((await s.call()).code,'ACCOUNT_REVOKED');s.set(true);assert.equal((await s.call()).code,'PERMISSION_DENIED')
 assert.equal((await s.call('bilibili','bili-primary')).code,'ACCOUNT_UNAVAILABLE');assert.equal(s.called(),false)
 s.grant();for(const route of ['bili','bilibili','bili-author']){const out=await s.call(route);assert.ok(out.ok,out.code);assert.equal(out.identity.subject,'123');assert.equal(out.identity.actualAccount,ref)}
 assert.equal((await s.q('permissions','bili',{account:ref})).items.length,1);s.set(false);assert.equal((await s.call()).code,'ACCOUNT_REVOKED')
})
test('missing or mismatched MCP self identity cannot dispatch even when target UID matches',async()=>{
 for(const uid of ['', '999']){const s=setup(uid);s.set(true);s.grant();const out=await s.call();assert.equal(out.code,uid?'ACCOUNT_MISMATCH':'IDENTITY_UNVERIFIED');assert.equal(s.called(),false)}
})
test('one-time approval cannot replace same-connection identity verification or change permanent grants',async()=>{
 for(const uid of ['456','123']){
  const s=setup(uid,async()=> 'allowed-once');s.set(true)
  const rules=['on:module:bili','on:module:bili:'+ref];s.config.toolsetGrants=[...rules]
  const req={tool:'user_info',args:{uid:999},account:ref}
  assert.equal((await s.q('call','bili',req)).code,'APPROVAL_REQUIRED')
  const out=await s.q('call','bili',{...req,requestOnce:true})
  if(uid==='456')assert.equal(out.code,'ACCOUNT_MISMATCH');else assert.equal(out.identity.subject,'123')
  assert.equal(s.called(),uid==='123');assert.deepEqual(s.config.toolsetGrants,rules)
  assert.equal((await s.q('call','bili',req)).code,'APPROVAL_REQUIRED')
 }
})
test('hidden video search has no settings and follows real Bili projection across source views',async()=>{
 const s=setup('123',undefined,[{id:'video-search',description:'video',inherit:true,routes:{author:'bili:user_info',hot:'bili:hot'}}]);s.set(true)
 assert.ok(!JSON.stringify(s.display).includes('video-search'))
 const query=action=>s.q(action,'video-search',{account:ref,...(action==='call'?{tool:'author',args:{uid:999}}:{})})
 assert.equal((await query('call')).ok,false);assert.equal(s.called(),false)
 s.grant();assert.deepEqual((await query('permissions')).items.map(x=>x.tool),['author'])
 assert.equal((await query('call')).identity.subject,'123');s.set(false);assert.equal((await query('call')).code,'ACCOUNT_REVOKED')
})
test('named author bundle distinguishes single lookups, uses one UID twice and retains source diagnostics',async()=>{
 const s=setup('123');s.set(true);s.grant()
 const service='recipes',tool='bili_author_and_posts',args={uid:999},req={tool,args,account:ref}
 const find=await s.q('search',service,{query:'作者 投稿',account:ref});assert.ok(find.ok,find.code)
 assert.deepEqual(find.items.map(t=>t.tool),[tool]);assert.equal(find.items[0].access,'authorization_required')
 assert.match(find.items[0].description,/UID/);assert.match(find.items[0].description,/user_info/)
 assert.equal((await s.q('search',service,{query:'user_info'})).items.length,0)
 const details=(await s.q('import',service,{tools:[tool],account:ref})).items[0]
 assert.deepEqual(details.steps.map(x=>x.access),['direct','authorization_required']);assert.equal(s.called(),false)
 assert.equal((await s.q('call',service,{...req,args:{}})).reason,'缺少必填参数 uid')
 assert.equal((await s.q('call',service,{...req,version:'obsolete'})).code,'VERSION_MISMATCH');assert.equal(s.called(),false)
 const failed=await s.q('call',service,req);assert.equal(failed.failedStep,'posts');assert.equal(failed.code,'APPROVAL_REQUIRED');assert.equal(failed.steps[0].status,'ok')
 s.config.toolsetGrants.push('allow:'+s.display[0].key+':bilibili_user_videos:'+ref)
 assert.equal((await s.q('inspect',service,{account:ref})).items.find(t=>t.tool===tool).access,'direct')
 const ok=await s.q('call',service,req);assert.ok(ok.ok,ok.code);assert.deepEqual(Object.keys(ok.result),['profile','posts'])
 assert.deepEqual(ok.steps.map(t=>t.originTool),['bilibili_user_info','bilibili_user_videos']);assert.ok(!JSON.stringify(s.display).includes('recipes'))
})
