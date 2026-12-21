#!/usr/bin/env node
/**
 * Read-only audit of an explicitly selected memory snapshot and its Ref database.
 * Usage: node scripts/memory-integrity-check.mjs <memory.json> [--json]
 * Exit: 0 = no failures; 1 = invariant failed; 2 = bad arguments or unreadable snapshot.
 * For a consistent audit, use a quiescent dataset or a copied snapshot with its sidecars.
 */
import { realpath } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parsePointerRef } from '../src/pointer-ref.js'
import { PointerStore } from '../src/pointer-store.js'
import { MemoryStore } from '../src/store.js'

const ARCHIVE_TAGS = new Set(['window-archive', 'recent-window-archive', '旧窗归档', 'snapshot', 'session-archive'])
const UUID_AT_START = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/
const AUDIT_ACTOR = { sessionId: 'session-memory-integrity-check', maintainer: false }
const UNKNOWN_ACTOR = { sessionId: null, maintainer: false }
const hasTag = (record, tag) => Array.isArray(record.tags) && record.tags.includes(tag)
const isFrozen = record => record.archiveOf != null || (Array.isArray(record.tags) && record.tags.some(tag => ARCHIVE_TAGS.has(tag)))
const isRetired = record => record.source === 'deprecated' || Boolean(record.supersededBy)
const isActive = record => !isRetired(record) && !isFrozen(record)
const isThreadCard = record => isActive(record) && record.category !== 'identity' && Number.isFinite(record.createdAt) &&
  record.source === 'autobiography' && record.layer === 'permanent' &&
  (hasTag(record, 'rolling-window') || hasTag(record, 'recent-window'))
const MAX_COLLECTION_PAGES = 1000

function validCollectionHeader(page) {
  return Boolean(page) && typeof page === 'object' && page.ok === true && page.kind === 'collection' &&
    typeof page.pointerId === 'string' && page.pointerId.length > 0 &&
    Number.isSafeInteger(page.rev) && page.rev > 0 &&
    (page.mode === 'live' || page.mode === 'pinned') &&
    Array.isArray(page.items) && typeof page.hasMore === 'boolean'
}

function validCollectionItem(item) {
  return Boolean(item) && typeof item === 'object' && !Array.isArray(item) &&
    typeof item.key === 'string' && item.key.length > 0 &&
    Number.isSafeInteger(item.keyRev) && item.keyRev > 0 &&
    Number.isSafeInteger(item.rev) && item.rev > 0
}

// A directory reference is only as good as its whole snapshot. Follow every
// nextCursor while pinning kind/pointerId/rev/mode to the first page, and
// reject missing, repeated or looping cursors rather than trusting page one.
export async function collectCollection(id, actor, lookup, db, firstPage) {
  let page = firstPage
  if (page === undefined) {
    try { page = await db.resolve(id, actor, lookup) }
    catch (error) { return { ok: false, code: 'INCOMPLETE_PAGE', message: `读取目录首屏失败：${error?.message || error}` } }
  }
  if (!validCollectionHeader(page)) {
    return { ok: false, code: 'INCOMPLETE_PAGE', message: '目录页缺少有效的 kind/pointerId/rev/mode/items/hasMore' }
  }
  const { pointerId, rev, mode } = page
  const items = []
  const keys = new Set()
  const cursors = new Set()
  let pages = 0
  let truncated = false
  for (;;) {
    if (!validCollectionHeader(page) || page.pointerId !== pointerId || page.rev !== rev || page.mode !== mode) {
      return { ok: false, code: 'INCOMPLETE_PAGE', message: '目录翻页中页头与首屏不一致或失效' }
    }
    if (pages >= MAX_COLLECTION_PAGES) {
      return { ok: false, code: 'INCOMPLETE_PAGE', message: `目录超过 ${MAX_COLLECTION_PAGES} 页仍声称有下一页` }
    }
    pages += 1
    for (const item of page.items) {
      if (!validCollectionItem(item)) {
        return { ok: false, code: 'INCOMPLETE_PAGE', message: '目录页含缺少 key/keyRev/rev 的无效条目' }
      }
      if (keys.has(item.key)) {
        return { ok: false, code: 'INCOMPLETE_PAGE', message: `目录翻页出现重复键 ${item.key}` }
      }
      keys.add(item.key)
      items.push(item)
    }
    if (page.truncated === true) truncated = true
    if (page.hasMore === false) break
    const cursor = page.nextCursor
    if (typeof cursor !== 'string' || !cursor) {
      return { ok: false, code: 'INCOMPLETE_PAGE', message: '目录 hasMore=true 但缺少 nextCursor' }
    }
    if (cursors.has(cursor)) {
      return { ok: false, code: 'INCOMPLETE_PAGE', message: '目录 nextCursor 重复，翻页循环' }
    }
    cursors.add(cursor)
    try { page = await db.resolve(id, actor, lookup, { cursor }) }
    catch (error) { return { ok: false, code: 'INCOMPLETE_PAGE', message: `读取目录下一页失败：${error?.message || error}` } }
  }
  return { ok: true, kind: 'collection', pointerId, rev, mode, items, pages, truncated }
}

function bareRef(text) {
  // Bare prose ends at whitespace, Chinese semicolon or full stop. Other
  // punctuation may be literal. Do not clip a suffix that looks like syntax;
  // use backticks for addresses whose names contain either prose delimiter.
  const token = /^[^\p{White_Space}]+/u.exec(text)[0]
  const end = /[；。](?![；。]*[@#/\\:])/.exec(token)?.index
  return end === undefined ? token : token.slice(0, end)
}

function addresses(text) {
  const found = []
  for (const match of text.matchAll(/open:/g)) {
    const at = match.index + match[0].length
    const rest = text.slice(at)
    if (rest.startsWith('ptr:')) {
      // A matching code fence is an explicit boundary, never a guess from the
      // parser or a lookup of progressively shorter prefixes.
      const fence = /`+$/.exec(text.slice(0, match.index))?.[0]
      let end
      if (fence) {
        for (const span of rest.matchAll(/`+/g)) {
          if (span[0] === fence) {
            end = span.index
            break
          }
        }
      }
      const id = !fence ? bareRef(rest) : end === undefined ? rest : rest.slice(0, end)
      found.push({ at: match.index, id, ref: true, unclosed: Boolean(fence) && end === undefined })
    } else {
      const uuid = UUID_AT_START.exec(rest)?.[0]
      if (uuid) found.push({ at: match.index, id: uuid, ref: false })
    }
  }
  return found
}

export async function checkMemoryIntegrity(memoryFile) {
  if (typeof memoryFile !== 'string' || !memoryFile.trim()) throw new Error('必须显式指定 memory.json 路径')
  const file = await realpath(memoryFile)
  const { records: byId } = await new MemoryStore(file).readPointerView()
  const records = [...byId.values()]
  const db = new PointerStore(file)
  const lookup = id => byId.get(id)
  const resolutions = new Map()
  async function resolveAddress(address) {
    if (!address.ref) {
      const target = lookup(address.id)
      return target ? { target } : { code: 'TARGET_MISSING' }
    }
    if (address.unclosed) return { code: 'INVALID_REF' }
    if (!resolutions.has(address.id)) {
      const parsed = parsePointerRef(address.id)
      let result = { ok: false, code: 'INVALID_REF' }
      // An offline audit has no authority to assume ownership of session refs.
      if (parsed?.ok) {
        const actor = parsed.scope === 'session' ? UNKNOWN_ACTOR : AUDIT_ACTOR
        result = await db.resolve(address.id, actor, lookup)
        if (result?.ok && result.kind === 'collection') {
          result = await collectCollection(address.id, actor, lookup, db, result)
        }
      }
      const target = result.ok && lookup(result.targetId)
      resolutions.set(address.id, result.ok
        ? result.kind === 'collection'
          ? { collection: result, mode: result.mode }
          : target ? { target, mode: result.mode } : { code: 'TARGET_MISSING' }
        : { code: result.code, message: result.message })
    }
    return resolutions.get(address.id)
  }

  const report = { file, records: records.length, pointerRefs: 0, liveIdentityPointers: 0, budget: [], fails: [], warns: [] }
  const fail = (code, msg) => report.fails.push({ code, msg })
  const warn = (code, msg) => report.warns.push({ code, msg })
  function checkTarget(prefix, from, address, result, emit) {
    const label = `${from.id} -> open:${address.id}`
    if (result.collection) return true
    if (!result.target) {
      if (result.code === 'TARGET_MISSING') emit(`${prefix}-missing`, `${label} 目标不存在`)
      else if (result.code === 'TARGET_DEPRECATED') emit(`${prefix}-deprecated`, `${label} 指向已作废记录`)
      else emit(`${prefix}-ref`, `${label} 无法解析 (${result.code}${result.message ? `：${result.message}` : ''})`)
      return false
    }
    if (isRetired(result.target)) {
      if (isActive(from)) emit(`${prefix}-deprecated`, `${label} 指向已作废记录`)
      return false
    }
    return true
  }

  // A. Check all explicit references. Archive text is frozen and is not an active reference.
  const summaries = new Map()
  for (const record of records) {
    const summary = addresses(record.summary || '')
    summaries.set(record.id, summary)
    const refs = [...summary, ...addresses(record.detail || '')]
    report.pointerRefs += refs.length
    if (isFrozen(record)) continue
    for (const address of refs) {
      const result = await resolveAddress(address)
      if (!isActive(record) && result.code === 'TARGET_DEPRECATED') continue
      checkTarget('A', record, address, result, isActive(record) ? fail : warn)
    }
  }

  // B. Keep the legacy purpose-prefix check; an alias and a UUID may also share a target.
  const livePointers = records.filter(record => isActive(record) && hasTag(record, 'identity-pointer'))
  report.liveIdentityPointers = livePointers.length
  const purposes = new Map()
  const targets = new Map()
  const group = (index, key, id) => {
    const ids = index.get(key) || new Set()
    ids.add(id)
    index.set(key, ids)
  }
  for (const record of livePointers) {
    const refs = summaries.get(record.id)
    const summary = record.summary || ''
    const first = refs[0]
    const purpose = first ? summary.slice(0, first.at) + summary.slice(first.at + 5 + first.id.length) : summary
    group(purposes, purpose.slice(0, 24), record.id)
    for (const address of refs) {
      const result = await resolveAddress(address)
      if (result.target && !isRetired(result.target)) group(targets, result.target.id, record.id)
    }
  }
  for (const [key, ids] of purposes) {
    if (ids.size > 1) fail('B-dup', `活跃 identity-pointer 用途重复（${key}…）：${[...ids].join(', ')}`)
  }
  for (const [targetId, ids] of targets) {
    if (ids.size > 1) fail('B-dup', `活跃 identity-pointer 目标重复（${targetId}）：${[...ids].join(', ')}`)
  }

  // C. Use the latest write-time inject snapshot per budget layer, not the deprecation time.
  const layers = new Map()
  for (const record of records) {
    const inject = record.inject
    if (!inject || typeof inject.usedChars !== 'number') continue
    const key = inject.budgetConfigKey || 'legacy'
    const at = typeof record.createdAt === 'number' ? record.createdAt : 0
    const prev = layers.get(key)
    if (!prev || at > prev.at) layers.set(key, { key, at, used: inject.usedChars, budget: inject.budget, injected: !!inject.injected })
  }
  for (const layer of [...layers.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)))) {
    const date = new Date(layer.at)
    if (![layer.used, layer.budget, date.getTime()].every(Number.isFinite)) {
      fail('C-budget', `身份预算层 ${layer.key} 的快照无效`)
      continue
    }
    const b = { ...layer, headroom: layer.budget - layer.used, at: date.toISOString() }
    report.budget.push(b)
    if (b.headroom <= 0) fail('C-budget', `身份预算层 ${b.key} 已满 ${b.used}/${b.budget}（快照 ${b.at}）`)
    else if (b.headroom < 80) warn('C-budget', `身份预算层 ${b.key} 仅剩 ${b.headroom} 字（${b.used}/${b.budget}，快照 ${b.at}）`)
  }

  // D. A dangling supersession after a hard delete is historical, so it stays a warning.
  for (const record of records) {
    if (record.supersededBy && !byId.has(record.supersededBy)) warn('D-dangling', `${record.id} 的 supersededBy=${record.supersededBy} 不存在`)
  }

  // F. A window entity is not a hook. The one live hook must route to the latest live window.
  let newest
  for (const record of records) {
    // An explicit rolling-window marker is authoritative for freshness even
    // when its backup-layer metadata is wrong. Do not hide a newer bad card.
    const candidate = hasTag(record, 'rolling-window') || (hasTag(record, 'recent-window') && record.source === 'autobiography')
    if (isActive(record) && record.category !== 'identity' && candidate && Number.isFinite(record.createdAt) &&
        (!newest || record.createdAt >= newest.createdAt)) {
      newest = record
    }
  }
  if (newest && (newest.source !== 'autobiography' || newest.layer !== 'permanent')) {
    fail('F-window-layer', `最新窗口 ${newest.id} 不是 autobiography/permanent 备份`)
  }
  const hooks = livePointers.filter(record =>
    record.source === 'autobiography' && record.category === 'identity' && /最近窗口/.test(record.summary || ''))
  if (hooks.length > 1) {
    fail('F-multi', `活跃「最近窗口」钩子 ${hooks.length} 条：${hooks.map(record => record.id).join(', ')}`)
  } else if (hooks.length === 0) {
    if (newest) fail('F-none', `最新窗口 ${newest.id} 没有活跃入口`)
    else warn('F-none', '没有活跃的「最近窗口」钩子')
  } else {
    const hook = hooks[0]
    const refs = summaries.get(hook.id)
    if (refs.length !== 1) {
      fail(refs.length ? 'F-multiopen' : 'F-noopen', `「最近窗口」钩子 ${hook.id} 的摘要必须恰有一个 open: 地址`)
    } else {
      const address = refs[0]
      const result = await resolveAddress(address)
      if (result.collection) {
        const directory = result.collection
        if (address.ref && directory.mode !== 'live') {
          fail('F-pinned', `「最近窗口」钩子不能固定历史修订：${address.id}`)
        }
        if (directory.items.length === 0) {
          fail('F-empty', `「最近窗口」目录 ${address.id} 为空，不能作为活入口`)
        } else {
          const seen = new Map()
          for (const item of directory.items) {
            const where = `「最近窗口」目录 ${address.id} 键 ${item.key}`
            if (item.code === 'TARGET_MISSING') { fail('F-missing', `${where} 目标不存在（TARGET_MISSING）`); continue }
            if (item.code === 'TARGET_DEPRECATED') { fail('F-deprecated', `${where} 指向已作废记录（TARGET_DEPRECATED）`); continue }
            if (item.code || typeof item.targetId !== 'string') {
              fail('F-card', `${where} 不是有效线程卡（${item.code || '缺少 targetId'}）`)
              continue
            }
            const target = lookup(item.targetId)
            if (!target || target.id !== item.targetId) { fail('F-missing', `${where} 目标不存在`); continue }
            if (isRetired(target)) { fail('F-deprecated', `${where} 指向已作废记录`); continue }
            if (isFrozen(target)) { fail('F-card', `${where} 目标 ${target.id} 是已归档历史记录，不是活线程卡`); continue }
            if (!isThreadCard(target)) {
              fail('F-card', `${where} 目标 ${target.id} 不是有效窗口线程卡`)
              continue
            }
            if (seen.has(item.targetId)) {
              fail('F-dup', `「最近窗口」目录 ${address.id} 重复指向 ${item.targetId}：键 ${seen.get(item.targetId)}、${item.key}`)
              continue
            }
            seen.set(item.targetId, item.key)
          }
          if (!newest) fail('F-nowindow', '没有活跃的窗口记录可核对')
          else if (!seen.has(newest.id)) fail('F-stale', `「最近窗口」目录 ${address.id} 未覆盖最新窗口 ${newest.id}`)
          else if (newest.layer !== 'permanent') warn('F-layer', `「最近窗口」目录 ${address.id} 的最新目标 ${newest.id} 不是 permanent`)
        }
      } else if (result.code === 'INCOMPLETE_PAGE') {
        fail('F-page', `「最近窗口」钩子 ${hook.id} 的目录分页不完整：${result.message || '页或游标不一致'}`)
      } else if (checkTarget('F', hook, address, result, fail)) {
        const target = result.target
        if (address.ref && result.mode !== 'live') fail('F-pinned', `「最近窗口」钩子不能固定历史修订：${address.id}`)
        if (target.layer !== 'permanent') warn('F-layer', `「最近窗口」目标 ${target.id} 不是 permanent`)
        if (!newest) fail('F-nowindow', '没有活跃的窗口记录可核对')
        else if (newest.id !== target.id) fail('F-stale', `「最近窗口」钩子指向 ${target.id}，但最新窗口是 ${newest.id}`)
      }
    }
  }
  return report
}

async function main(args) {
  const files = args.filter(arg => !arg.startsWith('--'))
  const flags = args.filter(arg => arg.startsWith('--'))
  if (files.length !== 1 || flags.length > 1 || flags.some(flag => flag !== '--json')) {
    console.error('用法: node scripts/memory-integrity-check.mjs <memory.json> [--json]')
    return 2
  }
  try {
    const report = await checkMemoryIntegrity(files[0])
    if (flags.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`memory.json: ${report.file}`)
      console.log(`记录 ${report.records} 条；open: 引用 ${report.pointerRefs} 处；活跃 identity-pointer ${report.liveIdentityPointers} 条`)
      if (report.budget.length) console.log('身份注入预算：' + report.budget.map(b => `${b.key} ${b.used}/${b.budget}（余 ${b.headroom} 字，${b.at}）`).join('；'))
      console.log(`FAIL ${report.fails.length}`)
      for (const f of report.fails) console.log(`  [${f.code}] ${f.msg}`)
      if (report.warns.length) console.log(`WARN ${report.warns.length}`)
      for (const w of report.warns) console.log(`  [${w.code}] ${w.msg}`)
    }
    return report.fails.length ? 1 : 0
  } catch (error) {
    console.error(`完整性检查未执行：${error.message}`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2))
}
