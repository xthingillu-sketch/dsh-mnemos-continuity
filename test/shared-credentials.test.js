import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
const exec={agent:{session:{id:'fixture'}}}
const catalog=['reader','stats','other'].map(id=>({id,version:'1',enabled:true,adapter:'plugin',credential:'host',credentialType:id==='other'?'other':'media',description:id,tools:[{name:'lookup',risk:'read',params:{},returns:'text',description:'read'}]}))
function fixture(){
  const config={sharedSlots:['media:main','media:second'],sharedBindings:['reader:media:main','stats:media:main','reader:media:second','other:media:main'],sharedRules:['reader:media:main:default','reader:media:main:allow:lookup','other:media:main:allow:lookup','stats:media:main:ask:lookup']}
  const seen=[];const providers=new Map(catalog.map(s=>[s.id,(_,args,c)=>{seen.push(c.credentialRef);return c.account}]))
  const api=createServiceGateway({catalog,config,providers,configured:async()=>true,approve:async()=>'allowed-once'})
  const call=(service,extra={})=>api({action:'call',service,tool:'lookup',...extra},exec)
  return {config,api,call,seen}
}
test('shared reference, isolated defaults and grant scope',async()=>{
  const {config,api,call,seen}=fixture()
  assert.equal((await call('reader')).result,'main')
  assert.equal((await call('stats')).ok,false)
  assert.equal((await call('stats',{account:'main'})).code,'APPROVAL_REQUIRED')
  assert.equal((await call('stats',{account:'main',requestOnce:true})).ok,true)
  assert.deepEqual(seen,['MNEMOS_SHARED_MEDIA___MAIN','MNEMOS_SHARED_MEDIA___MAIN'])
  assert.equal((await call('other',{account:'main'})).ok,false)
  assert.equal((await call('reader',{account:'second'})).ok,false)
  config.sharedBindings.splice(0,1);assert.equal((await call('reader')).ok,false)
  assert.equal((await call('stats',{account:'main',requestOnce:true})).ok,true)
  config.sharedDisabled=['media:main'];assert.equal((await call('stats',{account:'main',requestOnce:true})).ok,false)
  config.sharedDisabled=[];const pending=call('stats',{account:'main',requestOnce:true});config.sharedSlots=[];assert.equal((await pending).ok,false)
  assert.equal(seen.length,3)
})
test('legacy grants cannot authorize shared accounts or vice versa',async()=>{
  const {config,call}=fixture();config.credentialSlots=['reader:main'];config.credentialRules=['reader:main:allow:lookup']
  assert.equal((await call('reader',{account:'main'})).ok,false)
  config.credentialSlots=[];config.sharedRules=[];assert.equal((await call('reader',{account:'main'})).ok,false)
})
test('offline B-site account and archive modules: isolated grants and global revocation',async()=>{
  const pair=[['bili-profile','user_info'],['bili-archive','archive_detail']]
  const config={operationSlots:['0123456789abcdef0123456789abcdef:模拟'],sharedSlots:['bili:main'],sharedBindings:pair.map(([id])=>id+':bili:main'),sharedRules:['bili-profile:bili:main:allow:user_info']}
  const seen=[];const providers=new Map(pair.map(([id])=>[id,(_t,_a,c)=>{seen.push(c.credentialRef);return 'fixture'}]))
  const api=createServiceGateway({config,providers,configured:async()=>true,catalog:pair.map(([id,name])=>({...catalog[0],id,credentialType:'bili',tools:[{...catalog[0].tools[0],name}]}))})
  const call=([service,tool])=>api({action:'call',service,tool,account:'main'},exec)
  assert.ok((await call(pair[0])).ok);assert.equal((await call(pair[1])).code,'PERMISSION_DENIED')
  config.sharedRules.push('bili-archive:bili:main:allow:archive_detail');assert.ok((await call(pair[1])).ok)
  assert.deepEqual(seen,Array(2).fill('MNEMOS_SHARED_BILI___MAIN'))
  config.sharedDisabled=['bili:main'];for(const p of pair)assert.equal((await call(p)).ok,false)
  config.sharedSlots=[];config.sharedDisabled=[];for(const p of pair)assert.deepEqual((await api({action:'accounts',service:p[0]},exec)).items,[])
  assert.equal(seen.length,2)
})
