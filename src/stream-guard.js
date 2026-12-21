import { randomUUID } from 'node:crypto'

// One detector per argument stream. Never retain the generated text.
export function whitespaceGuard() {
  let quoted = false, escaped = false, count = 0, start = 0
  return (delta, now) => {
    for (const ch of delta) {
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === String.fromCharCode(92)) escaped = true
        else if (ch === '"') quoted = false
      } else if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
        if (count++ === 0) start = now
        if (count >= 4096 && now - start >= 10000) return true
      } else {
        count = 0
        quoted = ch === '"'
      }
    }
    return false
  }
}

// Only observe the first uncommitted PTC block. The agent loop owns retries.
export function installStreamGuard(ctx, clock = () => performance.now(), cleanupMs = 2000) {
  const attempts = new WeakMap()
  const retried = new WeakMap()
  ctx.on('agent/request-error', (event, next) => {
    const { signal, failure, turn, step } = event
    // DSH snapshots chunks before assembly, so failure identity is not stable.
    const expected = attempts.get(signal)?.failure
    if (!expected || failure?.code !== expected.code || failure.message !== expected.message) return next()
    attempts.delete(signal)
    signal.throwIfAborted()
    const last = retried.get(signal)
    if (last && last.turn === turn && last.step === step) return undefined
    retried.set(signal, { turn, step })
    return { kind: 'retry' }
  }, { prepend: true })
  ctx.on('llm/stream', (options, next) => {
    const { signal } = options
    if (!options.sessionId || !signal) return next()
    // A turn shares its signal across steps. Invalidate even unconsumed failures.
    const attempt = {}
    attempts.set(signal, attempt)
    if (options.tools?.length !== 1 || options.tools[0]?.name !== 'run_code') return next()
    return monitor(next(), signal, attempt)
  }, { prepend: true })

  async function* monitor(source, signal, attempt) {
    const check = whitespaceGuard()
    let index, id, named = false, first = true, watching = true, closed = false
    const iterator = source[Symbol.asyncIterator]()
    async function close() {
      closed = true
      let timer
      try {
        if (typeof iterator.return !== 'function') throw new Error('STREAM_CLEANUP_UNCONFIRMED')
        const result = await Promise.race([iterator.return(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('STREAM_CLEANUP_TIMEOUT')), cleanupMs)
        })])
        if (result?.done !== true) throw new Error('STREAM_CLEANUP_UNCONFIRMED')
      } finally { clearTimeout(timer) }
    }
    try {
      for (;;) {
        const { value: chunk, done } = await iterator.next()
        if (done) { closed = true; return }
        signal.throwIfAborted()
        if (first && chunk.type === 'block-start' && chunk.blockType === 'tool-call' && Number.isInteger(chunk.index)) {
          index = chunk.index
        } else if (watching && chunk.type === 'tool-call-delta' && Number.isInteger(chunk.index) &&
            (first || chunk.index === index) && (!id || chunk.id === id) && typeof chunk.argumentsDelta === 'string' &&
            (!chunk.name || chunk.name === 'run_code')) {
          index = chunk.index
          id ||= chunk.id
          named ||= chunk.name === 'run_code'
          if (check(chunk.argumentsDelta, clock()) && named) {
            await close()
            signal.throwIfAborted()
            const failure = Object.freeze({ code: 'INVALID_TOOL_ARGUMENTS', message: `TOOL_ARGUMENT_WHITESPACE_LIMIT:${randomUUID()}` })
            if (attempts.get(signal) !== attempt) throw new Error('STREAM_ATTEMPT_SUPERSEDED')
            attempt.failure = failure
            yield { type: 'finish', reason: { kind: 'error', failure } }
            return
          }
        } else watching = false
        first = false
        yield chunk
      }
    } finally { if (!closed) await close() }
  }
}
