import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as trigger from '../src/curation-trigger.js'
const day=86400000,now=100*day
const row=(id,n,status='core',tags=[])=>({id,summary:'x'.repeat(n),source:'autobiography',category:'identity',identityStatus:status,tags,createdAt:day})
const core=row('rule',590),candidate=row('blocked',75,'candidate')
const revision={id:'r',tags:['identity-revision'],source:'internal',createdAt:now-2*day}
const due=(items,opts={})=>trigger.evaluateCurationDue({memories:new Map(items.map(m=>[m.id,m]))},{now,...opts})
test('pressure belongs to the candidate layer, not pointers or the other layer',()=>{
 assert.equal(due([core,candidate]).action,'identity')
 assert.equal(due([row('ptr',1600,'core',['identity-pointer']),row('bio',600,'core',['identity-portrait']),candidate]).due,false)
 assert.equal(due([core,{...candidate,supersededBy:'new'}]).due,false)
})
test('successful review consumes the old trigger, not the candidate; new pressure respects cooldown',()=>{
 const data=[core,candidate,revision];assert.equal(due(data).due,false)
 const newer={...candidate,id:'new',createdAt:now-1000}
 const opts={identityCandidateTrigger:1};assert.equal(due([...data,newer],opts).action,'identity')
 assert.equal(due([core,newer,{...revision,createdAt:now-60000}],opts).due,false)
 assert.equal(due([...data,{id:'exp',category:'experience',source:'autobiography',createdAt:day}]).action,'experience')
})
test('two heartbeat workers and a fresh restart share the dispatch cooldown',async()=>{
 const path=join(await mkdtemp(join(tmpdir(),'curation-')),'memory.json')
 const reserve=at=>trigger.reserveIdentityAttempt(path,24,at)
 assert.equal((await Promise.all([reserve(now),reserve(now)])).filter(Boolean).length,1)
 assert.equal(await reserve(now+day-1),false);assert.equal(await reserve(now+day),true)
})
