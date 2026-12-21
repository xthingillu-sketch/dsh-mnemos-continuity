import test from 'node:test'
import assert from 'node:assert/strict'
import {unlinkSync,writeFileSync,readFileSync,mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {liveDirectory,loadToolsets} from '../src/toolset.js'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
const dir=mkdtempSync(join(tmpdir(),'mnemos-sets-')),script=join(dir,'standalone.mjs')
const digest=f=>createHash('sha256').update(readFileSync(f)).digest('hex')
writeFileSync(script,[
  "import {createInterface} from 'node:readline'",
  "for await(const line of createInterface({input:process.stdin})){",
  " const m=JSON.parse(line);if(!m.id)continue",
  " const result=m.method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'summary',inputSchema:{type:'object',properties:{}}},{name:'publish',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:m.params.name}]}",
  " console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}))}",
] .join('\n'))
const manifest={id:'standalone',description:'demo',executable:process.execPath,sha256:digest(process.execPath),script,scriptHash:digest(script),tools:[{name:'summary',description:'read',auth:'optional',risk:'read',returns:'text',params:{}}]}
const exec={agent:{session:{id:'test'}}}
function setup(m=manifest){
 const sets=loadToolsets(JSON.stringify([m])),key=sets.get('standalone').key,config={toolsetImports:[key+':'+m.tools[0].name],toolsetGrants:[]}
 const api=createServiceGateway({config,toolsets:sets,catalog:[ollamaCatalog]})
 const invoke=(action,tool)=>api({service:'standalone',action,...(tool?{tool}:{})},exec)
 return {invoke,config,api,key}
}
test('standalone stdio can discover tools without starting the plugin, dispatch only reviewed names',async()=>{
 const {invoke,config,api,key}=setup()
 assert.ok((await api({action:'list'})).items.some(t=>t.service==='ollama'))
 config.toolsetImports=[key+':summary'];config.toolsetGrants=[key];assert.deepEqual((await invoke('inspect')).items.map(t=>t.tool),['summary'])
 assert.equal((await invoke('call','summary')).code,'PERMISSION_DENIED')
 config.toolsetGrants.push(key+':summary');const r=await invoke('call','summary')
 assert.equal(r.ok,true,r.code);assert.equal(r.result[0].text,'summary');assert.equal(r.identity.authentication,'unknown')
 assert.equal((await invoke('call','publish')).code,'UNKNOWN_TOOL');config.toolsetImports=[];assert.equal((await invoke('call','summary')).code,'PERMISSION_DENIED')
})
test('reject unpinned launch, shell fields, writes and duplicate names',()=>{
 for(const patch of [{scriptHash:''},{argv:['anything']},{tools:[{...manifest.tools[0],risk:'write'}]},{id:'bilibili'}])assert.throws(()=>setup({...manifest,...patch}))
})
test('source drift and missing tools fail closed',async()=>{
 for(const item of [{...manifest,scriptHash:'a'.repeat(64)},{...manifest,tools:[{...manifest.tools[0],name:'missing'}]}]){
 const {invoke,config,key}=setup(item),name=item.tools[0].name;config.toolsetGrants=['allow:'+key+':'+name]
 const out=await invoke('call',name);assert.equal(out.code,name==='missing'?'MCP_SCHEMA':'SOURCE_CHANGED');assert.ok(out.reason)
 }
})
test('reviewed tools auto-register; individual permissions default off and revoke live',async()=>{
 const {config,invoke,api,key}=setup({...manifest,tools:[...manifest.tools,{...manifest.tools[0],name:'second'}]})
 config.toolsetImports=[];config.toolsetGrants=[]
 assert.equal((await api({action:'list'})).items.find(x=>x.service==='standalone').count,2)
 for(const action of ['inspect','search','import'])assert.deepEqual((await invoke(action)).items.map(t=>t.tool),['summary','second'])
 assert.deepEqual((await invoke('permissions')).items,[]);assert.equal((await invoke('call','summary')).code,'PERMISSION_DENIED')
 config.toolsetGrants=['allow:'+key+':summary'];assert.equal((await invoke('call','summary')).ok,true)
 assert.deepEqual((await invoke('permissions')).items.map(t=>t.tool),['summary']);assert.equal((await invoke('call','second')).code,'PERMISSION_DENIED')
 config.toolsetGrants=[];assert.equal((await invoke('call','summary')).code,'PERMISSION_DENIED')
 config.externalModulesEnabled=false;assert.equal((await invoke('inspect')).code,'DISABLED')
})
test('legacy import or partial grants alone cannot authorize; changed version starts denied',async()=>{
 const {config,invoke,key}=setup();const id=key+':summary'
 for(const grants of [[],[key],[id]]){config.toolsetGrants=grants;assert.equal((await invoke('call','summary')).code,'PERMISSION_DENIED')}
 config.toolsetImports=[];config.toolsetGrants=[key,id];assert.equal((await invoke('call','summary')).code,'PERMISSION_DENIED')
 const changed=setup({...manifest,scriptHash:'b'.repeat(64)});assert.notEqual(changed.key,key)
 changed.config.toolsetGrants=['allow:'+id];assert.equal((await changed.invoke('call','summary')).code,'PERMISSION_DENIED')
})
test('live directory: insert, change, remove, malformed, recovery and no grants for new tools',async()=>{
 let current=new Map(),shown=[];const config={toolsetGrants:[]}
 const api=createServiceGateway({config,readToolsets:()=>current,onToolsets:rows=>shown=rows})
 const inspect=service=>api({action:'inspect',service},exec),service='standalone'
 const call=()=>api({action:'call',service,tool:'summary'},exec)
 assert.equal((await inspect(service)).code,'UNKNOWN_SERVICE')
 current=loadToolsets(JSON.stringify([manifest]));const key=current.get(service).key
 assert.ok((await inspect(service)).ok);assert.equal(shown[0].key,key);assert.ok(!JSON.stringify(shown).includes(script))
 assert.equal((await call()).code,'PERMISSION_DENIED');config.toolsetGrants=['allow:'+key+':summary']
 const other={...manifest,id:'other'};current=loadToolsets(JSON.stringify([other,manifest]));assert.ok((await call()).ok)
 current=loadToolsets(JSON.stringify([{...manifest,description:'changed'},other]));assert.equal((await call()).code,'PERMISSION_DENIED')
 current.delete(service);assert.equal((await call()).code,'UNKNOWN_SERVICE');assert.deepEqual(shown.map(x=>x.id),['other'])
 assert.equal((await api({action:'search',query:'standalone'})).items.length,0)
 current=null;assert.equal((await inspect('ollama')).code,'UNKNOWN_SERVICE');assert.equal(shown.length,0)
 current=loadToolsets(JSON.stringify([other]));assert.ok((await inspect('other')).ok)
})
test('remove while running aborts old route without dispatching replacement',async()=>{
 const current=loadToolsets(JSON.stringify([manifest])),route=current.get(manifest.id)
 let started;const ready=new Promise(resolve=>started=resolve)
 route.run=(_,args,{signal})=>new Promise(resolve=>{started(signal);signal.addEventListener('abort',()=>resolve('stale'))})
 const config={toolsetGrants:['allow:'+route.key+':summary']}
 const api=createServiceGateway({config,readToolsets:()=>current})
 const req={action:'call',service:manifest.id,tool:'summary'},pending=api(req,exec)
 const signal=await Promise.race([ready,pending.then(()=>null)]);assert.ok(signal)
 current.clear();api.refresh();assert.ok(signal.aborted);assert.equal((await pending).ok,false)
})
test('disk changes refresh without restart, stale revisions retry, display cannot authorize',async()=>{
 const target=join(dir,'live.json'),write=rows=>writeFileSync(target,JSON.stringify(rows))
 const value={toolsetGrants:[]};let revision=1,attempts=0,warnings=0
 const settings={describe:()=>[{ns:'dsh-mnemos',revision,value}],mutate:async(ns,ops,rev)=>{
   assert.equal(rev,revision);revision++;if(++attempts===1)throw Error('conflict')
   assert.deepEqual(ops.map(o=>o.path),[['toolsetDisplay']]);value.toolsetDisplay=ops[0].value
 }}
 const live=liveDirectory(()=>settings,()=>warnings++,target)
 const api=createServiceGateway({config:value,readToolsets:live.read,onToolsets:live.project})
 const query=()=>api({action:'inspect',service:manifest.id},exec)
 assert.equal((await query()).code,'UNKNOWN_SERVICE');write([manifest]);api.refresh()
 await live.flush();assert.equal(value.toolsetDisplay,undefined);await live.flush()
 const shown=JSON.parse(value.toolsetDisplay);assert.equal(shown.length,1);assert.deepEqual(Object.keys(shown[0].tools[0]),['name','description','auth'])
 assert.equal((await api({action:'call',service:manifest.id,tool:'summary'},exec)).code,'PERMISSION_DENIED')
 await live.flush();assert.equal(attempts,2)
 write([manifest,{...manifest,id:'broken',sha256:'wrong'}]);assert.ok((await query()).ok)
 writeFileSync(target,'[');assert.equal((await query()).code,'UNKNOWN_SERVICE');await live.flush();assert.equal(value.toolsetDisplay,'[]')
 assert.ok(warnings);write([manifest]);assert.ok((await query()).ok)
 unlinkSync(target);assert.equal((await query()).code,'UNKNOWN_SERVICE')
 const stop=live.start(api);stop();write([manifest]);assert.equal((await query()).code,'DISABLED')
})
test('explicit direct module has no settings but keeps discovery and invocation',async()=>{
 const row={...manifest,direct:true,tools:[{...manifest.tools[0],auth:'none'}]}
 const sets=loadToolsets(JSON.stringify([row]));let shown
 const config={},api=createServiceGateway({config,toolsets:sets,onToolsets:s=>shown=s})
 const q=(action,extra={})=>api({action,service:row.id,...extra},exec)
 assert.deepEqual(shown,[]);for(const action of ['search','inspect','import'])assert.equal((await q(action)).items[0].access,'direct')
 assert.equal((await q('call',{tool:'summary'})).ok,true)
 assert.equal((await q('call',{tool:'summary',account:'somebody'})).code,'ACCOUNT_NOT_APPLICABLE')
 config.externalModulesEnabled=false;assert.equal((await q('call',{tool:'summary'})).code,'DISABLED')
})
test('direct declaration rejects optional auth, unknown names, writes and malformed policy',()=>{
 for(const direct of [true,['missing'],['summary'],[],false,'all'])assert.throws(()=>setup({...manifest,direct}))
 for(const direct of [['missing'],['summary','summary'],false,'all',[]])assert.throws(()=>setup({...manifest,direct,tools:[{...manifest.tools[0],auth:'none'}]}))
 assert.throws(()=>setup({...manifest,direct:true,tools:[{...manifest.tools[0],auth:'none',risk:'write'}]}))
})
