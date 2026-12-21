import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
import {biliCatalog} from '../src/service-bilibili.js'
import {hostReference} from '../src/service-accounts.js'
test('ambiguous service separators are refused',()=>{
  assert.throws(()=>hostReference('demo---other','main'))
  assert.throws(()=>hostReference('demo','other---main'))
})
const exec={agent:{session:{id:'fixture'}}}
const service='bilibili',tool='bilibili_hot',call={action:'call',service,tool}
test('credential rules narrow defaults; one-shot approval never overrides owner or persists',async()=>{
  const state={credentialRules:['bilibili:bili-primary:ask:bilibili_hot']}
  const row={ref:'bili-primary',enabled:true,default:true,tools:[tool]}
  let hits=0,asks=0,decision='rejected',after=()=>{}
  const api=createServiceGateway({catalog:[biliCatalog],config:state,providers:new Map([[service,()=>++hits]]),accountPolicies:new Map([[service,()=>[row]]]),approve:async()=>{asks++;after();return decision}})
  assert.equal((await api(call,exec)).code,'APPROVAL_REQUIRED')
  assert.equal((await api({...call,requestOnce:true},exec)).ok,false)
  decision='allowed-once';assert.ok((await api({...call,requestOnce:true},exec)).ok)
  assert.equal((await api(call,exec)).ok,false);assert.equal(hits,1)
  after=()=>{row.enabled=false};assert.equal((await api({...call,requestOnce:true},exec)).ok,false)
  row.enabled=true;state.credentialRules=['bilibili:bili-primary:deny:bilibili_hot']
  assert.deepEqual((await api({action:'permissions',service},exec)).items,[])
  assert.equal((await api({...call,requestOnce:true},exec)).ok,false);assert.equal(asks,3);assert.equal(hits,1)
  state.credentialRules=['bilibili:bili-primary:off'];assert.equal((await api(call,exec)).ok,false)
})
test('opt-in host adapter binds only named slots and never returns a credential',async()=>{
  const service='demo',tool='lookup',req={action:'call',service,tool}
  const catalog=[{id:service,version:'1',enabled:true,adapter:'plugin',credential:'host',description:'fixture',tools:[{name:tool,risk:'read',params:{},returns:'ok',description:'check'}]}]
  const config={credentialSlots:['demo:one','demo:two'],credentialRules:[]};let available=true,hits=0
  const api=createServiceGateway({config,catalog,configured:async ref=>available&&ref==='MNEMOS_SVC_DEMO___ONE',providers:new Map([[service,(_t,_a,c)=>{hits++;return c.account}]])})
  assert.equal((await api(req,exec)).ok,false)
  config.credentialRules=['demo:one:default','demo:one:allow:lookup','demo:two:allow:lookup']
  assert.equal((await api(req,exec)).result,'one');assert.equal((await api({...req,account:'two'},exec)).ok,false)
  available=false;assert.equal((await api(req,exec)).ok,false);assert.equal(hits,1)
  config.credentialSlots=[];assert.equal((await api(req,exec)).ok,false)
})
