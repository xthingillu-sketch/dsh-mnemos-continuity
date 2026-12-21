import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freezeReplay } from '../scripts/freeze-fansearch-replay.mjs'
import { scoreReplay } from './replay-score.mjs'
const frozen = freezeReplay(Array.from({length:24},(_,i)=>({user:'中文私有输入',assistant:i<12?'':'说明',title:i===0?'':i===1?'Run code':'具体动作'})))
const labels = frozen.samples.map(({id})=>({id,relevant:['private-hit'],misleading:['wrong'],conflict:id===3,partialVectors:id===4}))
const checks = {sameCorpus:true,sameIndex:true,sameContext:true,blinded:true,noWait:true,noLeak:true,sessionIsolation:true}
const hit = id => ({id,status:'ok',hits:['private-hit']})
const A = labels.map(({id})=>id>12?hit(id):{id,status:['empty','failed','not-triggered'][id%3],hits:[]})
const B = labels.map(({id})=>hit(id))
const score = (b=B, c=checks, l=labels) => scoreReplay(frozen,l,{A,B:b,C:A},c)
test('all misses remain in denominator and output is anonymous',()=>{
  const r=score();assert.ok(r.pass);assert.equal(r.n,24);assert.equal(r.silent,12);assert.equal(r.distinctInputs,1)
  assert.equal(r.routes.A.rows.length,24);assert.equal(r.routes.A.totals.hit3,12);assert.equal(r.routes.B.totals.silentEffective,12)
  assert.doesNotMatch(JSON.stringify(r),/私有输入|private-hit/)
})
test('equal silent count, more misleading hits or absent evidence cannot pass',()=>{
  const diagnostic=scoreReplay({...frozen,diagnosticOnly:true},labels,{A,B,C:A},checks)
  assert.equal(diagnostic.pass,false);assert.ok(diagnostic.gaps.includes('diagnostic-only'))
  const unjudged=[{...hit(1),hits:['private-hit','unknown']},...B.slice(1)]
  assert.equal(score(unjudged).pass,false)
  assert.equal(score(unjudged,checks,labels.map(x=>({...x,neutral:['unknown']}))).pass,true)
  assert.equal(score(A).pass,false)
  assert.equal(score([{...hit(1),hits:['private-hit','wrong']},...B.slice(1)]).pass,false)
  for(const key of Object.keys(checks)) assert.equal(score(B,{...checks,[key]:false}).pass,false)
  assert.equal(score(B,checks,labels.map(x=>({...x,disputed:x.id===1}))).pass,false)
  assert.equal(score(B,checks,labels.map(x=>({...x,partialVectors:false}))).pass,false)
})
test('rejects omitted, duplicate and corrupted outcomes',()=>{
  for (const neutral of ['private-hit', ['private-hit'], ['wrong'], ['unknown','unknown']]) {
    assert.throws(()=>score(B,checks,labels.map(x=>({...x,neutral}))),/invalid labels/)
  }
  assert.throws(()=>score(B.slice(1)),/pairing/)
  assert.throws(()=>score([hit(2),...B.slice(1)]),/duplicate/)
  assert.throws(()=>score([{...hit(1),status:'failed'},...B.slice(1)]),/outcome/)
  assert.throws(()=>scoreReplay({...frozen,sha256:'bad'},labels,{A,B,C:A},checks),/mismatch/)
})
