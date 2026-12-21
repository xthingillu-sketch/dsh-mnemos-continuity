import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {loadToolsets} from '../src/toolset.js'
import {createServiceGateway} from '../src/service-gateway.js'
const dir=mkdtempSync(join(tmpdir(),'native-')),script=join(dir,'client.mjs')
writeFileSync(script,"const [verb,...args]=process.argv.slice(2);console.log(JSON.stringify(verb==='who'?{subject:args[0]}:{verb,args}))")
const digest=f=>createHash('sha256').update(readFileSync(f)).digest('hex')
const op={name:'lookup',description:'lookup',risk:'read',auth:'none',returns:'JSON',params:{q:{type:'string',description:'word',required:true}},argv:['lookup','--query',{param:'q'}]}
const src={id:'demo',kind:'cli',description:'fixture',executable:process.execPath,sha256:digest(process.execPath),script,scriptHash:digest(script),tools:[op]}
const native={...src,id:'personal',accounts:[{ref:'first',subject:'first'},{ref:'second',subject:'second'}],whoami:['who',{account:true}],tools:[{...op,auth:'required',argv:[...op.argv,'--user',{account:true}]}]}
const setup=(sources,aliases=[{id:'unified',description:'business',routes:{find:'demo:lookup',mine:'personal:lookup'}}])=>{
 const current=loadToolsets(JSON.stringify(sources)),config={toolsetGrants:[]};current.bindings=aliases
 let shown;const api=createServiceGateway({config,readToolsets:()=>current,onToolsets:x=>shown=x})
 const ask=(action,service,extra={})=>api({action,service,...extra},{agent:{session:{id:'test'}}})
 const grant=(id,account)=>config.toolsetGrants.push('allow:'+current.get(id).key+':lookup'+(account?':'+account:''))
 return {ask,current,config,grant,shown,call:(tool,extra={})=>ask('call','unified',{tool,args:{q:'demo value'},...extra})}
}
test('business routes share grants and dispatch exact cli arguments',async()=>{
 const {ask,current,grant,call,shown}=setup([src,native])
 assert.deepEqual((await ask('inspect','unified')).items.map(t=>t.tool),['find','mine'])
 assert.equal((await call('find')).code,'PERMISSION_DENIED');grant('demo')
 const out=await call('find');assert.ok(out.ok,out.code);assert.deepEqual(JSON.parse(out.result).args,['--query','demo value']);assert.equal(out.originService,'demo')
 assert.equal((await call('find',{args:{q:'--user'}})).ok,false);assert.equal((await call('find',{args:{q:'x',cmd:'run'}})).code,'INVALID_ARGUMENTS')
 assert.ok(!JSON.stringify(shown).includes(script));current.delete('demo');assert.equal((await call('find')).ok,false)
 assert.equal((await ask('inspect','unified')).items.length,1)
})
test('account permission and verified CLI principal are both mandatory',async()=>{
 const {grant,call,ask,config}=setup([src,native]);config.nativeIdentities=[identity('first'),identity('second')]
 const [first,second]=config.nativeIdentities.map(s=>JSON.parse(s).ref);grant('personal',first)
 assert.equal((await call('mine')).code,'ACCOUNT_REQUIRED');assert.equal((await call('mine',{account:second})).ok,false)
 const r=await call('mine',{account:first});assert.equal(r.ok,true,r.code);assert.equal(r.identity.subject,'first');assert.equal(r.identity.actualAccount,first);assert.equal(JSON.parse(r.result).args.at(-1),'first')
 assert.equal((await ask('accounts','unified')).items.length,2)
 const wrong=setup([{...native,accounts:[{ref:'first',subject:'different'}]}]);wrong.config.nativeIdentities=[identity('different')];wrong.grant('personal',first);assert.equal((await wrong.call('mine',{account:first})).code,'ACCOUNT_MISMATCH')
})
test('invalid templates and ambiguous CLI accounts fail closed',()=>{
 for(const row of [{...src,tools:[{...op,argv:[{param:'q'}]}]},{...native,whoami:[]},{...native,accounts:[native.accounts[0],native.accounts[0]]},{...native,tools:[{...op,auth:'required'}]}])assert.throws(()=>setup([row]))
})
test('module version changes on rebinding and stale calls cannot switch sources',async()=>{
 const {ask,current,call,grant}=setup([src,{...src,id:'other'}]);grant('demo');grant('other')
 const old=await ask('import','unified');assert.equal(old.items[0].originService,'demo')
 current.bindings=[{id:'unified',description:'changed',routes:{find:'other:lookup'}}]
 assert.equal((await call('find',{version:old.version})).code,'VERSION_MISMATCH')
 assert.equal((await call('find')).originService,'other')
 current.bindings[0].routes.find='unified:find';assert.equal((await call('find')).code,'UNKNOWN_SERVICE')
})
test('accounts on a second page are accessible through the business name',async()=>{
 const {ask,config}=setup([{...native,accounts:Array.from({length:24},(_,i)=>({ref:'acct'+i,subject:'acct'+i}))}])
 config.nativeIdentities=Array.from({length:24},(_,i)=>JSON.stringify({platform:'personal',name:'test',uid:'acct'+i,enabled:false,ref:'id-'+i.toString(16).padStart(24,'0')}))
 const next=await ask('accounts','unified',{offset:20});assert.equal(next.items.length,4)
})
const identity=(uid,enabled=true,platform='personal')=>JSON.stringify({platform,uid,name:'测试账号',enabled,ref:'id-'+(uid==='second'?'b':'a').repeat(24)})
test('no native login runs on a legacy grant alone; UID and account switch are live',async()=>{
 const {grant,call,ask,config,current}=setup([native]);grant('personal','first')
 assert.equal((await call('mine',{account:'first'})).ok,false)
 config.nativeIdentities=[identity('first',false)]
 const ref=JSON.parse(config.nativeIdentities[0]).ref
 const fire=()=>call('mine',{account:ref})
 grant('personal',ref);assert.equal((await fire()).ok,false)
 config.nativeIdentities=[identity('first')];const success=await fire();assert.ok(success.ok,success.code);assert.equal(success.identity.displayName,'测试账号');assert.equal(success.identity.actualAccount,ref)
 assert.equal((await ask('status','personal',{account:ref})).items[0].authentication,'unknown')
 config.nativeIdentities=[identity('first',true,'unrelated')];assert.equal((await fire()).ok,false)
 config.nativeIdentities=[identity('first'),identity('first')];assert.equal((await fire()).ok,false)
 config.nativeIdentities=[];assert.equal((await fire()).ok,false)
})
test('same platform UID shared between sources, execution permission stays separate',async()=>{
 const {ask,config,grant}=setup([{...native,platform:'site'},{...native,platform:'site',id:'other'}]);config.nativeIdentities=[identity('first',true,'site')]
 const ref=JSON.parse(config.nativeIdentities[0]).ref;grant('personal',ref)
 const params={tool:'lookup',account:ref,args:{q:'demo'}}
 assert.ok((await ask('call','personal',params)).ok);assert.equal((await ask('call','other',params)).code,'PERMISSION_DENIED')
})
test('MCP probes on same connection and never dispatches on wrong, missing or logged-out principal',async()=>{
 const mcp=join(dir,'native-mcp.mjs'),marker=join(dir,'dispatched')
 for(const [idx,profile] of [{uid:'second'},{nickname:'first'},{uid:'first',loggedIn:false},{uid:'first'}].entries()) {
  writeFileSync(mcp,[
   "import {createInterface} from 'node:readline';import {writeFileSync} from 'node:fs'",
   "let probed=false;for await (const line of createInterface({input:process.stdin})){const m=JSON.parse(line);if(!m.id)continue;let result",
   "if(m.method==='initialize')result={protocolVersion:'2025-06-18',capabilities:{tools:{}}}",
   "else if(m.method==='tools/list')result={tools:['who','lookup'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))}",
   "else if(m.params.name==='who'){probed=true;result={structuredContent:"+JSON.stringify(profile)+"}}",
   "else{if(!probed)process.exit(1);writeFileSync("+JSON.stringify(marker)+",'called');result={content:[{type:'text',text:'ok'}]}}",
   "console.log(JSON.stringify({id:m.id,jsonrpc:'2.0',result}))}"
  ].join('\n'))
  const spec={...src,script:mcp,scriptHash:digest(mcp),whoami:'who',platform:'personal',tools:[{name:'lookup',risk:'read',description:'test',params:{},auth:'required',returns:'text'}]};delete spec.kind
  const {config,call,grant}=setup([spec]);config.nativeIdentities=[identity('first')];const account=JSON.parse(config.nativeIdentities[0]).ref;grant('demo',account)
  const result=await call('find',{account,args:{}})
  if(idx===3){assert.ok(result.ok,result.code);assert.equal(result.identity.actualAccount,account);assert.equal(readFileSync(marker,'utf8'),'called')}
  else {assert.equal(result.code,idx===0?'ACCOUNT_MISMATCH':'IDENTITY_UNVERIFIED');assert.throws(()=>readFileSync(marker),{code:'ENOENT'})}
 }
})
test('current-only CLI verifies before and after read and denies external account changes',async()=>{
 const single={...src,platform:'personal',whoami:['who','first'],tools:[{...op,auth:'required'}]}
 const {call,config,grant}=setup([single]);config.nativeIdentities=[identity('first'),identity('second')]
 const [first,second]=config.nativeIdentities.map(r=>JSON.parse(r).ref);grant('demo',first);grant('demo',second)
 assert.ok((await call('find',{account:first})).ok);assert.equal((await call('find',{account:second})).code,'ACCOUNT_MISMATCH')
})
test('account change during read drops private result and clears actual identity',async()=>{
 const app=join(dir,'switch-user.mjs')
 writeFileSync(app,[
  "import {existsSync,writeFileSync} from 'node:fs'",
  "if(process.argv[2]==='who')console.log(JSON.stringify({subject:existsSync('switched')?'second':'first'}))",
  "else{writeFileSync('switched','yes');console.log('must-not-return')}"
 ].join('\n'))
 const single={...src,script:app,scriptHash:digest(app),platform:'personal',whoami:['who'],tools:[{...op,auth:'required'}]}
 const {call,config,grant}=setup([single]);config.nativeIdentities=[identity('first')]
 const account=JSON.parse(config.nativeIdentities[0]).ref;grant('demo',account)
 const out=await call('find',{account});assert.equal(out.code,'ACCOUNT_MISMATCH');assert.equal(out.result,undefined)
 assert.equal(out.identity.authentication,'unknown');assert.equal(out.identity.actualAccount,undefined);assert.equal(out.identity.subject,undefined)
})
test('direct subset is inherited by aliases without granting its sibling; removal refreshes live',async()=>{
 const mixed={...src,tools:[op,{...op,name:'other'}]},aliases=[{id:'unified',description:'demo',routes:{find:'demo:lookup',other:'demo:other'}}]
 const s=setup([{...mixed,direct:['lookup']}],aliases)
 assert.deepEqual(s.shown[0].tools.map(t=>t.name),['other'])
 assert.deepEqual((await s.ask('permissions','unified')).items.map(t=>t.tool),['find'])
 assert.ok((await s.call('find')).ok);assert.equal((await s.call('other')).code,'PERMISSION_DENIED')
 const original=loadToolsets(JSON.stringify([mixed])).get('demo');assert.equal(original.key,s.current.get('demo').key)
 s.current.set('demo',original);assert.equal((await s.call('find')).code,'PERMISSION_DENIED')
 assert.throws(()=>setup([{...native,direct:true}]))
})
test('hidden standalone projection retains source controls and direct tools remain direct',async()=>{
 const views=[{id:'unified',description:'collection',inherit:true,routes:{find:'demo:lookup'}}]
 const s=setup([src],views);assert.equal(s.shown[0].id,'demo');assert.equal(s.shown[0].tools[0].links,undefined)
 assert.equal((await s.call('find')).code,'PERMISSION_DENIED');s.grant('demo');assert.ok((await s.call('find')).ok)
 const d=setup([{...src,direct:true}],views);assert.deepEqual(d.shown,[]);assert.ok((await d.call('find')).ok)
})
