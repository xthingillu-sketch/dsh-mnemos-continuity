import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,lstatSync,rmSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {publishUnit} from '../src/bili-publish.js'
import {createSocialWrites} from '../src/social-write.js'
import {checkToolOutput} from '../src/tool-output.js'
import {serviceResult} from '../src/tool-results.js'
const adapter=new URL('../bili-publish.local.mjs',import.meta.url)
const run=existsSync(adapter)?test:test.skip
const hash=x=>createHash('sha256').update(x).digest('hex')
const uid='123',account='id-'+'e'.repeat(24),bvid='BV1234567890',canary='PRIVATE_TEST_SENTINEL'
// Executed only in a temporary child. No real environment loader, account, network or outbox.
function installFake(scenario,canary){
  let probes=0
  if(scenario==='partIdle'||scenario==='partAck'){
    const original=globalThis.setTimeout
    globalThis.setTimeout=(fn,ms,...args)=>original(fn,[90000,120000].includes(ms)?25:ms,...args)
  }
  globalThis.fetch=async (url,opt)=>{
    const u=new URL(url),p=u.pathname
    const response=(j,status=200)=>({ok:status<300,status,json:async()=>j,arrayBuffer:async()=>new ArrayBuffer(0)})
    const data=x=>response({code:0,data:x})
    if(p==='/x/web-interface/nav')return data({mid:++probes===3&&scenario==='postcheck'?456:123,isLogin:true})
    if(p.endsWith('/archive/pre')&&scenario==='precheck')return response({code:-101,message:canary})
    if(p.endsWith('/archive/pre'))return data({typelist:[{children:[{id:231}]}],neutral_mark:{marks:['作者声明：该视频使用人工智能合成技术']}})
    if(p==='/x/web/archives')return data({arc_audits:[]})
    if(p==='/preupload'){
      if(scenario==='init')return response({OK:0,code:-7,message:canary})
      return response({OK:1,endpoint:'//upos-a.bilivideo.com',upos_uri:'upos://demo.mp4',auth:canary,biz_id:12,chunk_size:262144})
    }
    if(p==='/demo.mp4'){
      if(u.searchParams.has('uploads'))writeFileSync('opened.marker','1',{flag:'wx'})
      if(opt.method==='PUT'){
        if(scenario!=='partIdle')for await(const block of opt.body){if(!block.length)throw Error(canary)}
        if(['partIdle','partAck'].includes(scenario))return new Promise((_,reject)=>{
          opt.signal.addEventListener('abort',()=>reject(opt.signal.reason),{once:true})
        })
        if(scenario==='partHang')return new Promise(()=>setInterval(()=>{},10000))
        if(scenario==='badAck')return new Response(canary)
        return response({},scenario==='chunk'?503:200)
      }
      if(u.searchParams.has('uploads'))return scenario==='open'?response({OK:0,code:-10}):response({OK:1,upload_id:canary})
      if(scenario==='merge')return response({OK:0,code:-8,message:canary})
      return response({OK:1,key:'/demo.mp4'})
    }
    if(p.endsWith('/cover/up')){
      if(scenario==='cover')return response({code:-9,message:canary})
      if(scenario==='coverMissing')return data({image_url:'//i0.hdslb.com/'+canary})
      if(scenario==='coverNoData')return response({code:0,data:null})
      if(scenario==='coverHost')return data({url:'//i0.hdslb.com.evil.invalid/'+canary})
      if(scenario==='coverArchive')return data({url:'https://archive.biliimg.com/bfs/archive/'+canary+'.jpg'})
      if(scenario==='coverSibling')return data({url:'https://other.biliimg.com/bfs/archive/'+canary+'.jpg'})
      if(scenario==='coverProtocol')return data({url:'//i0.hdslb.com/bfs/archive/'+canary+'.png'})
      if(scenario==='coverHttp')return response({message:canary},502)
      if(scenario==='coverJson')return {ok:true,json:async()=>{throw SyntaxError(canary)}}
      if(scenario==='timeout')throw Object.assign(Error(canary),{name:'TimeoutError'})
      return data({url:'https://i0.hdslb.com/cover.png'})
    }
    if(p.endsWith('/add/v3')){
      if(scenario==='coverArchive'&&JSON.parse(opt.body).cover!=='https://archive.biliimg.com/bfs/archive/'+canary+'.jpg')throw Error(canary)
      // The marker simulates the server receiving the one and only final request.
      writeFileSync('submitted.marker','1',{flag:'wx'})
      if(scenario==='rejected')return response({code:-400,message:canary})
      if(scenario==='opaque')return response({code:canary,message:canary})
      if(scenario==='unknown')return response({code:777777,message:canary})
      if(scenario==='lateExit')process.exitCode=1
      if(scenario==='stuck')setInterval(()=>{},10000)
      if(scenario==='json')return {ok:true,status:200,json:async()=>{throw SyntaxError(canary)}}
      if(scenario==='codeOnly')return response({code:-101,message:canary})
      if(scenario==='lost')throw Error(canary)
      if(scenario==='exit')process.exit(1)
      if(scenario==='bad')return response({code:0,data:{aid:7,bvid:canary}})
      if(scenario==='server')return response({code:-500,message:canary},502)
      if(scenario==='conflict')return response({code:-400,data:{bvid:'BV1234567890',aid:7}})
      return data({bvid:'BV1234567890',aid:7,message:canary})
    }
    throw Error(canary)
  }
}
function fixture(t,scenario){
  const root=realpathSync(process.cwd()),dir=mkdtempSync(join(root,'.receipt-test-')),box=join(dir,'outbox.local')
  t.after(()=>{if(dirname(dir)===root&&realpathSync(dir)===dir&&!lstatSync(dir).isSymbolicLink())rmSync(dir,{recursive:true})})
  mkdirSync(box)
  const pins={};function put(f,s){writeFileSync(join(dir,f),s);return hash(s)}
  pins.adapter=put('bili-publish.local.mjs',readFileSync(adapter))
  pins.env=put('env.js',["import {writeFileSync} from 'node:fs'",'export function loadEnvFile(){',`(${installFake.toString()})('${scenario}','${canary}')`,'}'].join('\n'))
  pins.config=put('config.js',`export const getFullCookieString=()=>'${canary}',loadConfig=()=>({sessdata:'mock',bili_jct:'${canary}'})`)
  put('package.json',JSON.stringify({type:'module'}));put('bili-publish.local.json',JSON.stringify(pins))
  const pub=publishUnit({executable:process.execPath,sha256:hash(readFileSync(process.execPath)),script:join(dir,'index.js'),scriptHash:put('index.js','// fixture')},dir)
  const vid=Buffer.alloc(32),png=Buffer.alloc(32);vid.write('ftyp',4);png.write('89504e470d0a1a0a',0,'hex')
  const manifest={title:'测试',desc:'含 AI 生成内容',uid,tid:231,tags:['技术'],videoSHA256:put('outbox.local/demo.mp4',vid),coverSHA256:put('outbox.local/demo.png',png)}
  const args={packageId:'demo',manifestSHA256:put('outbox.local/demo.json',JSON.stringify(manifest))}
  const config={nativeIdentities:[JSON.stringify({platform:'bilibili',name:'fixture',ref:account,uid,enabled:true})],toolsetGrants:['on:module:bili','on:module:bili:'+account]}
  const api=createSocialWrites({config,bindings:{bili:{key:'old',publish:pub}},approve:async()=>'allowed-once'})
  const call=async()=>serviceResult(await api({action:'write',service:'bili',tool:'publish',account,args,requestOnce:true},{agent:{session:{id:'offline'}},signal:AbortSignal.timeout(['stuck','partHang'].includes(scenario)?2400:8000)}),{requested:true})
  return {call,box,manifest,opened:()=>existsSync(join(dir,'opened.marker')),submitted:()=>existsSync(join(dir,'submitted.marker'))}
}
const cases=[
  ['coverArchive',null,'submitted'],['coverSibling','cover','not_submitted'],
  ['coverNoData','cover','not_submitted'],['coverMissing','cover','not_submitted'],['coverHost','cover','not_submitted'],['coverProtocol',null,'submitted'],
  ['coverHttp','cover','not_submitted',null,502],['coverJson','cover','not_submitted'],
  ['partIdle','chunk','not_submitted'],['partAck','chunk','not_submitted'],
  ['badAck','chunk','not_submitted'],['partHang','chunk','not_submitted'],
  ['stuck','finish','unconfirmed'],['json','submit','unconfirmed'],['codeOnly','submit','rejected',-101],
  ['open','open','not_submitted',-10],['unknown','submit','unconfirmed',777777],['opaque','submit','unconfirmed'],['lateExit','finish','unconfirmed'],
  ['init','preupload','not_submitted',-7],['chunk','chunk','not_submitted',null,503],['merge','complete','not_submitted',-8],
  ['cover','cover','not_submitted',-9],['timeout','cover','not_submitted'],['rejected','submit','rejected',-400],
  ['lost','submit','unconfirmed'],['exit','submit','unconfirmed'],['bad','submit','unconfirmed'],['server','submit','unconfirmed',null,502],
  ['conflict','submit','unconfirmed'],['postcheck','postcheck','unconfirmed'],['ok',null,'submitted']
 ]
for(const [scenario,step,outcome,platformCode,httpStatus] of cases)run('isolated gateway receipt: '+scenario,async t=>{
  const x=fixture(t,scenario),r=await x.call()
  assert.equal(x.submitted(),outcome!=='not_submitted');assert.equal(r.ok,outcome==='submitted')
  if(!r.ok){
    assert.equal(r.failedStep,step);assert.equal(r.outcome,outcome);assert.equal(r.canRequestOnce,false)
    assert.equal(r.nextAction,'verify_result');assert.equal(r.code,'WRITE_UNCONFIRMED')
    if(platformCode!=null)assert.equal(r.result.platformCode,platformCode)
    if(httpStatus)assert.equal(r.result.httpStatus,httpStatus)
    if(scenario==='opaque')assert.equal(r.result.platformCode,undefined)
    if(['timeout','stuck'].includes(scenario))assert.equal(r.result.kind,'timeout')
    if(scenario==='json')assert.equal(r.result.kind,'invalid_json')
  }else assert.equal(r.result.bvid,bvid)
  assert.deepEqual(checkToolOutput('mnemos_service',r),{ok:true,errors:[]})
  const names=readdirSync(x.box);assert.equal(names.filter(n=>n.endsWith('.lock')).length,1)
  const logName=names.find(n=>n.endsWith('.receipt.jsonl'));assert.ok(logName)
  const path=join(x.box,logName),log=readFileSync(path,'utf8')
  assert.ok(!JSON.stringify(r).includes(canary)&&!log.includes(canary)&&!log.includes('https:'))
  const events=log.trim().split('\n').map(l=>JSON.parse(l));assert.equal(events.at(-1).outcome,outcome)
  assert.equal(events.some(e=>e.outcome==='submit_possible'),x.submitted())
  if(step==='cover'){
    assert.equal(x.opened(),false);assert.ok(!events.some(e=>['open','chunk','complete','submit'].includes(e.step)))
    const reason={coverSibling:'cover_host',coverNoData:'cover_data',coverHost:'cover_host',coverMissing:'cover_missing',coverJson:'invalid_json',coverHttp:'http'}[scenario]
    if(reason)assert.equal(r.result.kind,reason)
    if(scenario==='coverHost'){const again=await x.call();assert.equal(again.nextAction,'verify_result');assert.equal(readFileSync(path,'utf8'),log)}
  }
  if(['coverProtocol','coverArchive'].includes(scenario)){
    assert.equal(x.opened(),true);assert.equal(events.filter(e=>e.step==='cover').length,1)
    assert.ok(events.findIndex(e=>e.step==='open')>events.findIndex(e=>e.step==='cover'))
  }
  if(step==='chunk'){
    assert.equal(r.result.chunks,1);assert.equal(r.result.confirmedBytes,0)
    assert.ok(events.some(e=>e.part===1&&e.state==='started'&&e.bytes===32))
    if(scenario==='partHang')assert.equal(r.result.timeoutScope,'operation')
    else if(['partIdle','partAck'].includes(scenario)){
      assert.equal(r.result.kind,'timeout');assert.equal(r.result.timeoutScope,scenario==='partIdle'?'idle':'ack')
      assert.equal(r.result.part,1);assert.equal(r.result.produced,scenario==='partIdle'?0:32)
      assert.ok(events.some(e=>e.state===r.result.timeoutScope+'_timeout'))
    }else assert.ok(events.some(e=>e.state==='failed'&&e.part===1))
  }
  if(scenario==='ok')assert.ok(events.some(e=>e.state==='confirmed'&&e.confirmedBytes===32&&e.confirmed===1))
  if(['postcheck','stuck','lateExit','ok'].includes(scenario))assert.ok(events.some(e=>e.bvid===bvid&&e.aid===7))
  if(scenario==='lost'){const again=await x.call();assert.equal(again.nextAction,'verify_result');assert.equal(readFileSync(path,'utf8'),log)}
})
run('precheck failure carries only the numeric code and never creates a send marker',async t=>{
  const x=fixture(t,'precheck'),r=await x.call()
  assert.equal(r.ok,false);assert.equal(r.failedStep,'category');assert.equal(r.nextAction,'stop')
  assert.equal(r.result.platformCode,-101);assert.equal(x.submitted(),false)
  assert.ok(!JSON.stringify(r).includes(canary));assert.equal(readdirSync(x.box).length,3)
})
run('existing journal is never clobbered; cannot dispatch without evidence',async t=>{
  const x=fixture(t,'ok'),path=join(x.box,`sent-${uid}-${x.manifest.videoSHA256}.receipt.jsonl`)
  writeFileSync(path,'original',{flag:'wx'});const r=await x.call()
  assert.equal(r.ok,false);assert.equal(x.submitted(),false);assert.equal(r.result.kind,'journal')
  assert.equal(readFileSync(path,'utf8'),'original');assert.equal((await x.call()).nextAction,'verify_result')
})
