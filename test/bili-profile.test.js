import test from 'node:test'
import assert from 'node:assert/strict'
import {biliCatalog,biliViews,validBiliInput} from '../src/service-bilibili.js'
import {createServiceGateway} from '../src/service-gateway.js'
const exec={agent:{session:{id:'test'}}},ref='bili-primary'
function setup(){
 const config={allow_bili_video:true,allow_bili_author:true,biliExpectedUid:'123'}
 const grant={ref,enabled:true,default:true,tools:biliCatalog.tools.map(t=>t.name)}
 const state={calls:0,grant},provider=()=>{state.calls++;return {uid:999}}
 const api=createServiceGateway({config,catalog:[biliCatalog],views:biliViews,providers:new Map([['bilibili',provider]]),accountPolicies:new Map([['bilibili',()=>[grant]]]),profiles:{get:()=>state.saved,save:async(key,p,check)=>{check();state.saved={...p,verifiedAt:1};return state.saved},invalidate:async()=>{state.saved.stale=true}}})
 const call=(service='bili-author',tool='bilibili_user_info',args={uid:999})=>api({action:'call',service,tool,args},exec)
 return {api,call,state,config,provider}
}
test('shared expected UID is not proof and never comes from lookup target',async()=>{
 const {api,call}=setup();for(const service of ['bilibili','bili-video','bili-author']){
   const r=await api({action:'accounts',service},exec);assert.equal(r.items[0].expectedSubject,'123');assert.equal(r.items[0].authentication,'unknown')
 }
 const r=await call();assert.equal(r.identity.authentication,'unknown');assert.equal(r.identity.expectedSubject,'123');assert.equal(r.identity.subject,undefined)
})
test('trusted bound adapter checks the actual subject, shares history, rejects switched user',async()=>{
 const {api,call,provider,state}=setup();let subject='123'
 provider.prepareIdentity=async()=>({authentication:'authenticated',subject,account:ref,displayName:'示例',run:provider})
 assert.equal((await call()).identity.subject,'123')
 assert.equal((await api({action:'status',service:'bili-video'},exec)).items[0].profile.subject,'123')
 subject='456';const r=await call();assert.equal(r.code,'ACCOUNT_MISMATCH');assert.equal(state.calls,1);assert.ok(state.saved.stale)
})
test('new list tools are bounded, default off and respect the original grants',async()=>{
 const {config,call,state}=setup();for(const tool of ['bilibili_user_favorites','bilibili_user_followers','bilibili_user_followings']){
  assert.ok(validBiliInput(tool,{uid:2}));assert.equal(validBiliInput(tool,{uid:0}),false)
  assert.equal(validBiliInput(tool,{uid:2,pageSize:1000}),false)
  assert.equal((await call('bilibili',tool)).ok,false);config['allow_bilibili_'+tool]=true
  assert.ok((await call('bilibili',tool)).ok);state.grant.tools=state.grant.tools.filter(x=>x!==tool);assert.equal((await call('bilibili',tool)).ok,false)
 }
})
