import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {join,dirname} from 'node:path'
import {existsSync,readFileSync,writeFileSync,appendFileSync,mkdirSync,mkdtempSync,rmSync,realpathSync,lstatSync,readdirSync} from 'node:fs'
import {createSocialWrites,writeHints} from '../src/social-write.js'
import {serviceResult} from '../src/tool-results.js'
import {checkToolOutput} from '../src/tool-output.js'
const adapter=new URL('../bili-cover-probe.local.mjs',import.meta.url)
const hash=b=>createHash('sha256').update(b).digest('hex')
const ref='id-'+'a'.repeat(24),uid='123',canary='PRIVATE_DIAGNOSTIC_SENTINEL'
// Loaded only in a temporary test process. No real identity, package, or transport.
function fake(mode,canary){
  let nav=0
  globalThis.fetch=async(url,opt)=>{
    if(opt.redirect!=='error')throw Error('redirect')
    const response=data=>({ok:true,json:async()=>({code:0,data})})
    if(url==='https://api.bilibili.com/x/web-interface/nav'&&(!opt.method||opt.method==='GET')){
      appendFileSync('calls','N');nav++
      return response({isLogin:true,mid:mode==='wrong'||mode==='switched'&&nav===2?777:123})
    }
    if(url!=='https://member.bilibili.com/x/vu/web/cover/up'||opt.method!=='POST'){appendFileSync('calls','X');throw Error(canary)}
    appendFileSync('calls','C')
    if(opt.body.get('csrf')!==canary||!opt.body.get('cover').startsWith('data:image/png;base64,iVBORw0KGgo'))throw Error(canary)
    if(mode==='lost')throw Error(canary)
    if(mode==='reject')return {ok:true,json:async()=>({code:-400,message:canary})}
    if(mode==='missing')return response({image_url:canary})
    if(mode==='credentials')return response({url:`https://${canary}@i0.hdslb.com/a.png`})
    if(mode==='spoof')return response({url:`//i0.hdslb.com.evil.invalid/${canary}`})
    if(mode==='other')return response({url:`//privatecanary.hdslb.com/${canary}`})
    if(mode==='dns')return response({url:`//${canary}.hdslb.com/a.png`})
    return response({url:`//I0.BILIIMG.COM/bfs/${canary}.png?token=${canary}`})
  }
}
async function setup(t,mode='normal'){
  const {coverProbeUnit}=await import('../src/bili-cover-probe.js')
  const root=realpathSync(process.cwd()),dir=mkdtempSync(join(root,'.probe-test-')),box=join(dir,'outbox.local')
  t.after(()=>{if(dirname(dir)===root&&realpathSync(dir)===dir&&!lstatSync(dir).isSymbolicLink())rmSync(dir,{recursive:true})})
  mkdirSync(box)
  function put(name,s){writeFileSync(join(dir,name),s);return hash(s)}
  put('package.json',JSON.stringify({type:'module'}))
  const probe=put('bili-cover-probe.local.mjs',readFileSync(adapter))
  const env=put('env.js',["import {appendFileSync} from 'node:fs'",'export function loadEnvFile(){',`(${fake.toString()})('${mode}','${canary}')`,'}'].join('\n'))
  const config=put('config.js',`export const getFullCookieString=()=>'mock',loadConfig=()=>({sessdata:'fake',bili_jct:'${canary}'})`)
  put('bili-publish.local.json',JSON.stringify({probe,env,config}))
  const native={executable:process.execPath,sha256:hash(readFileSync(process.execPath)),script:join(dir,'index.js'),scriptHash:put('index.js','// fake')}
  const png=Buffer.alloc(32);png.write('89504e470d0a1a0a',0,'hex')
  const manifest={uid,coverSHA256:put('outbox.local/demo.png',png),title:'原片',desc:'含 AI 生成内容',tid:231,tags:['技术'],videoSHA256:'b'.repeat(64)}
  const args={packageId:'demo',manifestSHA256:put('outbox.local/demo.json',JSON.stringify(manifest))}
  const sentinel='sent-'+uid+'-'+manifest.videoSHA256
  for(const ext of ['.lock','.receipt.jsonl'])put('outbox.local/'+sentinel+ext,'unchanged')
  const probeBinding=coverProbeUnit(native,dir),state={answer:'allowed-once',prompts:0},binding={key:'ordinary',publish:{key:'pub'},coverProbe:probeBinding}
  const cfg={nativeIdentities:[JSON.stringify({platform:'bilibili',name:'fixture',ref,uid,enabled:true})],toolsetGrants:['on:module:bili','on:module:bili:'+ref,'on:write:bili:pub:publish:'+ref]}
  const bindings={bili:binding},api=createSocialWrites({config:cfg,bindings,approve:async(_,detail)=>{state.prompts++;state.detail=detail;state.hook?.();return state.answer}})
  const call=async(extra={})=>serviceResult(await api({action:'write',service:'bili',tool:'cover_probe',account:ref,args,...extra},{agent:{session:{id:'mock'}},signal:AbortSignal.timeout(7000)}),{approvalAvailable:true,requested:!!extra.requestOnce})
  const calls=()=>existsSync(join(dir,'calls'))?readFileSync(join(dir,'calls'),'utf8'):''
  const untouched=()=>{assert.equal(readdirSync(box).length,4);for(const ext of ['.lock','.receipt.jsonl'])assert.equal(readFileSync(join(box,sentinel+ext),'utf8'),'unchanged')}
  return {dir,box,args,calls,call,untouched,state,cfg,bindings,probeBinding}
}
const run=existsSync(adapter)?test:test.skip,ask={requestOnce:true}
run('probe has an isolated key, checks fresh consent and never reads a video or writes the publication lock',async t=>{
  const x=await setup(t),key=x.probeBinding.key
  assert.notEqual(key,'pub');assert.equal(writeHints(x.bindings)[0].tools.find(t=>t.name==='cover_probe').key,key)
  x.cfg.toolsetGrants.push('on:write:bili:'+key+':cover_probe:'+ref)
  const list=await x.call({action:'writes'});assert.equal(list.items.find(t=>t.tool==='cover_probe').access,'authorization_required')
  assert.equal((await x.call()).nextAction,'request_once');assert.equal(x.calls(),'')
  const r=await x.call(ask);assert.equal(r.ok,true);assert.equal(r.result.state,'cover_diagnosed');assert.equal(r.result.trust,'unverified');assert.equal(r.result.host,'i0.biliimg.com')
  assert.deepEqual(checkToolOutput('mnemos_service',r),{ok:true,errors:[]});assert.ok(!JSON.stringify(r).includes(canary))
  assert.match(x.state.detail,/不投稿/);assert.match(x.state.detail,/封面 SHA256/);assert.equal(x.state.prompts,1)
  assert.equal((await x.call()).nextAction,'request_once');assert.equal(x.calls(),'NCN');x.untouched()
})
run('invalid arguments, unauthorized, disabled or revoked probe cannot send',async t=>{
  const x=await setup(t)
  for(const fields of [{url:'https://invalid'},{packageId:'../demo'},{manifestSHA256:'0'.repeat(64)},{video:true}])assert.equal((await x.call({...ask,args:{...x.args,...fields}})).code,'INVALID_ARGUMENTS')
  x.state.answer='denied';assert.equal((await x.call(ask)).code,'APPROVAL_DENIED');assert.equal(x.state.prompts,1)
  x.state.answer='allowed-once';x.state.hook=()=>x.cfg.toolsetGrants.push('off:module:bili')
  assert.equal((await x.call(ask)).ok,false);assert.equal((await x.call(ask)).code,'WRITE_DISABLED');assert.equal(x.calls(),'');x.untouched()
})
for(const mode of ['switched','wrong','lost','reject','missing','credentials','dns'])run('probe failure does not leak or replay: '+mode,async t=>{
  const x=await setup(t,mode),r=await x.call(ask)
  assert.equal(x.calls(),mode==='wrong'?'N':'NCN');assert.equal(r.ok,false);assert.equal(r.canRequestOnce,false)
  if(mode!=='wrong')assert.equal(r.nextAction,'verify_result')
  assert.ok(!JSON.stringify(r).includes(canary)&&!JSON.stringify(r).includes('evil.invalid'));x.untouched()
})
for(const file of ['outbox.local/demo.png','bili-cover-probe.local.mjs','config.js'])run('changed after approval: '+file,async t=>{
  const x=await setup(t);x.state.hook=()=>appendFileSync(join(x.dir,file),'changed')
  assert.equal((await x.call(ask)).ok,false);assert.equal(x.calls(),'');x.untouched()
})
run('a disabled probe leaf blocks approval and does not affect publish',async t=>{
  const x=await setup(t),leaf='write:bili:'+x.probeBinding.key+':cover_probe'
  x.cfg.toolsetGrants.push('off:'+leaf+':'+ref)
  assert.equal((await x.call(ask)).code,'WRITE_DISABLED');x.cfg.toolsetGrants.pop()
  x.cfg.toolsetGrants.push('off:'+leaf)
  assert.equal((await x.call(ask)).code,'WRITE_DISABLED')
  assert.equal((await x.call({action:'writes'})).items.find(t=>t.tool==='publish').access,'direct')
  assert.equal(x.calls(),'');assert.equal(x.state.prompts,0);x.untouched()
})
run('a probe grant cannot allow publication; concurrent requests share the service guard',async t=>{
  const x=await setup(t);x.cfg.toolsetGrants.pop();x.cfg.toolsetGrants.push('on:write:bili:'+x.probeBinding.key+':cover_probe:'+ref)
  assert.equal((await x.call({action:'writes'})).items.find(t=>t.tool==='publish').access,'authorization_required')
  const pending=x.call(ask);assert.equal((await x.call(ask)).code,'BUSY')
  assert.equal((await pending).ok,true);assert.equal(x.state.prompts,1);assert.equal(x.calls(),'NCN');x.untouched()
})
run('raw host-like content cannot pass through the gateway boundary',async t=>{
  const x=await setup(t)
  for(const host of ['127.0.0.1','//i0.hdslb.com/x','i0.hdslb.com?token=secret','i0.hdslb.com:443','user@i0.hdslb.com','i0.hdslb.com.evil.com','privatecanary.hdslb.com','secret-host.evil.com','evil.com','i0.bilifake.com']){
    x.probeBinding.run=async(_,ctx)=>{ctx.verifyPrincipal(null);ctx.beforeWrite();ctx.verifyPrincipal(null);return {host}}
    const r=await x.call(ask);assert.equal(r.ok,false,host);assert.equal(r.nextAction,'verify_result');assert.ok(!JSON.stringify(r).includes(host))
  }
  x.untouched()
})
for(const [mode,host] of [['other','privatecanary.hdslb.com'],['spoof','i0.hdslb.com.evil.invalid']])run('unknown DNS is fingerprinted, never echoed: '+mode,async t=>{
  const x=await setup(t,mode),r=await x.call(ask)
  assert.deepEqual(r.result,{acknowledged:true,state:'cover_host_redacted',hostSHA256:hash(host)})
  assert.ok(!JSON.stringify(r).includes(host));assert.equal(x.calls(),'NCN');x.untouched()
})
run('child and parent display policy agree; no endpoint or video capability is added',async()=>{
  const {safeProbeHost}=await import('../src/bili-cover-probe.js')
  const source=readFileSync(adapter,'utf8'),rule=source.split('\n').find(s=>s.includes('.test(host)')).trim()
  assert.ok(rule.startsWith('if(!/'));assert.ok(safeProbeHost.toString().includes(rule.slice(4,rule.indexOf('.test(host)'))))
  assert.equal((source.match(/fetch\(/g)??[]).length,2)
  assert.doesNotMatch(source,/preupload|\.mp4|add\/v3|publishUnit|loadMedia|reserve\(|journal\(/i)
})
