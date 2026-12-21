import {buildQuery,collectAssociativeSentences} from '../src/fansearch.js'

// Read-only coverage diagnostic. No cache keys, text or vectors in the result.
export function legacyCoverage(cache, corpus) {
  const keys = new Set()
  let prefix, dimension
  for (const [key,v] of Object.entries(cache)) {
    const pair = key.split(String.fromCharCode(0))
    if (pair.length !== 2 || !pair[0] || !pair[1]) throw Error('invalid key')
    prefix ??= pair[0]
    if (prefix !== pair[0]) throw Error('mixed namespaces')
    if (!Array.isArray(v) || !v.length || !v.every(Number.isFinite)) throw Error('invalid vector')
    dimension ??= v.length
    if (dimension !== v.length) throw Error('mixed dimensions')
    keys.add(pair[1])
  }
  const sentences = [...collectAssociativeSentences(corpus)]
  const queries = Object.fromEntries(['A','B','C'].map(k=>[k,{total:0,covered:0}]))
  return {
    observe(route, query) {
      const counts = queries[route]
      counts.total++
      if (keys.has(buildQuery(query).text)) counts.covered++
    },
    counts() {
      return {dimension:dimension??0, sentences:sentences.length, covered:sentences.filter(s=>keys.has(s)).length, queries:structuredClone(queries)}
    },
  }
}
