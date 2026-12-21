import {test} from 'node:test'
import assert from 'node:assert/strict'
import {vectorMap,diagnose} from './replay-diagnostic.mjs'
test('offline diagnostic rejects corrupt keys, dimensions, values and snapshots',async()=>{
  const k='1'.repeat(64)
  const encode=n=>{const b=Buffer.alloc(4);b.writeFloatLE(n);return b.toString('base64')}
  const item=[k,encode(1)]
  assert.equal(vectorMap([item],1).get(k)[0],1)
  for(const input of [[item,item],[['broken',encode(1)]],[[k,encode(NaN)]],[[k,encode(0)]],[[k,'']]]) assert.throws(()=>vectorMap(input,1))
  await assert.rejects(diagnose([],{},Buffer.from('{}'),Buffer.alloc(0)),/diagnostic mismatch/)
})
