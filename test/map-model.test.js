import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

// A simple full-copy oracle: it never queries the event log or uses its key versions.
test('each historical Map revision agrees with a separate full-copy model over mixed updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-model-map-'))
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5, retryDelay:80}))
  const file = join(dir, 'synthetic.json')
  const cards = Array.from({length:13}, (_,i) => ({
    id:randomUUID(), source:i%2 ? 'internal' : 'external', summary:`card-${i}`,
  }))
  const records = new Map(cards.map(card => [card.id,card]))
  await writeFile(file, JSON.stringify(cards))
  const actor = {sessionId:'local',maintainer:true}
  const lookup = id => records.get(id)
  const base = 'ptr:global/model/目录'
  const store = new PointerStore(file)
  const keys = Array.from({length:34}, (_,i) => `k${i}`)
  const history = [null, new Map()]
  assert.equal((await store.manage({id:base,type:'map',action:'create',opId:'init'}, actor, lookup)).rev,1)
  let state = 710202, removed = 0, stale = 0, reborn = 0, reads = 0
  const choose = bound => {
    state = (Math.imul(state,1664525) + 1013904223) >>> 0
    return (state >>> 8) % bound
  }
  for (let i = 0; i < 186; i++) {
    const previous = history.at(-1)
    const key = keys[choose(keys.length)]
    const old = previous.get(key)
    const expectedKeyRev = old?.keyRev || 0
    const remove = Boolean(old?.targetId) && choose(3) === 0
    const targetId = remove ? undefined : cards[choose(cards.length)].id
    const req = {id:base,key,expectedKeyRev,action:remove ? 'remove':'put',opId:`op${i}`}
    if (targetId) req.target = targetId
    if (expectedKeyRev > 0 && choose(4) === 1) {
      const bad = {...req, expectedKeyRev:expectedKeyRev-1, opId:`stale${i}`}
      const conflict = await store.manage(bad, actor, lookup)
      assert.equal(conflict.code, 'CONFLICT')
      assert.equal(conflict.currentKeyRev, expectedKeyRev)
      stale++
    }
    if (remove) removed++
    else if (old && !old.targetId) reborn++
    const rev = history.length, keyRev = expectedKeyRev + 1
    const r = await store.manage(req,actor,lookup)
    assert.deepEqual([r.rev,r.keyRev],[rev,keyRev])
    history.push(new Map(previous).set(key,{key,keyRev,rev,targetId}))
  }
  assert(removed > 0 && stale > 0 && reborn > 0)
  const db = pointerFileFor(file), image = await readFile(db)
  for (let rev = 1; rev < history.length; rev++) {
    const expected = [...history[rev].values()].filter(x => x.targetId).sort((a,b) => b.rev-a.rev)
    const actual = []
    let cursor
    do {
      const options = {limit:choose(30)+1, ...(cursor ? {cursor} : {})}
      const page = await new PointerStore(file).resolve(`${base}@${rev}`,actor,lookup,options)
      assert.equal(page.mode,'pinned')
      assert.equal(page.rev,rev)
      for (const {summary,source,...row} of page.items) {
        const card = lookup(row.targetId)
        assert.equal(source,card.source)
        assert.equal(summary,card.summary)
        actual.push(row)
      }
      cursor = page.nextCursor
      assert.equal(page.hasMore, Boolean(cursor))
      assert(++reads <= history.length * keys.length)
    } while (cursor)
    assert.deepEqual(actual, expected, `historical snapshot @${rev}`)
  }
  assert.deepEqual(await readFile(db),image)
  t.diagnostic(JSON.stringify({versions:history.length-1, removed, stale, reborn, reads}))
})
