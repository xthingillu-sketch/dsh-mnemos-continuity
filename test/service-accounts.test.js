import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
import {biliCatalog} from '../src/service-bilibili.js'
const service='bilibili',tool='bilibili_hot',account='bili-primary'
const exec={agent:{session:{id:'fixture'}}},call={action:'call',service,tool}
const grant={ref:account,enabled:true,default:true,tools:[tool]}
function fixture(){
  const state={rows:[structuredClone(grant)],calls:[],logs:[]}
  const providers=new Map([[service,(name,args,ctx)=>{state.calls.push(ctx.account);return {ok:true}}]])
  state.api=createServiceGateway({providers,catalog:[biliCatalog,ollamaCatalog],accountPolicies:new Map([[service,()=>state.rows]]),audit:event=>state.logs.push(event)})
  return state
}
test('directory returns public metadata only and never invokes provider',async()=>{
  const f=fixture()
  const a=await f.api({action:'accounts',service},exec);assert.deepEqual(a.items,[{ref:account,default:true,state:'configured',authentication:'unknown'}])
  const p=await f.api({action:'permissions',service,account},exec);assert.deepEqual(p.items,[{tool,risk:'read'}]);p.items[0].tool='changed'
  assert.equal((await f.api({action:'status',service,account},exec)).items[0].authentication,'unknown')
  assert.equal((await f.api({action:'accounts',service})).code,'NO_SESSION');assert.equal(f.calls.length,0)
})
test('default and explicit references share checks; no authority from reference alone',async()=>{
  const f=fixture();assert.ok((await f.api(call,exec)).ok);assert.ok((await f.api({...call,account},exec)).ok)
  assert.deepEqual(f.calls,[account,account]);assert.ok(!JSON.stringify(f.logs).includes(account))
  for(const extra of [{account:'else'},{account,service:'ollama',tool:'version'},{tool:'bilibili_search_hot'},{args:{account}},{account:null}])assert.equal((await f.api({...call,...extra},exec)).ok,false)
  assert.equal(f.calls.length,2)
})
test('revocation, expiration, malformed or missing grants fail closed',async()=>{
  const f=fixture();assert.ok((await f.api(call,exec)).ok)
  for(const rows of [[],null,[{...grant,enabled:false}],[{...grant,expiresAt:1}],[{...grant,secret:'synthetic'}],[grant,grant],[{...grant,tools:['missing']}],[{...grant,sessions:['other']}]] ){
    f.rows=rows;for(const input of [call,{...call,account}])assert.equal((await f.api(input,exec)).ok,false)
  }
  assert.equal(f.calls.length,1)
})
test('no implicit account choice; recheck immediately before dispatch',async()=>{
  const f=fixture();f.rows=[{...grant,default:false}];assert.equal((await f.api(call,exec)).code,'ACCOUNT_REQUIRED')
  const pending=f.api({...call,account},exec);f.rows=[];assert.equal((await pending).ok,false);assert.equal(f.calls.length,0)
})
