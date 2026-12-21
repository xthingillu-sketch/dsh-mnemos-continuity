import {createHash} from 'node:crypto'
import {collectAssociativeSentences,searchAssociative} from '../src/fansearch.js'
import {replayTriggers} from './replay-triggers.mjs'
import {scoreReplay} from './replay-score.mjs'
const hash=x=>createHash('sha256').update(x).digest('hex')
const digest=x=>hash(JSON.stringify(x))
export function vectorMap(rows,dimension) {
  const map=new Map()
  for(const [k,v] of rows){
    if(!/^[a-f0-9]{64}$/.test(k)||map.has(k))throw Error('invalid vector key')
    const bytes=Buffer.from(v,'base64')
    if(bytes.length!==dimension*4||bytes.toString('base64')!==v)throw Error('invalid dimension')
    const vector=Float32Array.from({length:dimension},(_,i)=>bytes.readFloatLE(i*4))
    if(!vector.every(Number.isFinite)||!vector.some(x=>x!==0))throw Error('invalid vector')
    map.set(k,vector)
  }
  return map
}
export async function diagnose(events,frozen,diagnosticBytes,vectorBytes){
  if(hash(diagnosticBytes)!=='f4825b749c6da20d9b9edeced6bb84bd0da5063b73df7406ad4e365e90d0d63a')throw Error('diagnostic mismatch')
  const d=JSON.parse(diagnosticBytes), {projection:p,lock}=d
  if(!d.diagnosticOnly||hash(vectorBytes)!==d.vectorHash||d.sampleHash!==frozen.sha256||digest([p.cutoff,p.rows])!==p.sha256||digest(lock.data)!==lock.hash||lock.data.snapshot!==frozen.sha256)throw Error('input mismatch')
  const v=JSON.parse(vectorBytes)
  if(v.samples!==frozen.sha256||v.corpus!==d.historicalHash||v.dimension!==1024)throw Error('vector mismatch')
  const corpus=vectorMap(v.entries,v.dimension), queries=vectorMap(v.queries,v.dimension)
  const sentences=collectAssociativeSentences(p.rows)
  if(sentences.size!==corpus.size||![...sentences].every(s=>corpus.has(hash(s))))throw Error('coverage mismatch')
  const embedder={corpusVectors:texts=>new Map([...texts].map(t=>[t,corpus.get(hash(t))])),embedQuery:async q=>{const vector=queries.get(hash(q));if(!vector)throw Error('missing query');return vector}}
  const jobs={A:new Map(),B:new Map(),C:new Map()}
  const probe=await replayTriggers(events,frozen,{observe(route,query,id,userIntent){jobs[route].set(id,{query,userIntent})}})
  const runs={}
  for(const route of Object.keys(jobs)){
    runs[route]=[]
    for(const {id} of frozen.samples){
      const job=jobs[route].get(id)
      if(!job){runs[route].push({id,status:'not-triggered',hits:[]});continue}
      try{
        const r=await searchAssociative(p.rows,job.query,{mode:'embedding',embedder,userIntent:job.userIntent,fallback:false})
        if(r.mode!=='embedding'||r.vectorCoverage.covered!==corpus.size)throw Error('incomplete')
        const hits=r.items.map(m=>m.id)
        runs[route].push({id,status:hits.length?'ok':'empty',hits})
      }catch{runs[route].push({id,status:'failed',hits:[]})}
    }
  }
  const labels=lock.data.rows.map(x=>({...x,misleading:[]}))
  const r=scoreReplay({...frozen,diagnosticOnly:true},labels,runs,{sameCorpus:true,sameContext:true,sameIndex:true})
  if(r.pass||!r.gaps.includes('diagnostic-only'))throw Error('invalid eligibility')
  const unresolved=new Set(labels.filter(x=>x.unresolved).map(x=>x.id))
  const out={diagnosticOnly:true,steps:r.n,unresolved:unresolved.size,sameQueries:probe.sameQueries,sameRanks:digest(runs.B)===digest(runs.C)}
  for(const [route,{rows,totals}] of Object.entries(r.routes)){
    const active=rows.filter(x=>x.status!=='not-triggered')
    const matched=active.filter(x=>x.rank>0)
    out[route+'Evidence']={distinctIntents:new Set(matched.map(x=>frozen.samples.find(s=>s.id===x.id).user)).size,silent:matched.filter(x=>x.noProse).length}
    out[route]={triggered:active.length,ok:active.filter(x=>x.status==='ok').length,failed:active.filter(x=>x.status==='failed').length,unresolved:active.filter(x=>unresolved.has(x.id)).length,hit1:totals.hit1,hit3:totals.hit3,matched:active.filter(x=>x.rank).length,positions:active.map(x=>[x.id,x.rank])}
  }
  return out
}
