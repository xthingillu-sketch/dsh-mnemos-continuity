import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore } from '../src/task-log.js'
import { taskLogFileFor } from '../src/task-log-db.js'
import { lockBody, lockPathFor, releaseLock } from '../src/store-lock.js'

const owner = 'synthetic-owner'
async function setup(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'mnemos-log-fence-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100}))
  const file = join(dir,'memory.json')
  const store = new MemoryStore(file,{lockRetries:0})
  const {taskId} = await store.openTask({sessionId:owner,goal:'fencing'})
  const {id:target} = await store.remember({sessionId:owner,taskId,summary:'proposal',content:'text'})
  const id = `ptr:task/${taskId}/discussion`
  const log = new TaskLogStore(store)
  const create = {id,action:'create',type:'log',opId:'start'}
  assert.equal((await log.manage(create,owner)).rev,1)
  const post = {id,action:'append',target,opId:'one'}
  return {file,store,log,taskId,id,post}
}

test('a legacy unbound delivery can be adopted by the owner but is never a discussion target', async t => {
  const {store,log,post} = await setup(t)
  const {taskId} = await store.openTask({sessionId:owner,goal:'unbound handoff',assignments:[{id:'slot',task:'check'}]})
  const id = `ptr:task/${taskId}/discussion`
  const created = await log.manage({action:'create',id,type:'log',opId:'thread'},owner)
  assert(created.ok)
  for (const tag of ['assign:slot','assign=slot']) {
    const card = await store.remember({taskId,sessionId:owner,tags:[`task:${taskId}`,tag],
      summary:'handoff candidate',content:'for adoption only'})
    const proposed = await log.manage({...post,id,target:card.id},owner)
    assert.deepEqual(proposed,{ok:false,code:'INVALID_TARGET'})
    const accepted = await store.updateTask({taskId,sessionId:owner,assign:'slot',status:'done',handoffId:card.id})
    assert(accepted.ok,JSON.stringify(accepted))
  }
  assert.equal((await log.resolve(id,owner)).throughSeq,0)
})

for (const [point, exit] of Object.entries({open:81, partial:82, ready:83, published:84})) {
  test(`main lock publication crash: ${point} cannot strand an anonymous lock`, async t => {
    const {file,post,taskId} = await setup(t)
    const lock = lockPathFor(file)
    const before = await fs.readFile(file)
    const child = fileURLToPath(new URL('./log-lock-stop.mjs', import.meta.url))
    const stopped = spawnSync(process.execPath,[child,file,point],
      {encoding:'utf8',windowsHide:true,timeout:15000})
    assert.ifError(stopped.error)
    assert.equal(stopped.status,exit,stopped.stderr)
    assert.deepEqual(await fs.readFile(file),before)
    const raw = await fs.readFile(lock,'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (point === 'published') {
      const lease = JSON.parse(raw)
      assert.equal(lease.pid,stopped.pid)
      assert(lease.lease && lease.host)
      await fs.utimes(lock,new Date(0),new Date(0))
    }
    const store = new MemoryStore(file,{lockRetries:3,lockBackoffMs:[2],lockStaleMs:1})
    const log = new TaskLogStore(store,{busyMs:250})
    const ack = await log.manage(post,owner)
    assert.equal(ack.seq,1,JSON.stringify({point,raw,ack}))
    assert.deepEqual(await log.manage(post,owner),ack)
    const closed = await store.closeTask({sessionId:owner,taskId,conclusion:'recovered'})
    assert.equal(closed.discussion?.throughSeq,1,JSON.stringify(closed))
    assert.equal(closed.discussion.closed,true)
    assert((await store.remember({sessionId:owner,content:'next save',summary:'after recovery'})).id)
    if (point !== 'published') assert.equal(raw,null)
    await assert.rejects(fs.stat(lock),{code:'ENOENT'})
  })
}

test('unknown legacy lock is never reclaimed solely because of age', async t => {
  const {file,post} = await setup(t)
  const lock = lockPathFor(file)
  const store = new MemoryStore(file,{lockRetries:0,lockStaleMs:1})
  const log = new TaskLogStore(store,{busyMs:0})
  const before = await fs.readFile(file)
  for (const raw of ['', '{"pid":', '{}']) {
    await fs.writeFile(lock,raw)
    await fs.utimes(lock,new Date(0),new Date(0))
    assert.equal((await log.manage(post,owner)).code,'BUSY')
    await assert.rejects(store.remember({sessionId:owner,summary:'no fallback',content:'locked'}),{code:'MEMORY_BUSY'})
    assert.equal(await fs.readFile(lock,'utf8'),raw)
    assert.deepEqual(await fs.readFile(file),before)
  }
})


test('staging failure cannot remove a winner or fall back to an unlocked write', async t => {
  const {file} = await setup(t)
  const {acquireLock} = await import('../src/store-lock.js')
  const holder = await acquireLock(file)
  assert(holder.ok)
  const lock = lockPathFor(file)
  const initial = await fs.readFile(file)
  const before = await fs.readFile(lock)
  const open = fs.open
  let attempts = 0
  try {
    fs.open = async function(path, ...args) {
      if (String(path).includes('.mnemos-lease-') && args[0] === 'wx') {
        attempts++
        throw Object.assign(new Error('synthetic full volume'),{code:'ENOSPC'})
      }
      return open.call(this,path,...args)
    }
    const other = new MemoryStore(file,{lockRetries:0})
    await assert.rejects(other.remember({sessionId:owner,summary:'must not commit',content:'conflict'}),{code:'MEMORY_BUSY'})
    assert(attempts > 0)
    assert.deepEqual(await fs.readFile(lock),before)
    assert.deepEqual(await fs.readFile(file),initial)
  } finally {
    fs.open = open
    await releaseLock(file,holder)
  }
})

test('transient release failure cannot strand a live owner or erase a replacement', async t => {
  const {file} = await setup(t)
  const {acquireLock} = await import('../src/store-lock.js')
  const lock = lockPathFor(file)
  const read = fs.readFile
  for (const replace of [false,true]) {
    const holder = await acquireLock(file)
    assert(holder.ok)
    let injected = false
    const other = lockBody(process.pid,undefined,Date.now()+60000)
    fs.readFile = async function(path,...args) {
      if (path === lock && !injected) {
        injected = true
        if (replace) await fs.writeFile(lock,other,'utf8')
        throw Object.assign(new Error('simulated sharing violation'),{code:'EBUSY'})
      }
      return read.call(this,path,...args)
    }
    try { await releaseLock(file,holder) } finally { fs.readFile = read }
    assert(injected)
    if (replace) assert.equal(await fs.readFile(lock,'utf8'),other)
    else await assert.rejects(fs.stat(lock),{code:'ENOENT'})
  }
})

test('busy owner cannot be bypassed by a plain save; rejected edits are not committed by the next save', async t => {
  const {file,store,post} = await setup(t)
  const {acquireLock}=await import('../src/store-lock.js')
  const initial = await fs.readFile(file)
  const lease=await acquireLock(file)
  assert(lease.ok)
  try {
    const options={sessionId:owner,summary:'rejected edit',content:'never committed',supersedes:[post.target]}
    const actions=await Promise.allSettled([store.remember(options),store.remember({...options,supersedes:[]})])
    for(const action of actions){assert.equal(action.status,'rejected');assert.equal(action.reason.code,'MEMORY_BUSY')}
    assert.deepEqual(await fs.readFile(file),initial)
    await store.ensureLoaded()
    assert.equal(store.memories.get(post.target).source,'internal')
    assert.equal([...store.memories.values()].some(m=>m.summary==='rejected edit'),false)
  } finally {await releaseLock(file,lease)}
  await store.remember({sessionId:owner,summary:'new edit',content:'committed later'})
  const committed=JSON.parse(await fs.readFile(file,'utf8'))
  assert(!committed.some(m=>m.summary==='rejected edit'))
  assert(committed.some(m=>m.summary==='new edit'))
  assert.equal(committed.find(m=>m.id===post.target).source,'internal')
})


test('parallel stale recovery is serialized and never consumes the next live lease', async t => {
  const {acquireLock}=await import('../src/store-lock.js')
  const {file}=await setup(t)
  const lock=lockPathFor(file)
  const exited=spawnSync(process.execPath,['-e','process.exit(0)'],{stdio:'ignore',windowsHide:true,timeout:10000})
  assert.equal(exited.status,0)
  const stale=lockBody(exited.pid,undefined,1)
  await fs.writeFile(lock,stale,{flag:'wx'})
  await fs.utimes(lock,new Date(0),new Date(0))
  const {DatabaseSync}=await import('node:sqlite')
  const guard=new DatabaseSync(`${lock}.recovery.sqlite`)
  const take=()=>acquireLock(file,{retries:3,backoffMs:[2],staleMs:1})
  try {
    guard.exec('BEGIN IMMEDIATE')
    const refused=await take()
    assert.equal(refused.ok,false)
    assert.equal(refused.contended,true)
    assert.equal(await fs.readFile(lock,'utf8'),stale)
  } finally {guard.close()}
  const claims=await Promise.all(Array.from({length:6},take))
  const acquired=claims.filter(c=>c.ok)
  assert.equal(acquired.length,1,JSON.stringify(claims))
  const [winner]=acquired
  try {
    const next=await fs.readFile(lock,'utf8')
    assert.equal(JSON.parse(next).pid,process.pid)
    await fs.utimes(lock,new Date(0),new Date(0))
    assert.equal((await take()).ok,false)
    assert.equal(await fs.readFile(lock,'utf8'),next)
  } finally {await releaseLock(file,winner)}
  await assert.rejects(fs.stat(lock),{code:'ENOENT'})
})

// The close is already past its final check. Let a real second process run before rename.
for (const mode of ['bind','first-log','remember']) {
  test(`a paused live closer keeps its main lock despite expiry: ${mode}`, async t => {
    const {file,store} = await setup(t)
    const {taskId,graphId} = await store.openTask({sessionId:owner,goal:'rename exclusion',assignments:[{id:'w',task:'review'}]})
    const {id:target} = await store.remember({sessionId:owner,taskId,summary:'public',content:'proposal'})
    const id = `ptr:task/${taskId}/discussion`
    const log = new TaskLogStore(store)
    if (mode==='bind') assert((await log.manage({id,type:'log',opId:'open',action:'create'},owner)).ok)
    const child = fileURLToPath(new URL('./log-contender.mjs',import.meta.url))
    const rename = fs.rename
    let peer, paused = false
    fs.rename = async function(src,dst,...rest) {
      if (!paused && dst===file && src.startsWith(file+'.') && src.endsWith('.tmp')) {
        paused=true
        const run=spawnSync(process.execPath,[child,file,owner,taskId,target,mode],
          {encoding:'utf8',windowsHide:true,timeout:15000})
        assert.ifError(run.error)
        assert.equal(run.status,0,run.stderr)
        peer=JSON.parse(run.stdout)
      }
      return rename.call(this,src,dst,...rest)
    }
    let closed
    try {closed=await store.closeTask({sessionId:owner,taskId,conclusion:'final'})} finally {fs.rename=rename}
    assert(paused && peer?.aged,JSON.stringify({closed,peer}))
    assert.equal(closed.ok,true,JSON.stringify({closed,peer}))
    assert.equal(peer.committed,false,JSON.stringify(peer))
    assert.equal(peer.stolen,0,JSON.stringify(peer))
    assert.equal(peer.preserved,true)
    const saved=JSON.parse(await fs.readFile(file,'utf8')).find(row=>row.id===graphId)
    assert(saved.tags.includes('closed'))
    if (mode==='first-log') {
      assert.equal(saved.task.discussion,undefined)
      assert.equal((await log.manage({id,type:'log',opId:'retry',action:'create'},owner)).code,'CLOSED')
    } else if(mode==='bind'){
      assert.equal(saved.task.discussion.closed,true)
      assert.equal(saved.task.discussion.throughSeq,0)
    }
  })
}

for (const action of ['append','close','expire']) {
  test(`lost main lock before ${action} cannot publish, or release the replacement lock`, async t => {
    const {file,store,log,taskId,id,post} = await setup(t)
    const initial = await fs.readFile(file)
    const lockFile = lockPathFor(file)
    const readView = store._readPointerView.bind(store)
    let changed = false
    const replace = lockBody(process.pid,undefined,Date.now()+60000)
    store._readPointerView = async () => {
      const view = await readView()
      if (!changed && await fs.stat(lockFile).catch(()=>null)) {
        changed = true
        await fs.writeFile(lockFile,replace,'utf8')
      }
      return view
    }
    const op = () => action === 'append' ? log.manage(post,owner) : action === 'close'
      ? store.closeTask({sessionId:owner,taskId,conclusion:'done'}) : store.expireTask({taskId})
    const result = await op()
    assert(changed)
    const retained = await fs.readFile(lockFile,'utf8').catch(()=>null)
    assert.deepEqual([result.ok,retained===replace],[false,true])
    await releaseLock(file)
    store._readPointerView = readView
    assert.deepEqual(await fs.readFile(file),initial)
    const page = await log.resolve(id,owner)
    assert.deepEqual([page.closed,page.throughSeq],[false,0])
    assert.equal((await op()).ok,true)
  })
}

test('lock loss after Log seal but before graph rename leaves an idempotently recoverable fence', async t => {
  const {file,store,log,taskId,id,post} = await setup(t)
  assert.equal((await log.manage(post,owner)).seq,1)
  const initial = await fs.readFile(file)
  const lockFile = lockPathFor(file)
  const replace = lockBody(process.pid,undefined,Date.now()+60000)
  const write = fs.writeFile
  let changed = false
  fs.writeFile = async function(path,...rest) {
    const result = await write.call(this,path,...rest)
    if (!changed && String(path).startsWith(file+'.') && String(path).endsWith('.tmp')) {
      changed = true
      await write(lockFile,replace)
    }
    return result
  }
  const close = () => store.closeTask({sessionId:owner,taskId,conclusion:'done'})
  let result
  try { result = await close() } finally { fs.writeFile = write }
  assert(changed)
  const retained = await fs.readFile(lockFile,'utf8').catch(()=>null)
  assert.deepEqual([result.ok,retained===replace],[false,true])
  await releaseLock(file)
  assert.deepEqual(await fs.readFile(file),initial)
  const snapshot = await log.resolve(id,owner)
  assert.equal(snapshot.closed,true)
  assert.equal(snapshot.throughSeq,1)
  const retry = await close()
  assert.equal(retry.ok,true)
  assert.equal(retry.discussion.rev,snapshot.rev)
})

for (const point of ['before','after']) {
  test(`process exits ${point} SQLite COMMIT, before response: recovery is exactly once`, async t => {
    const {file,post,id} = await setup(t)
    const sidecar = taskLogFileFor(file)
    const worker = fileURLToPath(new URL('./log-stop.mjs',import.meta.url))
    const before = await fs.readFile(sidecar)
    const crash = spawnSync(process.execPath,[worker,file,owner,point,JSON.stringify(post)],
      {encoding:'utf8',windowsHide:true,timeout:15000})
    assert.ifError(crash.error)
    assert.equal(crash.status,point==='before'?71:72,crash.stderr)
    const lock = lockPathFor(file)
    assert.equal(JSON.parse(await fs.readFile(lock,'utf8')).pid,crash.pid)
    if (point==='before') {
      const journal = await fs.readFile(sidecar+'-journal')
      assert(journal.length > 512)
      assert.equal(journal.subarray(0,8).toString('hex'),'d9d505f920a163d7','must hit hot rollback journal')
      assert.notDeepEqual(await fs.readFile(sidecar),before)
    }
    await fs.utimes(lock,new Date(0),new Date(0))
    const logs = new TaskLogStore(new MemoryStore(file))
    if (point==='after') assert.equal((await logs.resolve(id,owner)).throughSeq,1)
    const ack = await logs.manage(post,owner)
    assert.equal(ack.seq,1,JSON.stringify(ack))
    assert.deepEqual(await logs.manage(post,owner),ack)
    const page = await logs.resolve(id,owner)
    assert.equal(page.throughSeq,1)
    assert.equal(page.items[0].targetId,post.target)
    await assert.rejects(fs.stat(sidecar+'-journal'),{code:'ENOENT'})
  })
}
