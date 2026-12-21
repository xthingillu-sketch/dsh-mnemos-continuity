import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freezeReplay, projectReplaySteps } from '../scripts/freeze-fansearch-replay.mjs'
import { replayTriggers } from './replay-triggers.mjs'

test('real step positions, duplicate titles and per-turn quota control replay', async () => {
  const events=[]
  for(const turn of [1,2]){
    events.push({type:'turn/start',data:{turn}}, {type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'task'}]}})
    for(let step=1;step<=12;step++){
      const id=String(step), description=step===4?'action 3':`action ${step}`
      const content=[{type:'tool-call',name:'run_code',id,arguments:JSON.stringify({description})}]
      if(turn===2)content.unshift({type:'text',text:'a'.repeat(160)})
      events.push({type:'assistant/message',data:{turn,step,message:{content}}},
        {type:'tool/result',surfaceOp:'append',data:{turn,step,message:{source:{callId:id}}}})
    }
    events.push({type:'turn/end'})
  }
  const frozen=freezeReplay(projectReplaySteps(events))
  const out=await replayTriggers(events,frozen)
  const ids=rows=>rows.filter(x=>x.triggered).map(x=>x.id)
  assert.deepEqual(ids(out.A),[15,16,17])
  assert.deepEqual(ids(out.B),[3,5,6,15,16,17])
  assert.deepEqual(out.B,out.C);assert.equal(out.sameQueries,true)
  assert.doesNotMatch(JSON.stringify(out),/action|SYNTHETIC_NOISE/)
  frozen.samples[0].title='changed'
  await assert.rejects(replayTriggers(events,frozen),/snapshot mismatch/)
})
