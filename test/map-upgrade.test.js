// The V1 fingerprint comes from the independently archived 67c15d51 P1 package.
// For the real two-build exercise, run with MNEMOS_P1_ROOT set to that unpacked package.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const v1Schema = '0f095883fc8500ba3f72891be8304126ccd579d21009a185db24269842319135'
const sha = buf => createHash('sha256').update(buf).digest('hex')

async function previousStore() {
  const root = process.env.MNEMOS_P1_ROOT
  if (!root) return PointerStore
  const files = {
    'pointer-store.js': 'dd0fa904dfb0a5a6bb594a90a1ebcb9ca5322ab76a034b80f2005ee27ff4067f',
    'pointer-ref.js': 'eb061f5006dedf2119f1e0503a5fc0e39418232e55e31ec2af02b076b9905810',
    'secret-patterns.js': 'f678cc1c4a799ee3201bf3dde54e25f74b649a55c4a53d3e7d9649d19503bae9',
  }
  for (const [file, expected] of Object.entries(files)) {
    assert.equal(sha(await readFile(join(root,'src',file))), expected, 'P1 source mismatch: '+file)
  }
  return (await import(pathToFileURL(join(root,'src','pointer-store.js')).href)).PointerStore
}

function info(file) {
  const db = new DatabaseSync(file, {readOnly: true})
  try {
    const rows = db.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all()
    const version = db.prepare('PRAGMA user_version').get().user_version
    return {hash:sha(JSON.stringify(rows)), version}
  } finally { db.close() }
}

test('P1 upgrade: old receipts and snapshots survive; only a committed first Map upgrades v1', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-archive-map-'))
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5, retryDelay:80}))
  const path = join(dir, 'memory.json')
  const A = randomUUID(), B = randomUUID()
  const rows = [{id:A,source:'internal',summary:'old ref'}, {id:B,source:'external',summary:'later ref'}]
  const main = JSON.stringify(rows)
  await writeFile(path, main)
  const lookup = id => rows.find(r => r.id === id)
  const owner = {sessionId:'upgrade',maintainer:true}
  const ref = 'ptr:global/ref', map = 'ptr:global/map'
  const Previous = await previousStore()
  t.diagnostic(Previous === PointerStore ? 'schema-pinned Ref writer' : 'verified P1 package writer and reader')
  const before = new Previous(path)
  const candidate = new PointerStore(path)
  const write = (store, args) => store.manage(args, owner, lookup)
  const create = {action:'create',type:'ref',id:ref,target:A,opId:'original'}
  const move = {action:'set',id:ref,target:B,expectedRev:1,opId:'old-set'}
  const original = await write(before, create)
  const moved = await write(before, move)
  assert.equal(moved.rev, 2)
  const file = pointerFileFor(path)
  assert.deepEqual(info(file), {hash:v1Schema,version:1})
  const snapshot = await readFile(file)
  const init = {action:'create', type:'map', id:map, opId:'first-map'}
  assert.equal((await candidate.resolve(ref,owner,lookup)).targetId, B)
  assert.equal((await write(candidate,{...init,id:ref})).ok,false)
  assert.equal((await candidate.manage(init,{sessionId:null,maintainer:false},lookup)).code,'UNAVAILABLE')
  assert.equal((await write(candidate,{...init,opId:create.opId})).code,'OP_REUSED')
  assert.deepEqual(await readFile(file),snapshot)
  const created = await candidate.manage(init,{...owner,maintainer:false},lookup)
  assert.equal(created.rev,1,JSON.stringify(created))
  assert.notEqual(created.pointerId,original.pointerId)
  assert.equal(info(file).version,2)
  const current = new PointerStore(path)
  assert.deepEqual(await write(current,init),created)
  assert.deepEqual(await write(current,create),original)
  assert.deepEqual(await write(current,move),moved)
  assert.equal((await current.resolve(ref+'@1',owner,lookup)).targetId,A)
  assert.equal((await current.resolve(ref,owner,lookup)).targetId,B)
  assert.deepEqual((await write(current,{action:'history',id:ref})).items.map(i=>i.rev),[2,1])
  const stale = {...move,expectedRev:2,target:A,opId:'after-upgrade'}
  if (Previous !== PointerStore) {
    const image = await readFile(file)
    assert.equal((await write(before,stale)).code,'STORE_UNAVAILABLE')
    assert.equal((await before.resolve(ref,owner,lookup)).code,'STORE_UNAVAILABLE')
    assert.deepEqual(await readFile(file),image)
  }
  assert.equal((await write(current,stale)).rev,3)
  assert.equal((await write(current,{action:'put',id:map,key:'视频',target:B,expectedKeyRev:0,opId:'put'})).rev,2)
  assert.equal((await current.resolve(map+'@2#视频',owner,lookup)).targetId,B)
  assert.equal(await readFile(path,'utf8'),main)
})

test('v1 to v2: a fault after writing the first Map event rolls back both database metadata and event', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-ddl-rollback-'))
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5, retryDelay:80}))
  const file = join(dir, 'memory.json')
  const target = randomUUID()
  const lookup = id => id === target ? {id,source:'internal'} : undefined
  const actor = {sessionId:'owner', maintainer:true}
  await writeFile(file,JSON.stringify([lookup(target)]))
  const Previous = await previousStore()
  const old = new Previous(file)
  const ref = {action:'create',type:'ref',target,opId:'v1',id:'ptr:global/pre'}
  const original = await old.manage(ref,actor,lookup)
  assert.equal(original.rev,1)
  const dbFile = pointerFileFor(file)
  const start = await readFile(dbFile)
  const store = new PointerStore(file)
  const init = {action:'create',type:'map',id:'ptr:global/next',opId:'up'}
  // In this isolated test process, abort at COMMIT only after verifying both DDL and the first row.
  const exec = DatabaseSync.prototype.exec
  let faulted = false
  let failed
  try {
    DatabaseSync.prototype.exec = function (sql, ...rest) {
      if (sql === 'COMMIT' && this.prepare('PRAGMA user_version').get().user_version === 2 &&
          this.prepare('SELECT count(*) AS n FROM map_events').get().n === 1) {
        faulted = true
        throw new Error('synthetic interrupted schema upgrade')
      }
      return exec.call(this,sql,...rest)
    }
    failed = await store.manage(init,actor,lookup)
  } finally { DatabaseSync.prototype.exec = exec }
  assert(faulted,'fault injection did not reach COMMIT')
  assert.deepEqual(failed,{ok:false,code:'STORE_UNAVAILABLE'})
  assert.deepEqual(await readFile(dbFile),start)
  assert.deepEqual(info(dbFile),{hash:v1Schema,version:1})
  assert.deepEqual(await old.manage(ref,actor,lookup),original)
  const retried = await store.manage(init,actor,lookup)
  assert.equal(retried.rev,1)
  assert.deepEqual(await store.manage(init,actor,lookup),retried)
  assert.equal(info(dbFile).version,2)
})
