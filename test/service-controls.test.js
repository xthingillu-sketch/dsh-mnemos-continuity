import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
import {biliCatalog} from '../src/service-bilibili.js'
const service='bilibili',tool='bilibili_hot',exec={agent:{session:{id:'test'}}}
test('live settings only narrow grants and apply to pending calls',async()=>{
  const deny=new Set();let count=0
  const api=createServiceGateway({catalog:[biliCatalog,ollamaCatalog],allowed:(s,t)=>!deny.has(t??s),
    accountPolicies:new Map([[service,()=>[{ref:'bili-primary',enabled:true,default:true,tools:[tool]}]]]),
    providers:new Map([[service,()=>++count]])})
  const call=(t=tool)=>api({action:'call',service,tool:t},exec)
  assert.equal((await call()).ok,true);deny.add(tool)
  assert.equal((await call()).code,'PERMISSION_DENIED')
  assert.deepEqual((await api({action:'permissions',service},exec)).items,[])
  deny.clear();assert.equal((await call('bilibili_search_hot')).code,'PERMISSION_DENIED')
  const p=call();deny.add(service);assert.equal((await p).ok,false)
  assert.deepEqual((await api({action:'list'})).items.map(x=>x.service),['ollama'])
  for(const scope of [{service},{service:'B站'},{query:'字幕'}])assert.deepEqual((await api({action:'search',...scope})).items,[])
  const mixed=await api({action:'search',services:[service,'ollama']})
  assert.deepEqual(mixed.items.map(x=>x.service),Array(3).fill('ollama'))
  for(const action of ['inspect','import','accounts','permissions','status'])assert.equal((await api({action,service},exec)).ok,false)
  deny.add('ollama');assert.deepEqual((await api({action:'list'})).items,[])
  deny.delete(service);assert.equal((await api({action:'import',service,tools:[tool]})).ok,true);deny.add(service)
  assert.equal((await call()).code,'DISABLED');assert.equal(count,1)
  deny.clear();assert.equal((await call()).ok,true)
})
