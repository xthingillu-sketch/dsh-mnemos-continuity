// Shared pure readers. No subscriptions, persistence or host lifecycle.
import { extractUserText } from './user-signals.js'

export function nodeText(ev, msg) {
  const fromDerived = msg ? extractUserText(msg) : ''
  if (fromDerived) return fromDerived
  const type = ev?.type
  const data = ev?.data
  if (!data || typeof data !== 'object') return ''
  if (type === 'user/message') return extractUserText(data)
  if (type === 'system/message' || type === 'developer/message' || type === 'assistant/message' || type === 'tool/result') {
    return extractUserText(data.message)
  }
  return ''
}

/** 这次工具结果是否失败。以派生消息的 isError 为主，原始 error 字段为辅。 */
export function isToolFailure(ev) {
  if (ev?.type !== 'tool/result') return false
  if (ev.data?.message?.isError === true) return true
  const err = ev.data?.error
  return Boolean(err && typeof err === 'object')
}
