import { createHash, createHmac, randomBytes } from 'node:crypto'
import { redactSecrets } from '../src/secret-patterns.js'
import { scoreReplay } from './replay-score.mjs'

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const clean = text => {
  if (typeof text !== 'string' || !text.trim()) throw Error('missing display text')
  return redactSecrets(text).replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, '[ID]')
}

// Lock expectations before any route output is available. Keep this object private.
export function lockExpectations(frozen, expected) {
  if (digest(frozen.samples) !== frozen.sha256 || expected.length !== frozen.samples.length) throw Error('invalid baseline')
  const rows = frozen.samples.map(({id}, i) => {
    const row = expected[i]
    if (row.id !== id || !Array.isArray(row.relevant) || row.relevant.some(x => typeof x !== 'string' || !x.trim()) || new Set(row.relevant).size !== row.relevant.length) throw Error('invalid expected ids')
    const reasons = ['missing-prior-evidence','insufficient-context']
    if (row.relevant.length ? row.unresolved !== undefined : !reasons.includes(row.unresolved)) throw Error('invalid expected ids')
    return {id, relevant:[...row.relevant], ...(row.unresolved ? {unresolved:row.unresolved} : {}), conflict:row.conflict === true, partialVectors:row.partialVectors === true}
  })
  const data = { snapshot:frozen.sha256, rows }
  return {data, hash:digest(data)}
}

// To resume, the coordinator keeps the same random 32-byte key outside the ballot.
export function blindPacket(frozen, lock, runs, excerpts, key = randomBytes(32)) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw Error('invalid recovery key')
  const batch = digest([lock.hash, runs])
  const opaque = (purpose, fields) => createHmac('sha256', key).update(JSON.stringify([purpose,batch,fields])).digest('hex')
  if (digest(lock.data) !== lock.hash || lock.data.snapshot !== frozen.sha256) throw Error('baseline changed')
  const labels = lock.data.rows.map(row => ({...row, misleading:[]}))
  scoreReplay(frozen, labels, runs, {}) // validate sample pairing and outcome shape only
  const items = [], keys = new Map()
  for (const s of frozen.samples) {
    const union = new Set(['A','B','C'].flatMap(r => runs[r].find(x => x.id === s.id).hits))
    for (const hit of union) {
      const token = opaque('candidate', [s.id,hit])
      keys.set(token,{id:s.id,hit})
      items.push({token, intent:clean(s.user), excerpt:clean(excerpts.get(s.id)?.get(hit))})
    }
  }
  items.sort((a,b) => a.token < b.token ? -1 : a.token > b.token ? 1 : 0)
  const packet = {items, hash:opaque('packet',digest(items))}
  const originalHash = packet.hash, originalItems = digest(items)
  const seal = digest([lock.hash, runs, packet.hash, [...keys]])
  // Never serialize the key map or raw outputs into the public packet.
  function collect(ballot, checks) {
    if (digest(lock.data)!==lock.hash || digest(packet.items)!==originalItems || packet.hash!==originalHash || digest([lock.hash,runs,packet.hash,[...keys]])!==seal || ballot.hash!==packet.hash) throw Error('packet changed')
    const votes = ballot.votes
    if (!Array.isArray(votes) || votes.length!==keys.size || new Set(votes.map(v=>v.token)).size!==keys.size) throw Error('incomplete ballot')
    const result = new Map(labels.map(row=>[row.id,{...row,neutral:[],misleading:[]}]))
    for (const {token,verdict} of votes) {
      if (!keys.has(token) || !['relevant','neutral','misleading','disputed'].includes(verdict)) throw Error('invalid vote')
      const {id,hit}=keys.get(token), row=result.get(id)
      if (verdict==='disputed' || row.relevant.includes(hit)!==(verdict==='relevant')) row.disputed=true
      else if (verdict!=='relevant') row[verdict].push(hit)
    }
    return scoreReplay(frozen,[...result.values()],runs,checks)
  }
  return {packet,collect}
}
