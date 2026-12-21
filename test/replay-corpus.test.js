import {test} from 'node:test'
import assert from 'node:assert/strict'
import {priorCorpus} from './replay-corpus.mjs'
test('exclude future, revised, revoked, stale snapshots and invalid timestamps',()=>{
  const base={id:'one',version:1,createdAt:10,recency:11,summary:'public',detail:'hidden',sessionId:'hidden',tags:[],source:'internal'}
  const excluded=[{createdAt:20},{recency:20},{recency:9},{recency:null},{version:2},{source:'deprecated'},{supersededBy:'two'},{tags:['compaction-snapshot']},{kind:'task-review-event'},{source:'autobiography',category:'identity'}]
  const records=[base,...excluded.map((r,i)=>({...base,...r,id:'x'+i}))]
  const a=priorCorpus(records,20)
  assert.deepEqual(a.rows.map(x=>x.id),['one'])
  assert.equal(a.sha256,priorCorpus(records.reverse(),20).sha256)
  assert.doesNotMatch(JSON.stringify(a),/hidden/)
  assert.throws(()=>priorCorpus([base,base],20),/duplicate/)
  assert.throws(()=>priorCorpus([base],NaN),/cutoff/)
})
