/**
 * Context 纯函数层：从 DSH Session 原始事件里取可读原文、核对工具配对平衡、
 * 找重置锚点、清点在途/迟到调用。不触碰宿主对象、不做 I/O，便于离线单测。
 *
 * 事件形状来源（本机 DSH 0.4.0-rc.2，app.asar 内源码）：
 *  - dsh-session/src/types.ts  SessionEventMap：user/message 的 data 就是 UserMessage；
 *    assistant/system/developer 走 data.message；tool/result 走 data.message + toolCallId。
 *  - dsh-tools/src/batch.ts：tool/call（log-only）、tool/result（surface append，message.toolCallId 配对）。
 *  - dsh-tool-registry-ptc/src/types.ts：tool/ptc-dispatch-start 与 tool/ptc-dispatch（log-only，subCallId 配对）。
 *  - dsh-compaction/src/tool-pairing.ts：平衡判定只看 assistant/message 的 tool-call 数与 tool/result 数。
 */

export const RESET_SOURCE_KIND = 'mnemos-work-reset'

const TEXT_BEFORE = 60
const TEXT_AFTER = 80

function jsonArgs(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value ?? null) } catch { return '' }
}

/** 把 content 块数组转成模型可见文本（text 与 tool-call 参数；不含 reasoning）。 */
export function blocksText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-call') {
      parts.push(`[tool-call ${typeof block.name === 'string' ? block.name : ''}] ${jsonArgs(block.arguments)}`)
    } else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push('[file]')
  }
  return parts.join('\n')
}

/** 一条 user/message 是否某次重置写下的首注（raw log 里可查）。 */
export function isResetMarker(event, resetId) {
  if (event?.type !== 'user/message') return false
  const source = event?.data?.source
  if (!source || typeof source !== 'object' || source.kind !== RESET_SOURCE_KIND) return false
  if (typeof source.resetId !== 'string' || !source.resetId) return false
  return resetId === undefined ? true : source.resetId === resetId
}



/**
 * 把一条 SessionEvent 读成可回看条目；不是消息/调用的事件返回 null。
 * @returns {{seq:number,type:string,role:string,text:string,reset?:true,toolName?:string,callId?:string,isError?:true}|null}
 */
export function eventEntry(event) {
  const seq = event?.seq
  const data = event?.data
  if (!Number.isSafeInteger(seq) || seq < 0 || !data || typeof data !== 'object') return null
  const type = event.type
  switch (type) {
    case 'user/message': {
      const entry = { seq, type, role: 'user', text: blocksText(data.content) }
      if (isResetMarker(event)) entry.reset = true
      return entry
    }
    case 'assistant/message':
      return { seq, type, role: 'assistant', text: blocksText(data.message?.content) }
    case 'system/message':
      return { seq, type, role: 'system', text: blocksText(data.message?.content) }
    case 'developer/message':
      return { seq, type, role: 'developer', text: blocksText(data.message?.content) }
    case 'tool/result': {
      const entry = { seq, type, role: 'tool', text: blocksText(data.message?.content) }
      if (data.message?.isError === true) entry.isError = true
      if (typeof data.message?.toolCallId === 'string') entry.callId = data.message.toolCallId
      else if (typeof data.message?.source?.callId === 'string') entry.callId = data.message.source.callId
      return entry
    }
    case 'tool/call':
      return { seq, type, role: 'tool-call', text: `${typeof data.name === 'string' ? data.name : ''} ${jsonArgs(data.arguments)}`.trim(),
        ...(typeof data.name === 'string' ? { toolName: data.name } : {}),
        ...(typeof data.callId === 'string' ? { callId: data.callId } : {}) }
    case 'tool/ptc-dispatch-start':
      return { seq, type, role: 'ptc-call', text: `${typeof data.name === 'string' ? data.name : ''} ${jsonArgs(data.arguments)}`.trim(),
        ...(typeof data.name === 'string' ? { toolName: data.name } : {}),
        ...(typeof data.subCallId === 'string' ? { callId: data.subCallId } : {}) }
    case 'tool/ptc-dispatch': {
      const entry = { seq, type, role: 'ptc-result', text: `${typeof data.name === 'string' ? data.name : ''} ${blocksText(data.content)}`.trim(),
        ...(typeof data.name === 'string' ? { toolName: data.name } : {}),
        ...(typeof data.subCallId === 'string' ? { callId: data.subCallId } : {}) }
      if (data.isError === true) entry.isError = true
      return entry
    }
    default:
      return null
  }
}

/**
 * 除了要求工具调用闭合，还必须按调用 ID 对上，不能靠总数相抵。
 * @returns {{ok:true,after:boolean[],finalOpen:number}|{ok:false,reason:string,at:number}}
 */
export function surfaceBalance(nodes, getEvent) {
  if (!Array.isArray(nodes)) return { ok: false, reason: 'NO_SURFACE', at: -1 }
  const open = new Set()
  const after = []
  for (let i = 0; i < nodes.length; i++) {
    const seq = nodes[i]
    const event = typeof getEvent === 'function' ? getEvent(seq) : undefined
    if (!event) return { ok: false, reason: 'SURFACE_EVENT_MISSING', at: i }
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) for (const block of content) if (block?.type === 'tool-call') {
        if (!block.id || open.has(block.id)) return { ok: false, reason: 'DUPLICATE_OR_MISSING_CALL', at: i }
        open.add(block.id)
      }
    } else if (event.type === 'tool/result') {
      const msg = event.data?.message
      if (!open.delete(msg?.toolCallId ?? msg?.source?.callId)) return { ok: false, reason: 'ORPHAN_TOOL_RESULT', at: i }
    }
    after.push(open.size === 0)
  }
  return { ok: true, after, finalOpen: open.size }
}

/**
 * 清点原生与 PTC 调用：每条有 callSeq 与 resultSeq?；未结算的即在途。
 * @returns {Array<{callId:string,name:string,kind:'native'|'ptc',callSeq:number,resultSeq:number|null,isError?:boolean,parentCallId?:string}>}
 */
export function createCallCollector() {
  const byId = new Map()
  const entries = []
  const keyOf = (kind, id) => `${kind}:${id}`
  return {
    observe(ev) {
      if (!ev) return
      if (ev.type === 'tool/call') {
        const callId = ev.data?.callId
        if (typeof callId !== 'string' || !callId) return
        const key = keyOf('native', callId)
        if (byId.has(key)) return
        const entry = { callId, name: typeof ev.data?.name === 'string' ? ev.data.name : '', kind: 'native', callSeq: ev.seq, resultSeq: null }
        byId.set(key, entry)
        entries.push(entry)
      } else if (ev.type === 'tool/result') {
        const callId = ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId
        const entry = byId.get(keyOf('native', callId))
        if (entry && entry.resultSeq === null) {
          entry.resultSeq = ev.seq
          if (ev.data?.message?.isError === true) entry.isError = true
        }
      } else if (ev.type === 'tool/ptc-dispatch-start') {
        const callId = ev.data?.subCallId
        if (typeof callId !== 'string' || !callId) return
        const key = keyOf('ptc', callId)
        if (byId.has(key)) return
        const entry = { callId, name: typeof ev.data?.name === 'string' ? ev.data.name : '', kind: 'ptc', callSeq: ev.seq, resultSeq: null }
        if (typeof ev.data?.parentCallId === 'string') entry.parentCallId = ev.data.parentCallId
        byId.set(key, entry)
        entries.push(entry)
      } else if (ev.type === 'tool/ptc-dispatch') {
        const callId = ev.data?.subCallId
        const entry = byId.get(keyOf('ptc', callId))
        if (entry && entry.resultSeq === null) {
          entry.resultSeq = ev.seq
          if (ev.data?.isError === true) entry.isError = true
        }
      }
    },
    finish() { return entries },
  }
}


/** 在文本里找原文子串（大小写不敏感），命中返回第一处与片段；否则 null。 */
export function findQuote(text, needle, { before = TEXT_BEFORE, after = TEXT_AFTER } = {}) {
  if (typeof text !== 'string' || typeof needle !== 'string' || !needle) return null
  const haystack = text.toLowerCase()
  const query = needle.toLowerCase()
  const index = haystack.indexOf(query)
  if (index === -1) return null
  let matchCount = 0
  for (let at = index; at !== -1; at = haystack.indexOf(query, at + 1)) matchCount += 1
  const start = Math.max(0, index - before)
  const end = Math.min(text.length, index + needle.length + after)
  return {
    snippet: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
    matchCount,
    index,
  }
}
