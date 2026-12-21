import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
import {checkToolOutput} from '../src/tool-output.js'
const exec={agent:{session:{id:'fixture'}}}
const tool={name:'lookup',risk:'read',description:'查询作品',returns:'匹配作品',params:{q:{type:'string',required:true,description:'查询词'}}}
const moduleA={id:'media',adapter:'plugin',enabled:true,version:'1',description:'媒体目录',tools:[tool]}
const request={action:'call',service:'media',tool:'lookup',args:{q:'term'}}
const make=(fn,options={})=>createServiceGateway({catalog:[moduleA],providers:new Map([['media',fn]]),...options})
test('offline discovery never dispatches or registers tools; selective import and pagination',async()=>{
  let calls=0
  const api=make(()=>++calls,{catalog:[moduleA,ollamaCatalog]})
  const list=await api({action:'list'})
  assert.equal(list.items.length,2);assert.ok(checkToolOutput('mnemos_service',list).ok)
  assert.doesNotMatch(JSON.stringify(list),/lookup|params|127[.]0/)
  assert.equal((await api({action:'search',query:'作品'})).items[0].tool,'lookup')
  const minimal=await api({action:'inspect',service:'media'})
  assert.equal(minimal.items[0].params,undefined)
  assert.deepEqual((await api({action:'import',service:'media'})).items[0].params,tool.params)
  assert.deepEqual((await api({action:'import',service:'ollama',tools:['models']})).items.map(t=>t.tool),['models'])
  assert.equal((await api({action:'import',service:'media',tools:['missing']})).ok,false)
  assert.equal(calls,0)
  const many=createServiceGateway({catalog:Array.from({length:21},(_,i)=>({...moduleA,id:'s'+i}))})
  const p=await many({action:'list'});assert.equal(p.nextOffset,20);assert.equal((await many({action:'list',offset:p.nextOffset})).items.length,1)
})
test('invalid, disabled, stale and unauthored calls never dispatch',async()=>{
  let n=0;const api=make(()=>++n)
  for(const arg of [{action:'register'},{...request,service:'else'},{...request,tool:'other'},{...request,version:'0'},{...request,url:'else'},{...request,args:{q:7}},{...request,args:{}},{...request,args:{q:'term',extra:1}},{...request,args:{q:'sk-'+'a'.repeat(30)}}])assert.equal((await api(arg,exec)).ok,false)
  assert.equal((await api(request)).code,'NO_SESSION')
  assert.equal((await make(()=>++n,{catalog:[{...moduleA,enabled:false}]})(request,exec)).code,'DISABLED')
  for(const catalog of [[moduleA,moduleA],[{...moduleA,tools:[{...tool,risk:'write'}]}],[{...ollamaCatalog,origin:'https://example.com'}],'bad'])assert.equal((await createServiceGateway({catalog})({action:'list'})).code,'INVALID_REGISTRY')
  assert.equal(n,0)
})
test('direct plugin call is scoped, bounded and source labeled',async()=>{
  const logs=[];const api=make((name,args,ctx)=>({name,term:args.q,sid:ctx.sessionId,password:'private'}),{audit:v=>logs.push(v)})
  const r=await api(request,exec);assert.equal(r.result.sid,'fixture');assert.equal(r.source,'external');assert.equal(r.result.term,'term')
  assert.ok(checkToolOutput('mnemos_service',r).ok);assert.doesNotMatch(JSON.stringify(r),/private/);assert.doesNotMatch(JSON.stringify(logs),/term|fixture/)
  for(const reply of [()=>{throw Error('private')},()=> 'x'.repeat(13000),()=> 'sk-'+'z'.repeat(36)])assert.equal((await make(reply)(request,exec)).ok,false)
})
test('timeout or cancellation does not allow overlapping unfinished work',async()=>{
  const wait=Promise.withResolvers();const api=make(()=>wait.promise,{timeoutMs:30})
  const keep=setTimeout(()=>{},1000)
  try{assert.equal((await api(request,exec)).code,'TIMEOUT');assert.equal((await api(request,exec)).code,'BUSY')}finally{wait.resolve('done');clearTimeout(keep)}
  const ctl=new AbortController();const canceled=make((n,a,{signal})=>new Promise(resolve=>signal.addEventListener('abort',resolve)))
  const p=canceled(request,{...exec,signal:ctl.signal});await Promise.resolve();ctl.abort();assert.equal((await p).code,'CANCELED')
})
test('loopback JSON GET and MCP handshake; reject redirects, oversize and RPC errors',async t=>{
  const events=[];const server=createServer(async(req,res)=>{
    events.push(req.url);res.setHeader('content-type','application/json')
    if(req.url.startsWith('/lookup?'))return res.end(JSON.stringify({q:new URL(req.url,'http://localhost').searchParams.get('q')}))
    if(req.url.startsWith('/large?'))return res.end('x'.repeat(70000))
    if(req.url.startsWith('/move?')){res.writeHead(302,{location:'/lookup?q=other'});return res.end()}
    if(req.method!=='POST'){res.writeHead(400);return res.end()}
    let body='';for await(const chunk of req)body+=chunk
    const msg=JSON.parse(body);events.push(msg.method)
    if(!msg.id){res.writeHead(202);return res.end()}
    const result=msg.id===1?{protocolVersion:'2025-06-18',capabilities:{tools:{}}}:{content:[],structuredContent:msg.params.arguments,isError:req.url==='/bad'}
    res.end(JSON.stringify({id:msg.id,jsonrpc:'2.0',result}))
  });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close())
  const invoke=async(adapter,path)=>createServiceGateway({catalog:[{...moduleA,adapter,origin:'http://127.0.0.1:'+server.address().port,
    ...(adapter==='mcp'?{path}:{tools:[{...tool,path}]})}]})(request,exec)
  assert.equal((await invoke('http','/lookup')).result.q,'term')
  for(const path of ['/move','/large'])assert.equal((await invoke('http',path)).ok,false)
  assert.ok(!events.includes('/lookup?q=other'))
  assert.equal((await invoke('mcp','/mcp')).result.q,'term')
  assert.deepEqual(events.slice(-6),['/mcp','initialize','/mcp','notifications/initialized','/mcp','tools/call'])
  assert.equal((await invoke('mcp','/bad')).ok,false)
})
test('description copies cannot relax validation; keys with embedded secrets are not exposed',async()=>{
  const api=make(()=>({access_token:'private',nested:{clientSecret:'private'}}))
  const view=await api({action:'import',service:'media'});view.items[0].params.q.required=false
  assert.equal((await api({...request,args:{}},exec)).code,'INVALID_ARGUMENTS')
  assert.doesNotMatch(JSON.stringify(await api(request,exec)),/private/)
})
test('invalid registry options and empty search cannot broaden discovery',async()=>{
  assert.equal((await make(()=>0)({action:'search',query:'   '})).ok,false)
  assert.equal((await createServiceGateway({catalog:[{...moduleA,allowWrite:true}]})({action:'list'})).code,'INVALID_REGISTRY')
})
test('CLI only executes pinned binary and fixed argument vector',async()=>{
  const sha256=createHash('sha256').update(await readFile(process.execPath)).digest('hex')
  const cli={...moduleA,adapter:'cli',executable:process.execPath,sha256,tools:[{...tool,params:{},argv:['--version']}]}
  const api=createServiceGateway({catalog:[cli]});const input={...request,args:{}}
  assert.equal((await api(request,exec)).code,'INVALID_ARGUMENTS')
  assert.equal((await api(input,exec)).result,process.version)
  assert.equal((await createServiceGateway({catalog:[{...cli,sha256:'0'.repeat(64)}]})(input,exec)).ok,false)
})
test('pipeline keeps step, origin and reason; stops at first error and does not leak arguments',async()=>{
 let calls=0;const api=make(()=>++calls)
 const step=id=>({id,service:'media',tool:'lookup',args:{q:'private fixture'}})
 const steps=[step('first'),{...step('middle'),args:{}},step('last')]
 const r=await api({action:'pipeline',steps},exec)
 assert.equal(r.code,'INVALID_ARGUMENTS');assert.equal(r.failedStep,'middle');assert.equal(calls,1)
 assert.deepEqual(r.steps.map(x=>x.status),['ok','failed','skipped']);assert.equal(r.steps[1].index,2)
 assert.equal(r.steps[1].originService,'media');assert.match(r.reason,/q/);assert.ok(!JSON.stringify(r).includes('private fixture'))
 assert.equal((await api({...request,args:{}},exec)).reason,r.reason)
 assert.equal(r.reason,'缺少必填参数 q');assert.equal((await api({...request,args:{q:1}},exec)).reason,'参数 q 应为 string')
 const good=await api({action:'pipeline',steps:[step('a'),step('b')]},exec);assert.ok(good.ok);assert.deepEqual(good.result,{a:2,b:3})
 assert.equal((await api({action:'pipeline',steps:[step('a'),step('a')]},exec)).ok,false);assert.equal(calls,3)
})
test('pipeline never retries, never treats opaque adapter failure as success or exposes raw errors',async()=>{
 let calls=0;const api=make(()=>{calls++;throw Error('private diagnostic')})
 const a={id:'one',service:'media',tool:'lookup',args:{q:'x'}}
 const r=await api({action:'pipeline',steps:[a,{...a,id:'two'}]},exec)
 assert.equal(r.failedStep,'one');assert.ok(r.reason);assert.equal(calls,1);assert.ok(!JSON.stringify(r).includes('private diagnostic'))
})
test('named local recipe is distinct from single tools and cannot nest inside ad hoc batches',async()=>{
 const api=createServiceGateway({catalog:[ollamaCatalog],recipes:true,recipeDirectory:'test/fixtures/capabilities'}),service='recipes',tool='ollama_installed_and_running'
 const lookup=async query=>(await api({action:'search',query},exec)).items.map(x=>x.tool)
 assert.equal((await lookup('已安装'))[0],'models');assert.equal((await lookup('已安装 运行中'))[0],tool)
 const info=(await api({action:'import',service,tools:[tool]},exec)).items[0]
 assert.equal(info.access,'direct');assert.equal(info.steps.length,2);assert.deepEqual(info.params,{})
 const out=await api({action:'pipeline',steps:[{id:'bad',service,tool}]},exec);assert.equal(out.code,'NESTED_PIPELINE')
})
