import {checkToolOutput} from '../src/tool-output.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
import {serviceResult} from '../src/tool-results.js'
const exec={agent:{session:{id:'test'}}}
const service='sample',tool='sample_read',req={action:'call',service,tool}
function setup(auth='required'){
  const toolDefs=[{name:tool,auth,risk:'read',description:'test',params:{},returns:'text'},{name:'plain',auth:'none',risk:'read',description:'public',params:{},returns:'text'}]
  const catalog=[{id:service,adapter:'plugin',enabled:true,version:'1',description:'demo',tools:toolDefs}]
  const rows=['one','two','hidden'].map(ref=>({ref,enabled:true,default:ref==='one',tools:[tool],...(ref==='hidden'?{sessions:['other']}:{})}))
  const state={runs:0,rows},provider=async(name,args,c)=>{state.runs++;return {authentication:'authenticated',account:'fake',selected:c.account??null}}
  const api=createServiceGateway({catalog,providers:new Map([[service,provider]]),accountPolicies:new Map([[service,()=>rows]])})
  state.bind=(authentication,account)=>{provider.prepareIdentity=async()=>({authentication,account,run:provider})}
  return {state,call:(x={})=>api({...req,...x},exec),api}
}
test('required: verify before dispatch and never substitute an account',async()=>{
  const {state,call}=setup();assert.equal((await call()).code,'IDENTITY_UNVERIFIED')
  state.bind('authenticated','two');assert.equal((await call()).code,'ACCOUNT_MISMATCH');assert.equal(state.runs,0)
  const r=serviceResult(await call({account:'two'}));assert.equal(r.identity.actualAccount,'two');assert.equal(r.identity.selectedAccount,'two');assert.equal(r.identity.authentication,'authenticated')
  state.bind('anonymous');assert.equal((await call()).code,'LOGIN_REQUIRED');assert.equal(state.runs,1)
  state.rows[0].default=false;const missing=await call();assert.equal(missing.code,'ACCOUNT_REQUIRED');assert.deepEqual(missing.identity.accountOptions,['one','two'])
  assert.equal(JSON.stringify(missing).includes('hidden'),false)
})
test('optional: payload is not proof; report anonymous separately from account options',async()=>{
  const {state,call}=setup('optional');const unknown=await call();assert.equal(unknown.identity.authentication,'unknown');assert.equal(unknown.identity.actualAccount,undefined)
  state.bind('anonymous');const result=await call();assert.equal(result.identity.authentication,'anonymous');assert.deepEqual(result.identity.accountOptions,['one','two'])
  assert.equal((await call({account:'one'})).code,'LOGIN_REQUIRED');assert.equal(state.runs,2)
})
test('public tools need no account and never receive one',async()=>{
  const {call,api}=setup();const r=await call({tool:'plain'});assert.equal(r.result.selected,null);assert.equal(r.identity,undefined)
  assert.equal((await call({tool:'plain',account:'one'})).code,'ACCOUNT_NOT_APPLICABLE')
  for(const action of ['search','import','inspect'])assert.deepEqual((await api({action,service},exec)).items.map(t=>t.auth),['required','none'])
  assert.equal((await setup('bad').call()).code,'INVALID_REGISTRY')
})
test('anonymous login failure surfaces eligible choices without replay',async()=>{
  const {state,call}=setup('optional');state.bind('login_required');const r=await call()
  assert.equal(r.code,'LOGIN_REQUIRED');assert.equal(r.identity.authentication,'anonymous');assert.equal(state.runs,0)
  assert.deepEqual(r.identity.accountOptions,['one','two'])
})
test('host slots not attached to accountless tools; no account probe',async()=>{
  let seen;const api=createServiceGateway({catalog:[{id:service,version:'1',adapter:'plugin',enabled:true,description:'test',credential:'host',tools:[{name:tool,auth:'none',risk:'read',params:{},description:'test',returns:'text'}]}],configured:async()=>assert.fail(),providers:new Map([[service,(t,a,c)=>{seen=c;return 'ok'}]])})
  assert.ok((await api(req,exec)).ok);assert.equal('credentialRef' in seen,false);assert.equal('account' in seen,false)
})
test('managed B station views report selected account, not verified login',async()=>{
  const {biliCatalog,biliViews}=await import('../src/service-bilibili.js');const name='bilibili_user_info'
  const api=createServiceGateway({config:{allow_bili_author:true},catalog:[biliCatalog],views:biliViews,accountPolicies:new Map([['bilibili',()=>[{ref:'bili-primary',enabled:true,default:true,tools:[name]}]]]),providers:new Map([['bilibili',()=>({ok:true})]])})
  const result=serviceResult(await api({action:'call',service:'bili-author',tool:name,args:{uid:2}},exec))
  assert.equal(checkToolOutput('mnemos_service',result).ok,true)
  assert.deepEqual(result.identity,{provider:'bilibili',requirement:'optional',authentication:'unknown',selectedAccount:'bili-primary'})
})
