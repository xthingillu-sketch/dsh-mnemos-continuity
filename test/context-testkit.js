/**
 * context 测试工具：假 Session（按 DSH 0.4.0-rc.2 的 surface 规则校验 replace/append、
 * 禁重入发布）、假 ctx（可卸载）、假 work（段表）、输出 schema 轻校验。
 * 真实宿主形态由 lab 的 test/state-host-*.mjs 另行验证；这里只做确定性单测。
 */
import assert from 'node:assert/strict'

export function createHub() {
  const listeners = new Map()
  return {
    listeners,
    on(event, fn) {
      let set = listeners.get(event)
      if (!set) { set = new Set(); listeners.set(event, set) }
      set.add(fn)
      return () => set.delete(fn)
    },
    call(event, ...args) {
      const set = listeners.get(event)
      if (!set) return undefined
      let last
      for (const fn of [...set]) last = fn(...args)
      return last
    },
  }
}

export function createFakeCtx(hub, { logger = { warn() {} } } = {}) {
  let active = true
  const offs = []
  return {
    logger,
    on(event, fn) {
      const wrapped = (...args) => { if (active) return fn(...args) }
      offs.push(hub.on(event, wrapped))
      return () => { active = false }
    },
    get() { return undefined },
    dispose() { active = false; for (const off of offs.splice(0)) off() },
  }
}

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

function cloneNodes(nodes) { return nodes.slice() }

export function createFakeSession({ id = 'session-1', hub = createHub() } = {}) {
  const events = []
  let nodes = []
  let appending = false
  const session = {
    id, hub,
    get events() { return events },
    get seq() { return events.length },
    get appending() { return appending },
    surface: { get nodes() { return nodes.slice() } },
    eventAt(seq) { return events[seq] },
    async readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to) },
    deriveEventMessage(event) {
      switch (event?.type) {
        case 'user/message': return event.data
        case 'system/message':
        case 'developer/message':
        case 'assistant/message': return event.data.message.content.length > 0 ? event.data.message : null
        case 'tool/result': return event.data.message
        default: return null
      }
    },
    deriveMessages() { return nodes.map((seq) => session.deriveEventMessage(events[seq])).filter(Boolean) },
    append(...args) {
      if (appending) throw new Error('session append cannot reenter while another append is being published')
      const batch = Array.isArray(args[0]) ? args[0] : [[args[0], args[1], args[2]]]
      const base = events.length
      const nextNodes = cloneNodes(nodes)
      const pending = []
      batch.forEach((input, index) => {
        const [type, data, opts] = input
        if (typeof type !== 'string' || !data || typeof data !== 'object') throw new Error('bad event input')
        if (!SURFACE_TYPES.has(type) && type !== 'tool/call' && type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch' &&
            type !== 'turn/start' && type !== 'turn/end' && type !== 'step/start' && type !== 'step/end') throw new Error(`unsupported event type ${type}`)
        const seq = base + index
        const event = { type, seq, time: Date.now(), data }
        if (opts?.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs.slice()
        if (SURFACE_TYPES.has(type)) {
          if (!opts || opts.surfaceOp === undefined) throw new Error(`${type} at seq ${seq} lacks surfaceOp`)
          if (opts.surfaceOp === 'append') {
            event.surfaceOp = 'append'
            nextNodes.push(seq)
          } else if (opts.surfaceOp && opts.surfaceOp.op === 'replace') {
            const { startSeq, endSeq } = opts.surfaceOp
            const a = nextNodes.indexOf(startSeq)
            const b = nextNodes.indexOf(endSeq)
            if (a === -1 || b === -1) throw new Error(`surface replace at seq ${seq}: start/end not in surface (${startSeq},${endSeq})`)
            if (a > b) throw new Error(`surface replace at seq ${seq}: start after end`)
            if (startSeq >= seq || endSeq >= seq) throw new Error(`surface replace at seq ${seq}: start/end must be earlier events`)
            const shadowed = nextNodes.slice(a, b + 1)
            const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
            if (sources.length === 0) throw new Error('sourceEventSeqs must not be empty')
            if (new Set(sources).size !== sources.length) throw new Error('sourceEventSeqs must not contain duplicates')
            if (sources.some((s) => s >= seq)) throw new Error('sourceEventSeqs must reference earlier events')
            const missing = shadowed.filter((s) => !sources.includes(s))
            if (missing.length > 0) throw new Error(`sourceEventSeqs must include every shadowed surface node; missing ${missing.join(',')}`)
            if (a === 0 && events[shadowed[0]]?.type === 'system/message') {
              if (type !== 'system/message' || shadowed.length !== 1) throw new Error('surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node')
            }
            nextNodes.splice(a, b - a + 1, seq)
            event.surfaceOp = { op: 'replace', startSeq, endSeq }
          } else {
            throw new Error(`${type} at seq ${seq} has invalid surfaceOp`)
          }
        } else if (opts && opts.surfaceOp !== undefined) {
          throw new Error(`${type} is log-only and cannot carry surfaceOp`)
        }
        pending.push(event)
      })
      appending = true
      try {
        for (const event of pending) events.push(event)
        nodes = nextNodes
        for (const event of pending) hub.call('session/event', session, event)
      } finally { appending = false }
      return Array.isArray(args[0]) ? pending : pending[0]
    },
  }
  return session
}

export function createFakeWork(segmentsByWork = {}) {
  const segments = segmentsByWork
  const hit = (seq) => {
    for (const [workId, list] of Object.entries(segments)) {
      for (const seg of list ?? []) {
        if (seq >= seg.start && (seg.end === null || seg.end === undefined || seq < seg.end)) return workId
      }
    }
    return null
  }
  return {
    at(sessionId, seq) { const workId = hit(seq); return workId ? { workId, sessionId, seq } : null },
    async current(sessionId, seq) {
      const workId = hit(seq) ?? Object.keys(segments)[0] ?? 'work-default'
      return { ok: true, workId, sessionId, seq }
    },
    segments(sessionId, workId) { return (segments[workId] ?? []).map((seg) => ({ ...seg })) },
    setSegments(workId, list) { segments[workId] = list },
  }
}

export function checkSchema(schema, value, path = 'value') {
  const violations = []
  if (!schema || typeof schema !== 'object') return violations
  const type = schema.type
  const typeOf = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  const okType = type === undefined || type === typeOf || (type === 'integer' && typeOf === 'number' && Number.isInteger(value))
  if (!okType) { violations.push(`${path}: expected ${type}, got ${typeOf}`); return violations }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) violations.push(`${path}: not in enum`)
  if (type === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) violations.push(`${path}.${key}: missing`)
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) violations.push(...checkSchema(child, value[key], `${path}.${key}`))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!(key in (schema.properties ?? {}))) violations.push(`${path}.${key}: undeclared`)
    }
  } else if (type === 'array' && schema.items) {
    value.forEach((item, index) => violations.push(...checkSchema(schema.items, item, `${path}[${index}]`)))
  }
  return violations
}

export function assertSchema(schema, value) {
  assert.deepEqual(checkSchema(schema, value), [])
}

// ---------- 常用事件构造 ----------

export function systemMessage(text, sections, extra = {}) {
  return {
    id: `sys-${Math.random().toString(36).slice(2, 10)}`,
    role: 'system',
    content: text ? [{ type: 'text', text }] : [],
    source: { kind: 'system-prompt', ...(sections ? { sections } : {}), ...extra },
  }
}

export function userMessage(text) {
  return { id: `u-${Math.random().toString(36).slice(2, 10)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

export function assistantToolCallMessage(calls, text = '') {
  const content = []
  if (text) content.push({ type: 'text', text })
  for (const call of calls) content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments ?? '{}' })
  return {
    id: `a-${Math.random().toString(36).slice(2, 10)}`, role: 'assistant', content,
    source: { kind: 'model', provider: 'fake', model: 'fake-1' },
  }
}

export function toolResultMessage(callId, text, isError = false) {
  return {
    id: `t-${Math.random().toString(36).slice(2, 10)}`, role: 'tool', toolCallId: callId,
    source: { kind: 'tool', callId }, content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}),
  }
}

export function appendSystemHead(session, text = 'SYSTEM HEAD 身份段', { sections = [{ name: 'identity', order: 0, state: 'active', contentIndex: 0 }] } = {}) {
  return session.append('system/message', { turn: 1, step: 1, message: systemMessage(text, sections) }, { surfaceOp: 'append' })
}

export function appendUser(session, text) {
  return session.append('user/message', userMessage(text), { surfaceOp: 'append' })
}

export function appendAssistantCall(session, calls, text = '') {
  return session.append('assistant/message', { turn: 1, step: 1, message: assistantToolCallMessage(calls, text), stream: [] }, { surfaceOp: 'append' })
}

export function appendToolCall(session, callId, name, turn = 1, step = 1) {
  return session.append('tool/call', { turn, step, callId, name, arguments: '{}' })
}

export function appendToolResult(session, callId, text, callSeq, { isError = false } = {}) {
  return session.append('tool/result', { turn: 1, step: 1, message: toolResultMessage(callId, text, isError) },
    { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
}
