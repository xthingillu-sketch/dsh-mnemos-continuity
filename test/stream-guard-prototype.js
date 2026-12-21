import { whitespaceGuard } from '../src/stream-guard.js'
export { whitespaceGuard }
// The host's prepared stream and waterfall continuation are both single use.
// Wrap each newly opened iterator; for-await alone ignores return().done.
function checkedStream(source, ctl, signal, cleanupMs) {
  const iterator = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]()
  return {
    [Symbol.asyncIterator]() { return this },
    next: () => iterator.next(),
    async return() {
      ctl.abort()
      if (typeof iterator.return !== 'function') throw new Error('STREAM_CLEANUP_UNCONFIRMED')
      let timer, cancel
      try {
        const closed = Promise.resolve(iterator.return())
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('STREAM_CLEANUP_TIMEOUT')), cleanupMs)
          cancel = () => reject(signal.reason)
          signal?.addEventListener('abort', cancel, { once: true })
          if (signal?.aborted) cancel()
        })
        const result = await Promise.race([closed, deadline])
        if (result?.done !== true) throw new Error('STREAM_CLEANUP_UNCONFIRMED')
        return result
      } finally {
        clearTimeout(timer)
        if (cancel) signal?.removeEventListener('abort', cancel)
      }
    },
  }
}

// Integration seam for an owner of the request, not a reusable next().
export function guardPrepared(prepare, options, clock) {
  return guardRunCode(async signal => {
    const request = { ...options, signal }
    const call = await prepare(request)
    signal.throwIfAborted()
    return call.stream(request)
  }, options.signal, clock)
}

// Only retry an uncommitted, single run_code block. Never replay emitted chunks.
export async function* guardRunCode(open, signal, clock = () => performance.now(), cleanupMs = 2000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted()
    const ctl = new AbortController()
    const combined = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal
    const check = whitespaceGuard()
    const pending = []
    let named = false, index, size = 0, retry = false, passthrough = false, id
    try {
      for await (const chunk of checkedStream(await open(combined), ctl, signal, cleanupMs)) {
        combined.throwIfAborted()
        if (passthrough) { yield chunk; continue }
        if (!pending.length && chunk.type === 'block-start' && chunk.blockType === 'tool-call' && Number.isInteger(chunk.index)) {
          index = chunk.index
          id = undefined
          pending.push(chunk); continue
        }
        if (pending.length && chunk.type === 'tool-call-delta' && chunk.index === index && (!id || id === chunk.id) &&
            (!chunk.name || chunk.name === 'run_code') && typeof chunk.argumentsDelta === 'string') {
          id ||= chunk.id; named ||= chunk.name === 'run_code'
          size += chunk.argumentsDelta.length
          if (check(chunk.argumentsDelta, clock()) && named) {
            retry = true
            ctl.abort()
            break
          }
          pending.push(chunk)
          if (size < 262144 && pending.length < 16384) continue
        } else pending.push(chunk)
        passthrough = true
        yield* pending
        pending.length = 0
      }
      signal?.throwIfAborted()
      if (!retry) { yield* pending; return }
    } finally { ctl.abort() }
  }
  throw new Error('TOOL_ARGUMENT_WHITESPACE_LIMIT')
}
