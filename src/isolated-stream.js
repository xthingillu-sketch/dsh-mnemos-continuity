export async function finishIsolatedStream(iterator, aborted) {
  if (!iterator) return true
  if (typeof iterator.return !== 'function') return false
  try {
    const closing = Promise.resolve(iterator.return()).then(result => result?.done === true, () => false)
    return await Promise.race([closing, aborted])
  } catch { return false }
}

export async function readIsolatedJSON(llm, { provider, model }, text, { signal, maxChars = 24000, parse = JSON.parse }) {
  if (!provider || !model || typeof llm?.stream !== 'function') throw new Error('ISOLATED_ROUTE_UNAVAILABLE')
  signal.throwIfAborted()
  let iterator, onAbort, aborted, answer = ''
  try {
    aborted = new Promise(resolve => {
      onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    iterator = llm.stream({ provider, model, signal, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })[Symbol.asyncIterator]()
    while (!signal.aborted) {
      const next = await Promise.race([iterator.next(), aborted])
      signal.throwIfAborted()
      if (!next || next.done) break
      const chunk = next.value
      if (chunk.type === 'text-delta') {
        answer += chunk.text || ''
        if (answer.length > maxChars) throw new Error('ISOLATED_RESPONSE_TOO_LARGE')
      } else if (chunk.type === 'finish') {
        if (chunk.reason?.kind !== 'stop') break
        return parse(answer)
      }
    }
    signal.throwIfAborted()
    throw new Error('ISOLATED_INCOMPLETE_RESPONSE')
  } finally {
    const cleaned = await finishIsolatedStream(iterator, aborted)
    if (onAbort) signal.removeEventListener('abort', onAbort)
    signal.throwIfAborted()
    if (!cleaned) throw new Error('ISOLATED_CLEANUP_FAILED')
  }
}
