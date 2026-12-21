import test from 'node:test'
import assert from 'node:assert/strict'
import {createOperations} from '../src/operation-policy.js'
const id='a'.repeat(32),request={action:'operate',tool:'example'}
function setup(){
  const config={operationSlots:[id+':测试']},exec={agent:{session:{id:'x'}}}
  const stats={asks:0,runs:0,allowed:true,answer:'rejected'}
  const handler={slot:id,description:'固定目标的测试操作',authorize:async()=>stats.allowed,run:async({credentialRef,check})=>{check();assert.equal(credentialRef,'MNEMOS_OP_'+id.toUpperCase());stats.runs++;return true}}
  const invoke=createOperations({config,get:k=>k==='example'?handler:null,configured:async()=>true,approve:async()=>{stats.asks++;return stats.answer}})
  return {config,exec,stats,handler,call:(extra={})=>invoke({...request,...extra},exec)}
}
test('off by default, approval is consumed once and never changes configuration',async()=>{
  const {call,stats,config}=setup();assert.equal((await call()).code,'APPROVAL_REQUIRED')
  assert.equal((await call({requestOnce:true})).code,'APPROVAL_DENIED')
  stats.answer='allowed-once';assert.ok((await call({requestOnce:true})).ok)
  assert.equal((await call()).code,'APPROVAL_REQUIRED');assert.equal(stats.runs,1);assert.equal(config.operationDirect,undefined)
})
test('direct does not grant execution, reveal output or accept caller-supplied slots',async()=>{
  const {call,config,stats,handler}=setup();config.operationDirect=[id];stats.allowed=false
  assert.equal((await call()).code,'OPERATION_DENIED');assert.equal(stats.runs,0)
  stats.allowed=true;assert.ok((await call()).ok);assert.equal(stats.asks,0)
  for(const extra of [{args:{}},{account:id},{service:'x'},{tool:'other'}])assert.equal((await call(extra)).ok,false)
  handler.run=async()=>{throw Error('sensitive fixture')};assert.deepEqual(await call(),{ok:false,code:'OPERATION_FAILED'})
  config.operationSlots=[];assert.equal((await call()).ok,false)
})
test('revocation during authorization prevents dispatch',async()=>{
  const {call,handler,config,stats}=setup();config.operationDirect=[id]
  handler.authorize=async()=>{config.operationDirect=[];return true};assert.equal((await call()).ok,false);assert.equal(stats.runs,0)
})
