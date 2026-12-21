import { createHash } from 'node:crypto'
import { classifyActionTitle } from '../src/fansearch-delivery.js'

// Lost historical metadata / selection bias. Even a stripped flag must not release these batches.
const diagnosticSnapshots = new Set([
  '28f307a63c9ab1ab81d24abb733f85688781a0a637c31e778c2d53ae752513db',
  'd10405996daf9be7d2730b09b835dc0037f634ff6c0a13ed8abef42427f76f0b',
])

// Offline only. Return anonymous counts and ordinal IDs, never text or memory IDs.
export function scoreReplay(frozen, labels, runs, checks) {
  const samples = frozen.samples
  if (createHash('sha256').update(JSON.stringify(samples)).digest('hex') !== frozen.sha256) throw Error('snapshot mismatch')
  const ids = new Set(samples.map(s => s.id))
  if (ids.size !== samples.length || samples.some(s => !Number.isSafeInteger(s.id) || s.id < 1 || !s.user.trim())) throw Error('invalid sample')
  const index = rows => {
    if (!Array.isArray(rows) || rows.length !== ids.size || rows.some(r => !ids.has(r.id))) throw Error('incomplete pairing')
    const map = new Map(rows.map(r => [r.id, r]))
    if (map.size !== ids.size) throw Error('duplicate pairing')
    return map
  }
  const expected = index(labels)
  const silent = samples.filter(s => !s.assistant.trim()).length
  if (silent !== frozen.noProse || samples.length - silent !== frozen.withProse) throw Error('stratum mismatch')
  const kinds = new Set(samples.map(s => classifyActionTitle(s.title).kind))
  const gaps = []
  if (frozen.diagnosticOnly === true || diagnosticSnapshots.has(frozen.sha256)) gaps.push('diagnostic-only')
  if (samples.length < 24 || silent < 12) gaps.push('sample-size')
  for (const kind of ['empty','generic']) if (!kinds.has(kind)) gaps.push(kind)
  if (!samples.some(s => /[一-龥]/u.test(s.user))) gaps.push('chinese')
  if (!labels.some(l => l.conflict === true)) gaps.push('conflict')
  if (!labels.some(l => l.partialVectors === true)) gaps.push('partial-vectors')
  for (const key of ['sameCorpus','sameIndex','sameContext','blinded','noWait','noLeak','sessionIsolation']) if (checks?.[key] !== true) gaps.push(key)
  const validList = a => Array.isArray(a) && a.every(id => typeof id === 'string' && id.trim()) && new Set(a).size === a.length
  for (const label of labels) {
    const groups = [label.relevant, label.misleading, label.neutral === undefined ? [] : label.neutral]
    if (!groups.every(validList) || !validList(groups.flat())) throw Error('invalid labels')
    if (!label.relevant.length || label.disputed === true) gaps.push(`unresolved:${label.id}`)
  }
  const routes = {}
  for (const route of ['A','B','C']) {
    const results = index(runs[route])
    const totals = { silentEffective: 0, hit1: 0, hit3: 0, misleading: 0 }
    const rows = samples.map(s => {
      const {status, hits} = results.get(s.id), label = expected.get(s.id)
      if (!['ok','empty','failed','not-triggered'].includes(status) || !validList(hits) || (status === 'ok') !== Boolean(hits.length)) throw Error('invalid outcome')
      if (hits.some(id => !label.relevant.includes(id) && !label.misleading.includes(id) && !label.neutral?.includes(id))) {
        gaps.push(`unjudged:${route}:${s.id}`)
      }
      const rank = hits.findIndex(id => label.relevant.includes(id)) + 1
      const misleading = hits.filter(id => label.misleading.includes(id)).length
      const noProse = !s.assistant.trim()
      totals.silentEffective += Number(noProse && rank > 0)
      totals.hit1 += Number(rank === 1)
      totals.hit3 += Number(rank > 0 && rank <= 3)
      totals.misleading += misleading
      return {id:s.id, noProse, status, rank, misleading, disputed:label.disputed === true}
    })
    routes[route] = { totals, rows }
  }
  const a = routes.A.totals, b = routes.B.totals
  const improved = b.silentEffective > a.silentEffective && b.hit1 >= a.hit1 && b.hit3 >= a.hit3 && b.misleading <= a.misleading
  return {n:samples.length, silent, distinctInputs:new Set(samples.map(s=>s.user.trim())).size, routes, gaps, improved, pass:improved && gaps.length === 0}
}
