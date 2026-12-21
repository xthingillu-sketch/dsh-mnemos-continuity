import test from 'node:test'
import assert from 'node:assert/strict'
import {createOperations} from '../src/operation-policy.js'
const req={action:'operate',tool:'npm_whoami'},exec={agent:{session:{id:'test'}}}
test('npm managed login: no raw slot, no arbitrary arguments, no sticky approvals',async()=>{
  const config={operationDirect:['0'.repeat(32)]};let runs=0,asks=0,decision='rejected'
  const call=createOperations({config,get:()=>null,configured:()=>assert.fail(),approve:async()=>{asks++;return decision},npmCheck:async({check,credentialRef})=>{check();assert.equal(credentialRef,undefined);runs++;return true}})
  assert.equal((await call(req,exec)).code,'APPROVAL_REQUIRED')
  assert.equal((await call({...req,requestOnce:true},exec)).code,'APPROVAL_DENIED');assert.equal(runs,0)
  decision='allowed-once';assert.deepEqual(await call({...req,requestOnce:true},exec),{ok:true,identity:{provider:'npm',requirement:'required',authentication:'authenticated'}});assert.equal(runs,1)
  assert.equal((await call(req,exec)).code,'APPROVAL_REQUIRED');config.npmIdentityDirect=true
  for(const extra of [{args:{}},{account:'x'},{service:'x'},{offset:1}])assert.equal((await call({...req,...extra},exec)).ok,false)
  assert.deepEqual(await call(req,exec),{ok:true,identity:{provider:'npm',requirement:'required',authentication:'authenticated'}});assert.equal(runs,2);assert.equal(asks,2)
  config.npmIdentityDirect=false;assert.equal((await call(req,exec)).code,'APPROVAL_REQUIRED');assert.equal(runs,2)
})
