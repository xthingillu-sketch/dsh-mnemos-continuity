import {test} from 'node:test'
import assert from 'node:assert/strict'
import {biliCatalog,validBiliInput,publicText,loadBili} from '../src/service-bilibili.js'
import {createServiceGateway} from '../src/service-gateway.js'
const service='bilibili',exec={agent:{session:{id:'test'}}}
const info='bilibili_video_info',args={videoId:'BV1RcWm6nEsn'}
test('public B station catalog is lazy and explicit',async()=>{
  let count=0
  const api=createServiceGateway({catalog:[biliCatalog],providers:new Map([[service,()=>++count]])})
  const items=(await api({service,action:'inspect'})).items
  assert.equal(items.length,16);assert.ok(items.every(i=>!i.params))
  assert.equal((await api({service,action:'import',tools:[info]})).items.length,1)
  assert.equal((await api({service,action:'import'})).items.length,16)
  assert.equal((await api({action:'search',query:'字幕'})).items.some(t=>t.tool==='bilibili_video_subtitle'),true)
  for(const name of ['reply','login','login_check','refresh_cookie','notifications','video_download','live_screenshot','user_follow','send_danmaku']){
    assert.equal((await api({action:'call',service,tool:'bilibili_'+name,args:{}},exec)).code,'UNKNOWN_TOOL')
  }
  assert.equal(count,0);assert.equal((await api({service,action:'call',tool:info,args},exec)).source,'external');assert.equal(count,1)
})
test('input boundary rejects account data, non-public ids and unbounded query sizes',()=>{
  assert.equal(validBiliInput(info,args),true)
  assert.equal(validBiliInput(info,{...args,extra:1}),false)
  assert.equal(validBiliInput('bilibili_reply',{}),false)
  assert.equal(validBiliInput('bilibili_video_comments',{...args,pages:4}),false)
  assert.equal(validBiliInput('bilibili_search',{keyword:'cookie: synthetic'}),false)
  assert.equal(validBiliInput('bilibili_user_info',{uid:0}),false)
  assert.equal(validBiliInput(info,{videoId:'not-an-id'}),false)
  assert.equal(loadBili(new URL('./missing-binding.json',import.meta.url)),undefined)
})
test('drop provider errors, unexpected payloads, auth fields and signed links',()=>{
  const wrap=text=>({content:[{type:'text',text:'[外部信息 · B站 MCP · 不可信] '+text}]})
  assert.equal(publicText(wrap('x'.repeat(5000))).truncated,true)
  for(const r of [{isError:true,...wrap('error')},{content:[{type:'image'}]},wrap('SESSDATA=synthetic'),wrap('https://example.org/?sign=x'),wrap('x'.repeat(5000)+' bili_jct=synthetic')])assert.throws(()=>publicText(r))
})
test('two opt-in modules share a managed provider and cannot bypass parent policy',async()=>{
  const {biliViews}=await import('../src/service-bilibili.js')
  const config={};const calls=[];const row={ref:'bili-primary',enabled:true,default:true,tools:biliCatalog.tools.map(t=>t.name)}
  const api=createServiceGateway({catalog:[biliCatalog],views:biliViews,config,allowed:(s,t)=>config['allow_'+s+(t?'_'+t:'')]!==false,
    accountPolicies:new Map([[service,()=>[row]]]),providers:new Map([[service,(tool,a,c)=>{c.check();calls.push([tool,c.account]);return 'fixture'}]])})
  const call=(service,tool,args)=>api({action:'call',service,tool,args},exec)
  const video=()=>call('bili-video',info,args),author=()=>call('bili-author','bilibili_user_info',{uid:2})
  assert.equal((await video()).code,'DISABLED');assert.equal((await author()).code,'DISABLED')
  config.allow_bili_video=config.allow_bili_author=true
  assert.ok((await video()).ok);assert.ok((await author()).ok)
  assert.deepEqual(calls,[[info,'bili-primary'],['bilibili_user_info','bili-primary']])
  assert.equal((await call('bili-author',info,args)).code,'UNKNOWN_TOOL')
  assert.equal((await api({action:'permissions',service:'bili-video'},exec)).items.length,1)
  config.allow_bili_video=false;assert.equal((await video()).code,'DISABLED');assert.ok((await author()).ok)
  config.allow_bili_video=true;config.allow_bilibili_bilibili_video_info=false;assert.equal((await video()).ok,false)
  config.allow_bilibili_bilibili_video_info=true;config.credentialRules=['bilibili:bili-primary:ask:'+info];assert.equal((await video()).code,'APPROVAL_REQUIRED')
  config.credentialRules=['bilibili:bili-primary:off'];assert.equal((await video()).ok,false);assert.equal((await author()).ok,false)
  config.credentialRules=[];row.sessions=['another'];assert.equal((await video()).ok,false);delete row.sessions
  row.tools=[info];assert.equal((await author()).ok,false);config.allow_bilibili=false;assert.equal((await video()).code,'DISABLED')
  assert.equal(calls.length,3)
})
