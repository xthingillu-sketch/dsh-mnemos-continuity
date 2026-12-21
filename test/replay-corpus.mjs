import {createHash} from 'node:crypto'
import {MemoryStore} from '../src/store.js'
import {redactSecrets} from '../src/secret-patterns.js'

// Conservative present-day subset, not a reconstruction of historical corpus membership.
export function priorCorpus(records, cutoff) {
  if (!Number.isSafeInteger(cutoff) || cutoff <= 0) throw Error('invalid cutoff')
  const store = new MemoryStore('offline-only')
  store.memories = new Map(records.map(r => [r.id, r]))
  if (store.memories.size !== records.length) throw Error('duplicate records')
  const rows = []
  for (const m of store.fansearchCorpus()) {
    if (!m.id || m.source === 'deprecated' || m.supersededBy || typeof m.summary !== 'string' || !m.summary.trim() || m.summary.length > 600 || (m.source === 'autobiography' && m.category === 'identity')) continue
    if (m.version !== 1 || ![m.createdAt,m.recency].every(t => Number.isSafeInteger(t) && t > 0 && t < cutoff) || m.recency < m.createdAt) continue
    const {id,source,category,layer,salience,recency,createdAt} = m
    rows.push({id,source,category,layer,salience,recency,createdAt,summary:redactSecrets(m.summary),tags:(m.tags||[]).map(t=>redactSecrets(t))})
  }
  rows.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
  return {cutoff,rows,sha256:createHash('sha256').update(JSON.stringify([cutoff,rows])).digest('hex')}
}
