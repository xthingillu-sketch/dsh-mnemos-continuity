import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { attachmentFileFor } from '../src/attachment-journal.js'
import { spawnSync } from 'node:child_process'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { TaskLogStore } from '../src/task-log.js'
import { DatabaseSync } from 'node:sqlite'
import { AttachmentStore } from '../src/attachment.js'

// During release checks, load the actual P3 writer only from the independently verified candidate.
async function previous(t) {
  const root = process.env.MNEMOS_P3_ROOT
  if (!root) {
    t.diagnostic('current writer; no external baseline supplied')
    return { MemoryStore, PointerStore, TaskLogStore }
  }
  const source = join(root, 'src')
  const packageHash = createHash('sha256').update(await readFile(join(root, 'package.json'))).digest('hex')
  assert.equal(packageHash, 'e46271c59b6d3fb5228424510bbd55bb884c6674e4ae4c9df056e860414830e9')
  const sha = createHash('sha256')
  const files = (await readdir(source, {recursive:true})).filter(f => f.endsWith('.js'))
    .map(f => f.replaceAll('\\','/')).sort()
  for (const file of files) sha.update(file).update(await readFile(join(source,file)))
  assert.equal(sha.digest('hex'), '00d3ec3ca09c990904e2a9195643dd48b4ef5a48d6f6b9667aea856df5b4a48a')
  const load = file => import(pathToFileURL(join(source,file)).href)
  t.diagnostic('verified P3 module tree; actual UUID/Ref/Map/Log writers')
  return { MemoryStore:(await load('store.js')).MemoryStore, PointerStore:(await load('pointer-store.js')).PointerStore, TaskLogStore:(await load('task-log.js')).TaskLogStore }
}

const actor = {sessionId:'example-writer',maintainer:true}
const {sessionId} = actor
const req = {summary:'synthetic-card', content:'body-not-for-the-ledger', source:'external',
  attach:{action:'create',type:'ref',id:'ptr:global/compat',opId:'p4-create'}}
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'p4-main-'))
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}))
  const file=join(root,'memory.json')
  const cold=()=>new AttachmentStore(new MemoryStore(file,{lockStaleMs:0,lockRetries:40,lockBackoffMs:[10,15]}))
  return {file,root,cold,ledger:attachmentFileFor(file)}
}

async function crash(fx,args,fault) {
  const job=join(fx.root,'job.json')
  await writeFile(job,JSON.stringify({memoryFile:fx.file,args,actor,fault}))
  const script=fileURLToPath(new URL('./attach-crash-worker.mjs',import.meta.url))
  const run=spawnSync(process.execPath,[script,job],{encoding:'utf8',timeout:15000})
  assert.ifError(run.error)
  assert.notEqual(run.status,0,run.stderr)
  const hit=run.stdout.split('\n').find(s=>s.startsWith('EVENT '))
  assert.ok(hit,run.stderr)
  const e=JSON.parse(hit.slice(6))
  assert.equal(e.event,'hit',run.stdout)
  assert.equal(e.fault,fault.kind)
  return e.detail
}

test('P3 reads all four P4 receipts; stale P3 save and closed graph keep original targets',async t=>{
  const fx=await fixture(t)
  const {file,cold,ledger}=fx
  const old=await previous(t)
  const previousWriter=new old.MemoryStore(file)
  const {taskId}=await previousWriter.openTask({goal:'version bridge',sessionId})
  const oldPointers=new old.PointerStore(file)
  const map='ptr:global/compat-map', thread=`ptr:task/${taskId}/discussion`
  const initial=await previousWriter.remember({taskId,sessionId,summary:'before',content:'first post'})
  const logs=new old.TaskLogStore(previousWriter)
  assert.ok((await logs.manage({action:'create',type:'log',id:thread,opId:'open'},sessionId)).ok)
  assert.equal((await logs.manage({action:'append',id:thread,target:initial.id,opId:'seed'},sessionId)).seq,1)
  assert.ok((await oldPointers.manage({action:'create',type:'map',id:map,opId:'map'},actor,(await previousWriter.readPointerView()).lookup)).ok)
  await assert.rejects(readFile(ledger),{code:'ENOENT'})
  const a=await cold().remember(req,actor)
  const move={...req,summary:'now',attach:{action:'set',id:req.attach.id,expectedRev:1,opId:'p4-move'}}
  const b=await cold().remember(move,actor)
  const d=await cold().remember({...req,attach:{action:'put',key:'e\u0301',expectedKeyRev:0,id:map,opId:'p4-put'}},actor)
  const reply={...req,tags:[`task:${taskId}`],taskId,attach:{action:'append',replyTo:1,id:thread,opId:'p4-reply'}}
  const lost=await crash(fx,reply,{kind:'sqlite-commit-after',db:'log'})
  assert.equal(lost.file,'log')
  const e=await cold().remember(reply,actor)
  for(const rec of [a,b,d,e]) assert.equal(rec.ok,true,JSON.stringify(rec))
  assert.equal(e.attachment.seq,2)
  assert.equal(e.attachment.replyTo,1)
  const token=await readFile(ledger)
  for(const field of [req.summary,req.content]) assert(!token.includes(Buffer.from(field)))
  const late=await previousWriter.remember({sessionId,summary:'legacy',content:'old path'})
  const oldCold=new old.MemoryStore(file)
  await oldCold.ensureLoaded()
  for (const [name,rec] of [[req.attach.id+'@1',a],[req.attach.id,b],[map+'#é',d]]) {
    // UUID open updates recency and invalidates the prior disk stamp.
    const lookup=(await oldCold.readPointerView()).lookup
    assert.equal((await oldPointers.resolve(name,actor,lookup)).targetId,rec.id)
    assert.equal((await oldCold.open(rec.id)).source,'external')
  }
  assert.equal((await oldCold.open(late.id)).detail,late.detail)
  const posts=await new old.TaskLogStore(oldCold).resolve(thread,sessionId)
  assert.deepEqual(posts.items.map(i=>i.targetId),[initial.id,e.id])
  assert.ok((await oldCold.closeTask({taskId,sessionId,conclusion:'old close'})).ok)
  assert.deepEqual(await readFile(ledger),token)
  assert.deepEqual(await cold().remember(reply,actor),e)
  assert.deepEqual(await cold().remember(req,actor),a)
})

for (const loss of ['missing','row-lost','prior-copy']) test(`lost ledger (${loss}) cannot duplicate saved work before mapping`,async t=>{
  const fx=await fixture(t)
  const {file,cold,ledger}=fx
  const seed={...req,attach:{...req.attach,id:'ptr:global/seed',opId:'seed'}}
  assert.equal((await cold().remember(seed,actor)).ok,true)
  const before=await readFile(ledger)
  const hit=await crash(fx,req,{kind:'journal-advance-after',stage:'saved'})
  const data=await readFile(file)
  assert.equal(JSON.parse(data).filter(m=>m.id===hit.memoryId).length,1)
  if(loss==='missing') await rename(ledger,ledger+'.kept')
  if(loss==='prior-copy') await writeFile(ledger,before)
  if(loss==='row-lost') {
    const db=new DatabaseSync(ledger)
    try { assert.equal(db.prepare('DELETE FROM attachments WHERE memory_id=?').run(hit.memoryId).changes,1) } finally { db.close() }
  }
  const pointer=await readFile(pointerFileFor(file))
  const res=await cold().remember(req,actor)
  assert.equal(res.code,'STORE_UNAVAILABLE',JSON.stringify(res))
  assert.equal(res.ok,false)
  assert.deepEqual(await readFile(file),data)
  assert.deepEqual(await readFile(pointerFileFor(file)),pointer)
  if(loss==='missing') await assert.rejects(readFile(ledger),{code:'ENOENT'})
})

test('no automatic recreation of a completed Ref when the pointer DB disappears',async t=>{
  const {file,cold}=await fixture(t)
  const result=await cold().remember(req,actor)
  assert(result.ok)
  const side=pointerFileFor(file)
  await rename(side,side+'.kept')
  const lost=await cold().remember(req,actor)
  assert.deepEqual(lost,{ok:false,code:'CONFLICT',attachmentPending:true,memorySaved:true,memoryId:result.id})
  await assert.rejects(readFile(side),{code:'ENOENT'})
  await rename(side+'.kept',side)
  assert.deepEqual(await cold().remember(req,actor),result)
})

test('split credential and cross-graph tag cannot enter the composite queue',async t=>{
  const {root,cold}=await fixture(t)
  const res=await cold().remember({...req,summary:'Bearer',content:'0'.repeat(24)},actor)
  assert.deepEqual(res,{ok:false,code:'INVALID_ARGS',attachmentPending:false})
  assert.deepEqual(await readdir(root),[])
  const post={...req,taskId:'aa',tags:['task:aa','task:bb'],attach:{action:'append',id:'ptr:task/aa/discussion',opId:'invalid'}}
  assert.deepEqual(await cold().remember(post,actor),{ok:false,code:'INVALID_TARGET',attachmentPending:false})
  assert.deepEqual(await readdir(root),[])
})

for(const edge of ['before','after']) test(`reservation witness: real process death ${edge} publication`,async t=>{
  const fx=await fixture(t)
  const hit=await crash(fx,req,{kind:'guard-rename-'+edge})
  assert.equal(hit.published,edge==='after')
  await assert.rejects(readFile(fx.file),{code:'ENOENT'})
  if(edge==='before') await assert.rejects(readFile(fx.ledger+'.guard'),{code:'ENOENT'})
  else assert.equal(JSON.parse(await readFile(fx.ledger+'.guard')).count,1)
  const retry=await fx.cold().remember(req,actor)
  assert.equal(retry.ok,true,JSON.stringify(retry))
  assert.deepEqual(await fx.cold().remember(req,actor),retry)
  assert.deepEqual(JSON.parse(await readFile(fx.file)).map(m=>m.id),[retry.id])
})

test('first Ref public link before journal confirmation replays the exact native receipt',async t=>{
  const fx=await fixture(t)
  const published=await crash(fx,req,{kind:'pointer-attach-after'})
  assert.equal(published.rev,1)
  const before=await readFile(pointerFileFor(fx.file))
  const resumed=await fx.cold().remember(req,actor)
  assert.equal(resumed.attachment.pointerId,published.pointerId)
  assert.deepEqual(await readFile(pointerFileFor(fx.file)),before)
  assert.deepEqual(await fx.cold().remember(req,actor),resumed)
})

test('damaged or missing guard fails closed; restored pair replays without new memory',async t=>{
  const {file,ledger,cold}=await fixture(t)
  const first=await cold().remember(req,actor)
  assert(first.ok)
  const path=ledger+'.guard', pair=[await readFile(ledger),await readFile(path)]
  const content=await readFile(file)
  await rename(path,path+'.old')
  assert.equal((await cold().remember(req,actor)).code,'STORE_UNAVAILABLE')
  await writeFile(path,'{}')
  assert.equal((await cold().remember(req,actor)).code,'STORE_UNAVAILABLE')
  assert.deepEqual(await readFile(ledger),pair[0])
  await writeFile(path,pair[1])
  assert.deepEqual(await cold().remember(req,actor),first)
  assert.deepEqual(await readFile(file),content)
})

test('JSON line separators in payload survive byte-for-byte, including after cold replay',async t=>{
  const {file,cold}=await fixture(t)
  const chars='a\u2028b\u2029c'
  const args={...req,content:chars,summary:'s'+chars,tags:[chars]}
  const rec=await cold().remember(args,actor)
  const [saved]=JSON.parse(await readFile(file))
  assert.equal(saved.detail,chars)
  assert.equal(saved.summary,args.summary)
  assert.deepEqual(saved.tags,args.tags)
  assert.equal(rec.ok,true)
  assert.deepEqual(await cold().remember(args,actor),rec)
})

test('an initialized composite database must not silently regenerate a missing main snapshot',async t=>{
  const {file,ledger,cold}=await fixture(t)
  assert.equal((await cold().remember(req,actor)).ok,true)
  const before=await readFile(ledger)
  await rename(file,file+'.stored')
  const replacement={...req,attach:{...req.attach,id:'ptr:global/other',opId:'next'}}
  const result=await cold().remember(replacement,actor)
  assert.equal(result.code,'STORE_UNAVAILABLE',JSON.stringify(result))
  await assert.rejects(readFile(file),{code:'ENOENT'})
  assert.deepEqual(await readFile(ledger),before)
})

for (const variant of ['first-ref','existing-ref-db','restored-snapshot']) test(`saved and published (${variant}): missing receipt cannot rebind the same opId`,async t=>{
  const fx=await fixture(t)
  const side=pointerFileFor(fx.file)
  let archive
  if(variant!=='first-ref') {
    const seed=await fx.cold().remember({...req,attach:{...req.attach,id:'ptr:global/previous',opId:'previous'}},actor)
    assert.equal(seed.ok,true)
    archive=await readFile(side)
  }
  const hit=await crash(fx,req,{kind:'pointer-attach-after'})
  const before=await readFile(fx.file)
  const id=JSON.parse(before).at(-1).id
  const committed=await readFile(side)
  await rename(side,side+'.kept')
  if(variant==='restored-snapshot') await writeFile(side,archive)
  const retry=await fx.cold().remember(req,actor)
  assert.deepEqual(retry,{ok:false,code:'CONFLICT',attachmentPending:true,memorySaved:true,memoryId:id},JSON.stringify({hit,retry}))
  assert.deepEqual(await readFile(fx.file),before)
  if(variant==='restored-snapshot') assert.deepEqual(await readFile(side),archive)
  else await assert.rejects(readFile(side),{code:'ENOENT'})
  await rename(side+'.kept',side)
  const result=await fx.cold().remember(req,actor)
  assert.equal(result.ok,true,JSON.stringify(result))
  assert.equal(result.memoryId,id)
  assert.equal(result.attachment.pointerId,hit.pointerId)
  assert.deepEqual(await readFile(side),committed)
})

test('do not reinterpret an experimental v1 saved job without publication barriers',async t=>{
  const fx=await fixture(t)
  await crash(fx,req,{kind:'journal-advance-after',stage:'saved'})
  const db=new DatabaseSync(fx.ledger)
  try{ db.exec('PRAGMA user_version=1') } finally {db.close()}
  const before=await readFile(fx.ledger)
  const data=await readFile(fx.file)
  assert.deepEqual(await fx.cold().remember(req,actor),{ok:false,code:'STORE_UNAVAILABLE',attachmentPending:false})
  assert.deepEqual(await readFile(fx.ledger),before)
  assert.deepEqual(await readFile(fx.file),data)
  await assert.rejects(readFile(pointerFileFor(fx.file)),{code:'ENOENT'})
})
