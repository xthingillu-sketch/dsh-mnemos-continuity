import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freezeReplay } from '../scripts/freeze-fansearch-replay.mjs'
import { lockExpectations, blindPacket } from './replay-blind.mjs'
const token='sk-'+'Z'.repeat(32)
const frozen=freezeReplay(Array.from({length:24},(_,i)=>({user:'中文 '+token,assistant:i<12?'':'private-prose',title:i===0?'':i===1?'Run code':'private-title'})))
const expected=frozen.samples.map(({id})=>({id,relevant:['private-id'],conflict:id===3,partialVectors:id===4}))
const excerpts=new Map(expected.map(({id})=>[id,new Map([['private-id','evidence '+token],['another','other']])]))
const checks={sameCorpus:true,sameIndex:true,sameContext:true,blinded:true,noWait:true,noLeak:true,sessionIsolation:true}
function build(){
  const lock=lockExpectations(frozen,expected)
  const B=expected.map(({id})=>({id,status:'ok',hits:['private-id','another']}))
  const A=B.map(r=>r.id>12?r:{id:r.id,status:'not-triggered',hits:[]})
  const runs={A,B,C:structuredClone(B)}
  const {packet,collect}=blindPacket(frozen,lock,runs,excerpts)
  const votes=packet.items.map(x=>({token:x.token,verdict:x.excerpt==='other'?'neutral':'relevant'}))
  return {packet,collect,ballot:{hash:packet.hash,votes},lock,runs}
}
test('packet omits routes, rank, source IDs and secrets; one vote per sample-hit pair',()=>{
  const {packet,collect,ballot}=build()
  assert.equal(packet.items.length,48)
  for(const item of packet.items)assert.deepEqual(Object.keys(item),['token','intent','excerpt'])
  assert.doesNotMatch(JSON.stringify(packet),/private-|sk-Z|another/)
  assert.equal(collect(ballot,checks).pass,true)
})
test('unresolved expectations retain the denominator and block release',()=>{
  const {runs}=build()
  const rows=structuredClone(expected)
  rows[0].relevant=[]
  assert.throws(()=>lockExpectations(frozen,rows),/invalid expected/)
  rows[0].unresolved='missing-prior-evidence'
  const lock=lockExpectations(frozen,rows)
  assert.equal(lock.data.rows[0].unresolved,rows[0].unresolved)
  const {packet,collect}=blindPacket(frozen,lock,runs,excerpts)
  const votes=packet.items.map(x=>({token:x.token,verdict:x.excerpt==='other'?'neutral':'relevant'}))
  const result=collect({hash:packet.hash,votes},checks)
  assert.equal(result.n,24);assert.equal(result.pass,false);assert.ok(result.gaps.includes('unresolved:1'))
  rows[0].relevant=['private-id']
  assert.throws(()=>lockExpectations(frozen,rows),/invalid expected/)
})

test('disagreement cannot rewrite expected IDs or pass',()=>{
  const {collect,ballot}=build()
  ballot.votes.find(v=>v.verdict==='neutral').verdict='relevant'
  const out=collect(ballot,checks)
  assert.equal(out.pass,false);assert.ok(out.gaps.some(x=>x.startsWith('unresolved:')))
})
test('tampering and duplicate or cross-packet ballots fail closed',()=>{
  for(const change of [x=>x.runs.B[0].hits.reverse(),x=>x.lock.data.rows[0].relevant.push('another'),x=>x.packet.items.pop(),x=>x.ballot.votes.pop(),x=>x.ballot.votes[1]=x.ballot.votes[0],x=>x.ballot=build().ballot]){
    const x=build();change(x);assert.throws(()=>x.collect(x.ballot,checks))
  }
})

test('a private recovery key rebuilds the packet without exporting any mapping',()=>{
  const {lock,runs}=build()
  const key=Buffer.alloc(32,7)
  const original=blindPacket(frozen,lock,runs,excerpts,key)
  const serialized=JSON.parse(JSON.stringify(original.packet))
  const ballot={hash:serialized.hash,votes:serialized.items.map(x=>({token:x.token,verdict:x.excerpt==='other'?'neutral':'relevant'}))}
  const recovered=blindPacket(structuredClone(frozen),structuredClone(lock),structuredClone(runs),structuredClone(excerpts),Buffer.from(key))
  assert.equal(recovered.packet.hash,serialized.hash)
  assert.equal(recovered.collect(ballot,checks).pass,true)
  assert.ok(!JSON.stringify(serialized).includes(key.toString('hex')))
  const changed=structuredClone(runs);changed.B[0].hits.reverse()
  const changedText=structuredClone(excerpts);changedText.get(1).set('private-id','different')
  for(const other of [blindPacket(frozen,lock,runs,excerpts),blindPacket(frozen,lock,changed,excerpts,key),blindPacket(frozen,lock,runs,changedText,key)])assert.throws(()=>other.collect(ballot,checks),/packet changed/)
  assert.throws(()=>blindPacket(frozen,lock,runs,excerpts,'short'),/key/)
})
