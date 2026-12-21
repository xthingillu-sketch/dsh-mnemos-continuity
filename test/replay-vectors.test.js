import {test} from 'node:test'
import assert from 'node:assert/strict'
import {legacyCoverage} from './replay-vectors.mjs'
import {buildQuery} from '../src/fansearch.js'
const key=(text,prefix='test')=>prefix+String.fromCharCode(0)+text
test('cache coverage requires exact normalized query, not just user text',()=>{
  const query='sample question'
  const cache={[key(buildQuery(query).text)]:[1,2]}
  const meter=legacyCoverage(cache,[])
  meter.observe('B',query);meter.observe('B',query+' more context')
  assert.deepEqual(meter.counts().queries.B,{total:2,covered:1})
  assert.doesNotMatch(JSON.stringify(meter.counts()),/sample|context/)
  for(const invalid of [{[key('other','second')]:[2,3]}, {[key('other')]:[2]}, {[key('other')]:[NaN,1]}, {malformed:[1,2]}]) assert.throws(()=>legacyCoverage({...cache,...invalid},[]))
})
