import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, stat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { MemoryStore } from '../src/store.js'
import { AttachmentStore } from '../src/attachment.js'
import { attachmentFileFor } from '../src/attachment-journal.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

// Local synthetic comparison, not part of the release tarball. Same seed,
// payload length, actor and pointer changes. No DSH round trip in either arm.
const actor={sessionId:'bench-session',maintainer:false}
const id='ptr:session/benchmark'
const warmup=3, trials=20
const tmp=await realpath(tmpdir()), root=await mkdtemp(join(tmp,'mnemos-p4-bench-'))
const times=[]
const size=async file=>(await stat(file)).size
const percentile=(v,f)=>v.slice().sort((a,b)=>a-b)[Math.ceil(f*v.length)-1]
try {
  for (const n of [100, 1000, 5000]) {
    const seed=Array.from({length:n},(_,i)=>({
      id:randomUUID(),taskId:null,tags:['sample'],summary:'row '+i,detail:'x'.repeat(512),layer:'short',
      salience:'normal',recency:1700000000000+i,createdAt:1700000000000+i,version:1,source:'internal',dormIn:[],sessionId:actor.sessionId,
    }))
    const states=[]
    for(const compound of [false,true]) {
      const file=join(root,`${n}-${compound}.json`)
      await writeFile(file,JSON.stringify(seed,null,2))
      const mem=new MemoryStore(file), ptr=new PointerStore(file)
      await mem.ensureLoaded()
      const service=new AttachmentStore(mem,ptr)
      const initial=await ptr.manage({action:'create',type:'ref',opId:'start',id,target:seed[0].id},actor,(await mem.readPointerView()).lookup)
      assert.equal(initial.rev,1)
      const state={n,compound,ms:[],replay:[],seed:await size(file),async step(i){
        const fields={summary:'rotate '+i,content:'x'.repeat(512),tags:['sample']}
        const write={id,action:'set',opId:'turn-'+i,expectedRev:i+1}
        const start=performance.now()
        let res,card
        if (compound) {
          card=await service.remember({...fields,attach:write},actor)
          res=card.attachment
        } else {
          card=await mem.remember({...fields,sessionId:actor.sessionId})
          const view=await mem.readPointerView()
          res=await ptr.manage({...write,target:card.id},actor,view.lookup)
        }
        const duration=performance.now()-start
        assert.equal(res?.rev,i+2,JSON.stringify(res))
        assert.equal(res.targetId,card.id)
        if(i>=warmup) state.ms.push(duration)
        if(compound) {
          const then=performance.now()
          const again=await service.remember({...fields,attach:write},actor)
          const elapsed=performance.now()-then
          assert.deepEqual(again,card)
          if(i>=warmup) state.replay.push(elapsed)
        }
      }, async finish(){
        const rows=JSON.parse(await readFile(file))
        assert.equal(rows.length,n+warmup+trials)
        assert.equal(new Set(rows.map(m=>m.id)).size,rows.length)
        const snapshot=await new MemoryStore(file).readPointerView()
        const head=await new PointerStore(file).resolve(id,actor,snapshot.lookup)
        assert.equal(head.rev,warmup+trials+1)
        assert.equal(head.targetId,rows.at(-1).id)
        const ledger=attachmentFileFor(file)
        const values={n,compound,seed:state.seed,bytes:await size(file),pointer:await size(pointerFileFor(file)),
          side:compound?await size(ledger)+await size(ledger+'.guard'):0,ms:state.ms,replay:state.replay}
        for(const metric of ['ms','replay']) if(values[metric].length) {
          assert.equal(values[metric].length,trials)
          values[metric+'Stats']=[percentile(values[metric],0.5),percentile(values[metric],0.95)]
        }
        times.push(values)
      }}
      states.push(state)
    }
    for (let i=0;i<warmup+trials;i++) {
      await states[i%2].step(i)
      await states[1-i%2].step(i)
    }
    for(const s of states) await s.finish()
  }
  console.log(JSON.stringify({node:process.version,warmup,trials,times}))
} finally {
  assert.equal(dirname(await realpath(root)),tmp)
  assert(root.startsWith(join(tmp,'mnemos-p4-bench-')))
  await rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
}
