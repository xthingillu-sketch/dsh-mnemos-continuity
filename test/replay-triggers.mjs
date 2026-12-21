import { setImmediate as tick } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { FanSearchState } from '../src/fansearch.js'
import { createFansearchDelivery } from '../src/fansearch-delivery.js'
import { freezeReplay, projectReplaySteps } from '../scripts/freeze-fansearch-replay.mjs'

// Serial, zero-latency trigger probe. No corpus, result content, or tool parameters are replayed.
export async function replayTriggers(events, frozen, coverage) {
  const contexts = new WeakMap()
  const rows = projectReplaySteps(events, (row, event) => contexts.set(row, event))
  const projected = freezeReplay(rows)
  if (projected.sha256 !== frozen.sha256 || JSON.stringify(projected.samples) !== JSON.stringify(frozen.samples)) throw Error('snapshot mismatch')
  const selected = new Map(projected.samples.map(s => [s.id, s]))
  const messages = new Map()
  for (const [index,row] of rows.entries()) {
    const event = contexts.get(row)
    if (!messages.has(event)) messages.set(event, [])
    messages.get(event).push({id:index+1, row})
  }
  const result = {}
  for (const route of ['A','B','C']) {
    const state = new FanSearchState(), sid = 'offline'
    const triggered = new Map()
    let current, lastTurn
    const delivery = createFansearchDelivery({state, mode:'mechanical', intentEnabled:route !== 'A',
      search(query, {userIntent}) {
        if (query.includes('SYNTHETIC_NOISE_784')) throw Error('noise entered query')
        if (selected.has(current)) coverage?.observe(route, query, current, userIntent)
        triggered.set(current,createHash('sha256').update(query).digest('hex'))
        return {mode:'mechanical',items:[]}
      }, onError:()=>triggered.set(current,'error') })
    try {
      for (const [eventIndex,event] of events.entries()) {
        const {type,data}=event
        if(type==='turn/start') {lastTurn=data.turn;state.onTurn(sid,lastTurn);continue}
        if(type!=='assistant/message')continue
        const blocks=data.message?.content
        if(!Array.isArray(blocks))continue
        if(lastTurn!==data.turn){lastTurn=data.turn;state.onTurn(sid,lastTurn)}
        const text=blocks.filter(b=>b.type==='text').map(b=>String(b.text||'')).join('\n').trim()
        state.onAssistant(sid,data.turn,data.step,text,blocks.some(b=>b.type==='tool-call'))
        for(const {id,row} of messages.get(eventIndex)??[]){
          if(id>projected.samples.at(-1).id)break
          current=id
          state.onUser(sid,row.user)
          const args={description:row.title}
          if(route==='C')args.code='SYNTHETIC_NOISE_784'
          delivery.start({name:'run_code',arguments:JSON.stringify(args),agent:{session:{id:sid}}})
          await tick()
        }
      }
      if([...triggered.values()].includes('error'))throw Error('probe failed')
      result[route]=[...selected].map(([id,s])=>({id,silent:!s.assistant.trim(),triggered:triggered.has(id)}))
      if(route==='B')result.reference=triggered
      if(route==='C'){
        result.sameQueries=triggered.size===result.reference.size && [...triggered].every(([id,h])=>result.reference.get(id)===h)
        delete result.reference
      }
    } finally {delivery.dispose()}
  }
  return result
}
