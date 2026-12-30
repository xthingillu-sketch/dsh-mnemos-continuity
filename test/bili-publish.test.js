import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync,rmSync,realpathSync,lstatSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {createSocialWrites,writeHints} from '../src/social-write.js'
import {serviceResult} from '../src/tool-results.js'
import {publishUnit,readPackage,reserve} from '../src/bili-publish.js'
const hash=x=>createHash('sha256').update(x).digest('hex')
const uid='123',ref='id-'+'c'.repeat(24),exec={agent:{session:{id:'demo'}}}
const fixture={uid,title:'校验',tid:231,tags:['测试'],desc:'含 AI 生成内容。',videoSHA256:'a'.repeat(64),coverSHA256:'b'.repeat(64)}
function setup(t){
  const p=mkdtempSync(join(process.cwd(),'.publish-test-')),payload=JSON.stringify(fixture)
  const resolved=realpathSync(p)
  t.after(()=>{if(realpathSync(p)===resolved&&resolved.startsWith(realpathSync(process.cwd())+join('/','.publish-test-'))&&!lstatSync(p).isSymbolicLink())rmSync(resolved,{recursive:true})})
  writeFileSync(join(p,'demo.json'),payload)
  const account={platform:'bilibili',name:'mock',uid,ref,enabled:true}
  const grants=['on:module:bili','on:module:bili:'+ref,'on:write:bili:old:reply:'+ref,'off:write:bili:old:delete_comment']
  const config={nativeIdentities:[JSON.stringify(account)],toolsetGrants:grants}
  const state={prompts:0,sent:0,answer:'denied'}
  const publish={key:'new',prepare:(args,id)=>readPackage(p,args,id),async run(pkg,ctx){
    ctx.verifyPrincipal(state.mismatch?'ACCOUNT_MISMATCH':null);ctx.beforeWrite();state.sent++
    if(state.uncertain)throw Error();ctx.verifyPrincipal(null);return {state:'submitted',aid:22,bvid:'BV1234567890'}
  }}
  const bindings={bili:{key:'old',publish}}
  const input={action:'write',service:'bili',account:ref,tool:'publish',args:{packageId:'demo',manifestSHA256:hash(payload)}}
  const api=createSocialWrites({bindings,config,approve:async(_e,detail)=>{state.prompts++;state.detail=detail;state.hook?.();return state.answer}})
  const call=(extra={})=>api({...input,...extra},exec)
  return {grants,bindings,state,call,p,input}
}
test('no adapter, no publish; old grants are not publication authority',async t=>{
  const x=setup(t),keys=async()=>Object.fromEntries((await x.call({action:'writes'})).items.map(v=>[v.tool,v.access]))
  assert.equal((await keys()).reply,'direct');assert.equal((await keys()).delete_comment,'disabled')
  x.grants.push('on:write:bili:old:publish:'+ref);assert.equal((await keys()).publish,'authorization_required')
  const hints=writeHints(x.bindings)[0];assert.equal(hints.key,'old');assert.equal(hints.tools.find(t=>t.name==='publish').key,'new')
  assert.equal((await x.call()).code,'APPROVAL_REQUIRED');assert.equal(x.state.sent,0)
  x.grants.push('off:write:bili:new:publish');assert.equal((await x.call({requestOnce:true})).code,'WRITE_DISABLED');assert.equal(x.state.prompts,0)
  delete x.bindings.bili.publish;assert.equal(Object.keys(await keys()).length,6);assert.equal((await x.call()).code,'UNKNOWN_OPERATION')
})
test('publication: pinned manifest and account; no path, secret, or free-form arguments',async t=>{
  const {p,input,call,state}=setup(t)
  for(const delta of [{packageId:'../demo'},{packageId:'demo.json'},{manifestSHA256:'0'.repeat(64)},{command:'bad'},{filename:'demo.mp4'}])assert.equal((await call({args:{...input.args,...delta}})).code,'INVALID_ARGUMENTS')
  for(const delta of [{uid:'444'},{desc:'AI 生成\nCookie: hidden'},{desc:'缺少声明'},{tid:0},{title:'换\n行'},{tags:['t,b']},{coverSHA256:'0'}]){
    const payload=JSON.stringify({...fixture,...delta});writeFileSync(join(p,'demo.json'),payload);assert.throws(()=>readPackage(p,{packageId:'demo',manifestSHA256:hash(payload)},uid))
  }
  assert.equal(state.prompts+state.sent,0)
})
test('a single approval is not cached and covers both media digests',async t=>{
  const {call,state}=setup(t);const ask={requestOnce:true}
  const request=serviceResult(await call(),{approvalAvailable:true});assert.equal(request.nextAction,'request_once');assert.equal(request.canRequestOnce,true)
  assert.equal((await call(ask)).code,'APPROVAL_DENIED');assert.equal(state.sent,0);state.answer='allowed-once'
  assert.deepEqual((await call(ask)).result,{acknowledged:true,bvid:'BV1234567890',aid:22,state:'submitted'})
  assert.ok(state.detail.includes(fixture.videoSHA256)&&state.detail.includes(fixture.coverSHA256)&&state.detail.includes(fixture.desc))
  assert.equal((await call()).code,'APPROVAL_REQUIRED');assert.equal(state.sent,1)
})
test('revoke mid-prompt, fail identity, and fail after dispatch',async t=>{
  const x=setup(t);x.state.answer='allowed-once';x.state.hook=()=>x.grants.push('off:module:bili')
  assert.equal((await x.call({requestOnce:true})).ok,false);assert.equal(x.state.sent,0)
  const y=setup(t);y.grants.push('on:write:bili:new:publish:'+ref);y.state.mismatch=true
  assert.equal((await y.call()).code,'ACCOUNT_MISMATCH');assert.equal(y.state.sent,0)
  y.state.mismatch=false;y.state.uncertain=true;assert.equal(serviceResult(await y.call()).nextAction,'verify_result');assert.equal(y.state.sent,1)
})
test('persistent exclusive claim ignores metadata changes to the same media',t=>{
  const {p}=setup(t);reserve(p,fixture);assert.throws(()=>reserve(p,{...fixture,title:'再次上传'}))
})
for(const skipCover of [true,false])test(skipCover?'parent denies submit without cover acknowledgement':'isolated process must handshake for cover, video and submission, repeat is refused; changed adapter cannot run',async t=>{
  const {p}=setup(t);mkdirSync(join(p,'outbox.local'));const parts={}
  const stub=["import {createInterface} from 'node:readline'",
    "const send=(type,step)=>console.log(JSON.stringify({type,uid:'123',step,aid:22,bvid:'BV1234567890'}))",
    "const lines=createInterface({input:process.stdin})",
    "for await(const line of lines){const z=JSON.parse(line);if(z.manifest)send('ready');",
    skipCover?"else if(z.go==='upload')send('uploaded')":"else if(z.go==='upload'){send('stage','preupload');send('stage','cover');send('covered')}",
    "else if(z.go==='video')send('uploaded');else if(z.go==='submit'){send('submitted');break}else throw Error()}"].join('\n')
  for(const [key,f] of [['adapter','bili-publish.local.mjs'],['env','env.js'],['config','config.js'],['entry','index.js']]){const code=key==='adapter'?stub:'// test-only';writeFileSync(join(p,f),code);parts[key]=hash(code)}
  writeFileSync(join(p,'bili-publish.local.json'),JSON.stringify(parts))
  const native={executable:process.execPath,sha256:hash(readFileSync(process.execPath)),script:join(p,'index.js'),scriptHash:parts.entry}
  const pub=publishUnit(native,p);let sent=0;const ctx={expectedSubject:uid,check(){},signal:AbortSignal.timeout(8000),verifyPrincipal(e){if(e)throw Error(e)},beforeWrite(){sent++},fail(e){throw Error(e)}}
  const run=()=>pub.run({manifest:fixture,id:'demo'},ctx)
  if(skipCover)await assert.rejects(run,{outcome:'not_submitted'})
  else assert.equal((await run()).aid,22)
  await assert.rejects(run,/BILI_RESERVED/);assert.equal(sent,1)
  writeFileSync(join(p,'config.js'),'changed');await assert.rejects(run);assert.equal(sent,1)
})
