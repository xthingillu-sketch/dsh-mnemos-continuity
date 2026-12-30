/**
 * Mnemos 按需呈现：把低频/旧名/部分宿主工具的完整声明从 PTC `tools:sdk` 常驻段移出，
 * 同时用 mnemos_service 的 discover/describe 返回当前作用域真实契约。
 *
 * 设计边界：
 * - 只改 system-prompt/assemble 瀑布后 sections 中 name==='tools:sdk' 的 text；
 *   不取消注册、不改 tools provider、不调用 tools.restrict、不代理执行。
 * - 作用域：契约一律按 exec 的 agent / toolStep.agent 实时调用
 *   ctx.tools.getRegistration(name, scope)；setTools 只提供索引候选与用途，绝不充当可见性或契约缓存。
 * - 识别失败原样：tools:sdk 结构认不出、名单为空或没命中，都返回原文本。
 * - native 根没有 tools:sdk（工具声明属于 provider），此钩子不压缩 native 声明。
 */
import { filterToolsSdk } from './presentation-sdk.js'
import {
  DEFAULT_HIDDEN_TOOLS,
  GATEWAY_INDEX_NOTE,
  HOST_REPLACED_TOOLS,
  STATIC_DISCOVERABLE_TOOLS,
  foldText,
  isHiddenFromDiscover,
  searchableEntry,
} from './presentation-catalog.js'

const MAX_QUERY = 128
const MAX_TOOL_NAME = 128
const DISCOVER_LIMIT = 20
const DISCOVER_BYTES = 12000
// describe(query) 会返回完整契约（含参数与输出 schema）：一次最多 3 个，避免把整组定时声明拉回上下文。
const DESCRIBE_LIMIT = 3
const DESCRIBE_BYTES = 24000
const DISCOVER_KEYS = ['action', 'query', 'offset']
const DESCRIBE_KEYS = ['action', 'tool', 'query', 'offset']
const GATEWAY_TOOL = 'mnemos_service'
// 旧别名各自依赖的合并入口：替代入口在当前作用域不可见时，旧声明必须留在 SDK 里，不能删成找不到。
const RECALL_ALIASES = Object.freeze(['mnemos_dormant', 'mnemos_delete'])
const TASK_ALIASES = Object.freeze(['mnemos_task_open', 'mnemos_task_update', 'mnemos_task_cite', 'mnemos_task_done', 'mnemos_task_close'])

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function validQuery(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_QUERY
}

function validToolName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TOOL_NAME && !/\s/.test(value)
}

function validOffset(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0)
}

function cloneJson(value) {
  return structuredClone(value)
}

function contractOf(definition) {
  const contract = {
    name: definition.name,
    description: typeof definition.description === 'string' ? definition.description : '',
    parameters: cloneJson(definition.parameters ?? { type: 'object', properties: {} }),
  }
  const output = definition.output?.schema
  if (output !== undefined) contract.output = cloneJson(output)
  return contract
}

function scoreEntry(entry, terms) {
  const name = foldText(entry.name)
  const purpose = foldText(entry.purpose)
  const aliases = entry.aliases.map(foldText)
  const description = foldText(entry.description)
  let score = 0
  for (const term of terms) {
    let hit = 0
    if (term === name) hit = 10
    else if (name.includes(term)) hit = 2
    if (aliases.includes(term) || aliases.some(alias => alias.includes(term))) hit = Math.max(hit, aliases.includes(term) ? 8 : 2)
    if (purpose.includes(term)) hit = Math.max(hit, 4)
    if (description.includes(term)) hit = Math.max(hit, 1)
    if (!hit) return 0
    score += hit
  }
  return score
}

function paginate(items, offset, limit, maxBytes) {
  const values = []
  let size = 0
  for (const item of items.slice(offset, offset + limit)) {
    const bytes = JSON.stringify(item).length
    if (values.length > 0 && size + bytes > maxBytes) break
    values.push(item)
    size += bytes
  }
  const next = offset + values.length
  return { ok: true, items: values, ...(next < items.length ? { nextOffset: next } : {}) }
}

function keysAllowed(args, allowed) {
  return Object.keys(args).every(key => args[key] === undefined || allowed.includes(key))
}

/**
 * @param {{ctx: any, config?: any, hiddenTools?: string[], setTools?: any[], tools?: any[]}} options
 * @returns {{description: string, lookup: (args: any, exec: any) => Promise<any>, setTools: (defs: any[]) => void, hiddenTools: string[]}}
 */
export function createToolPresentation({ ctx, config, hiddenTools, setTools: initialTools, tools: initialToolsAlias } = {}) {
  if (!ctx || typeof ctx.on !== 'function') throw new TypeError('createToolPresentation requires ctx with ctx.on()')
  const configured = Array.isArray(hiddenTools) ? hiddenTools : Array.isArray(config?.hiddenTools) ? config.hiddenTools : null
  const hidden = new Set((configured ?? DEFAULT_HIDDEN_TOOLS).filter(name => typeof name === 'string' && name.length > 0))
  const definitions = new Map()

  function setTools(defs) {
    if (!Array.isArray(defs)) throw new TypeError('setTools(defs) requires an array of tool definitions')
    definitions.clear()
    for (const definition of defs) {
      if (!definition || typeof definition.name !== 'string' || !definition.name) continue
      definitions.set(definition.name, { name: definition.name, description: typeof definition.description === 'string' ? definition.description : '' })
    }
  }
  if (Array.isArray(initialTools)) setTools(initialTools)
  else if (Array.isArray(initialToolsAlias)) setTools(initialToolsAlias)

  async function onAssemble(_assembly, context, next) {
    const presentation = await next()
    try {
      if (!presentation || !Array.isArray(presentation.sections)) return presentation
      // 不能确认当前作用域的网关/替代入口可见时，一律不裁剪：宁可不省，也不让工具变得不可找。
      const scope = context?.scope ?? context?.toolStep?.agent
      const effective = effectiveHidden(scope)
      if (!effective || effective.size === 0) return presentation
      let changed = false
      const sections = presentation.sections.map(section => {
        if (!section || section.name !== 'tools:sdk' || typeof section.text !== 'string') return section
        const text = filterToolsSdk(section.text, effective)
        if (text === section.text) return section
        changed = true
        return { ...section, text }
      })
      return changed ? { ...presentation, sections } : presentation
    } catch {
      return presentation
    }
  }
  ctx.on('system-prompt/assemble', onAssemble)

  const scopeOf = exec => exec?.agent ?? exec?.toolStep?.agent

  function registry() {
    return ctx.tools && typeof ctx.tools.getRegistration === 'function' ? ctx.tools : undefined
  }

  function visible(name, scope) {
    const tools = registry()
    if (!tools) return undefined
    try {
      return tools.getRegistration(name, scope)
    } catch {
      return undefined
    }
  }

  // 返回本次作用域真正可以删的名单；null 表示网关不可验证/不可见，整段不裁剪。
  function effectiveHidden(scope) {
    if (scope === undefined || scope === null || !registry()) return null
    if (!visible(GATEWAY_TOOL, scope)) return null
    const effective = new Set(hidden)
    effective.delete(GATEWAY_TOOL)
    if (!visible('mnemos_recall', scope)) for (const name of RECALL_ALIASES) effective.delete(name)
    if (!visible('mnemos_task', scope)) for (const name of TASK_ALIASES) effective.delete(name)
    if (!visible('mnemos_agent', scope)) for (const name of HOST_REPLACED_TOOLS) effective.delete(name)
    return effective
  }

  function candidateNames() {
    const names = new Set(STATIC_DISCOVERABLE_TOOLS)
    for (const name of definitions.keys()) {
      if (!isHiddenFromDiscover(name)) names.add(name)
    }
    return [...names]
  }

  function matches(query, scope) {
    const terms = [...new Set(foldText(query).split(/\s+/).filter(Boolean))]
    const rows = []
    for (const name of candidateNames()) {
      const definition = visible(name, scope)
      if (!definition) continue
      const entry = searchableEntry(name, definition.description)
      const score = scoreEntry(entry, terms)
      if (!score) continue
      rows.push({ name, definition, entry, score })
    }
    rows.sort((a, b) => b.score - a.score)
    return rows
  }

  async function discover(args, scope) {
    if (!validOffset(args.offset)) return { ok: false, code: 'INVALID_INPUT' }
    if (args.query !== undefined && !validQuery(args.query)) return { ok: false, code: 'INVALID_QUERY' }
    let rows
    if (args.query === undefined) {
      rows = []
      for (const name of candidateNames()) {
        const definition = visible(name, scope)
        if (!definition) continue
        rows.push({ entry: searchableEntry(name, definition.description) })
      }
    } else {
      rows = matches(args.query, scope)
    }
    const items = rows.map(row => ({ tool: row.entry.name, purpose: row.entry.purpose }))
    return paginate(items, args.offset ?? 0, DISCOVER_LIMIT, DISCOVER_BYTES)
  }

  async function describe(args, scope) {
    if (!validOffset(args.offset)) return { ok: false, code: 'INVALID_INPUT' }
    const hasTool = args.tool !== undefined
    const hasQuery = args.query !== undefined
    if (hasTool === hasQuery) return { ok: false, code: 'INVALID_INPUT' }
    if (hasTool) {
      if (args.offset !== undefined) return { ok: false, code: 'INVALID_INPUT' }
      if (!validToolName(args.tool)) return { ok: false, code: 'INVALID_INPUT' }
      const definition = visible(args.tool, scope)
      if (!definition) return { ok: false, code: 'UNKNOWN_TOOL' }
      try {
        return { ok: true, result: contractOf(definition) }
      } catch {
        return { ok: false, code: 'INVALID_CONTRACT', reason: '工具契约无法序列化' }
      }
    }
    if (!validQuery(args.query)) return { ok: false, code: 'INVALID_QUERY' }
    const contracts = []
    for (const row of matches(args.query, scope)) {
      try {
        contracts.push(contractOf(row.definition))
      } catch {
        continue
      }
    }
    return paginate(contracts, args.offset ?? 0, DESCRIBE_LIMIT, DESCRIBE_BYTES)
  }

  async function lookup(args, exec) {
    if (!isPlainObject(args) || typeof args.action !== 'string') return { ok: false, code: 'INVALID_INPUT' }
    if (args.action !== 'discover' && args.action !== 'describe') return { ok: false, code: 'INVALID_ACTION' }
    const allowed = args.action === 'discover' ? DISCOVER_KEYS : DESCRIBE_KEYS
    if (!keysAllowed(args, allowed)) return { ok: false, code: 'INVALID_INPUT' }
    const scope = scopeOf(exec)
    if (scope === undefined || scope === null) return { ok: false, code: 'NO_SCOPE', reason: '缺少当前作用域，拒绝读取全局工具视图' }
    if (!registry()) return { ok: false, code: 'TOOLS_UNAVAILABLE', reason: '当前作用域没有可用的工具注册表' }
    return args.action === 'discover' ? discover(args, scope) : describe(args, scope)
  }

  return { description: GATEWAY_INDEX_NOTE, lookup, setTools, hiddenTools: [...hidden] }
}

export { filterToolsSdk, parseToolsSdk } from './presentation-sdk.js'
export {
  DEFAULT_HIDDEN_TOOLS,
  GATEWAY_INDEX_NOTE,
  HOST_DEFERRED_TOOLS,
  HOST_REPLACED_TOOLS,
  LOW_FREQUENCY_TOOLS,
  OLD_NAME_ALIASES,
} from './presentation-catalog.js'
