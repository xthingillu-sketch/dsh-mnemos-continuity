import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore } from '../src/task-log.js'
import { setTimeout as delay } from 'node:timers/promises'
const [file,owner,taskId,target,mode] = process.argv.slice(2)
assert.equal(basename(file),'memory.json')
assert(basename(dirname(file)).startsWith('mnemos-log-fence-'))
const age=20
const lock=file+'.lock'
const before=await readFile(lock)
const stamp=(await stat(lock)).mtimeMs
const delta=age+5-(Date.now()-stamp)
if(delta>0) await delay(delta)
const aged=Date.now()-stamp>age
const options={lockStaleMs:age,lockRetries:2,lockBackoffMs:[5,5]}
const store=new MemoryStore(file,options)
const id=`ptr:task/${taskId}/discussion`
let committed, status
if(mode==='bind'){
  const r=await store.updateTask({taskId,sessionId:owner,assign:'w',status:'pending',workerSessionId:'real-worker'})
  committed=r.ok;status=r.reason
}else if(mode==='first-log'){
  const log=new TaskLogStore(store,{busyMs:110})
  const r=await log.manage({action:'create',id,type:'log',opId:'create'},owner)
  const a=await log.manage({action:'append',id,target,opId:'post'},owner)
  committed=r.ok||a.ok;status=[r.code,a.code,a.seq]
  if(!committed) assert.deepEqual(status,['BUSY','BUSY',undefined])
}else{
  try{
    const r=await store.remember({sessionId:owner,taskId,summary:'sibling',content:'do not lose this write'})
    committed=!!r.id
  }catch(e){assert.equal(e.code,'MEMORY_BUSY');committed=false;status=e.code}
}
const preserved=(await readFile(lock).catch(()=>Buffer.alloc(0))).equals(before)
console.log(JSON.stringify({committed,preserved,stolen:store.lockStats.stolen,aged,status}))
