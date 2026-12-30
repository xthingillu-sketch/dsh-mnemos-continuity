/**
 * 派工单台账（mnemos_agent 的幂等与「先绑定再放行」依据）。
 *
 * 为什么单独成文件而不是塞进 memory.json：
 * - memory.json 是全量重写 + 三方合并且是用户记忆；派工单是控制面临时状态，
 *   放在同目录侧车（<store.dataFile>.agents.json）里，复用 store-lock 的跨进程锁与原子替换写。
 * - 按父会话 + 单号（orderId）去重：同一单因超时/中断重试时拿到同一条记录，
 *   不会拿同一 childId 之外的新身份再派一次。
 * - 只存 id、状态、绑定与提示词摘要，绝不存提示词正文或凭据。
 *
 * 这里只负责持久化原语（reserve/get/patch/list）；先绑定再 start 的时序在 work-agent.js。
 */
import { promises as fs } from 'node:fs'
import { assertLockHeld, acquireLock, releaseLock, atomicWriteFile } from './store-lock.js'
import { redactSecrets } from './secret-patterns.js'

export const AGENT_LEDGER_VERSION = 1

/** 派工台账路径：store.dataFile + '.agents.json'。 */
export function agentLedgerFile(dataFile) {
  if (typeof dataFile !== 'string' || !dataFile) throw new AgentLedgerError('LEDGER_PATH_UNAVAILABLE', '缺少记忆库路径，无法建立派工台账')
  return dataFile + '.agents.json'
}

export class AgentLedgerError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'AgentLedgerError'
    this.code = code
  }
}

// These keys are opaque IDs, not properties on Object.prototype. Restore null
// prototypes after JSON parsing as well as on the first reservation.
const dictionary = (data) => Object.assign(Object.create(null), data)
const emptyState = () => ({ version: AGENT_LEDGER_VERSION, sessions: dictionary() })
const clone = (value) => structuredClone(value)

function validState(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && value.version === AGENT_LEDGER_VERSION
    && value.sessions !== null && typeof value.sessions === 'object' && !Array.isArray(value.sessions)
}

/**
 * @param {{dataFile: string, now?: () => number, onWarn?: (msg: string) => void, lockOptions?: object}} options
 */
export function createAgentLedger({ dataFile, now = Date.now, onWarn = () => {}, lockOptions = {} } = {}) {
  const file = agentLedgerFile(dataFile)
  /** 同进程内按「父会话\0单号」串行化整段派工流程；跨进程的短暂读改写由文件锁保护。 */
  const tails = new Map()
  /** 同进程内所有台账读改写也排队：否则 N 个不同单号会各自抢同一把文件锁，默认 5 次退避很快耗尽。 */
  let fileTail = Promise.resolve()

  const readState = async () => {
    let text
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState()
      throw new AgentLedgerError('LEDGER_READ_FAILED', `派工台账读取失败：${error?.code || 'UNKNOWN'}`)
    }
    let parsed
    try { parsed = JSON.parse(text) } catch { throw new AgentLedgerError('LEDGER_CORRUPT', '派工台账已损坏，拒绝在未知状态上继续派工') }
    if (!validState(parsed)) throw new AgentLedgerError('LEDGER_CORRUPT', '派工台账版本或结构不符，拒绝在未知状态上继续派工')
    parsed.sessions = dictionary(parsed.sessions)
    for (const [sid, orders] of Object.entries(parsed.sessions)) {
      if (!orders || typeof orders !== 'object' || Array.isArray(orders)) throw new AgentLedgerError('LEDGER_CORRUPT', '派工会话记录损坏')
      parsed.sessions[sid] = dictionary(orders)
    }
    return parsed
  }

  const writeState = async (state, lock) => {
    await atomicWriteFile(file, JSON.stringify(state, null, 2), () => assertLockHeld(lock))
  }

  const withFileLock = async (fn) => {
    const previous = fileTail
    let release
    const gate = new Promise(resolve => { release = resolve })
    fileTail = previous.catch(() => {}).then(() => gate)
    await previous.catch(() => {})
    try {
      const lock = await acquireLock(file, {
        retries: 20,
        backoffMs: [10, 20, 40, 80, 120, 200, 300, 500],
        ...lockOptions,
        onWarn,
      })
      if (!lock.ok) throw new AgentLedgerError('LEDGER_LOCK_FAILED', `派工台账被占用或锁不可用（${lock.reason || 'LOCK'}）`)
      try { return await fn(lock) } finally { await releaseLock(file, lock) }
    } finally {
      release()
    }
  }

  /** 读（不加锁：写方用原子替换，读到的总是完整旧版或新版）。 */
  async function getOrder(parentSessionId, orderId) {
    const state = await readState()
    const order = state.sessions[parentSessionId]?.[orderId]
    return order ? clone(order) : undefined
  }

  /** 列出某父会话的全部派工单（按 createdAt 升序）。 */
  async function listOrders(parentSessionId) {
    const state = await readState()
    const session = state.sessions[parentSessionId]
    if (!session) return []
    return Object.values(session).map(clone).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.orderId).localeCompare(String(b.orderId)))
  }

  /** 原子占位：不存在则写入并返回 created:true；已存在则原样返回旧记录（不覆盖）。 */
  async function reserveOrder(parentSessionId, orderId, record) {
    return withFileLock(async (lock) => {
      const state = await readState()
      const session = state.sessions[parentSessionId] ?? (state.sessions[parentSessionId] = dictionary())
      if (session[orderId]) return { created: false, order: clone(session[orderId]) }
      const stored = clone({ ...record, orderId, parentSessionId, updatedAt: now() })
      session[orderId] = stored
      await writeState(state, lock)
      return { created: true, order: clone(stored) }
    })
  }

  /** 只更新已存在记录；patch 可为对象或 (旧记录)=>对象。 */
  async function patchOrder(parentSessionId, orderId, patch) {
    return withFileLock(async (lock) => {
      const state = await readState()
      const session = state.sessions[parentSessionId]
      const current = session?.[orderId]
      if (!current) throw new AgentLedgerError('ORDER_NOT_FOUND', `找不到派工单 ${orderId}`)
      const before = clone(current)
      const next = typeof patch === 'function' ? patch(before) : patch
      Object.assign(current, next, { orderId, parentSessionId, updatedAt: now() })
      if (typeof current.lastError === 'string') current.lastError = redactSecrets(current.lastError).slice(0, 256)
      await writeState(state, lock)
      return clone(current)
    })
  }

  /** 同进程内同一「父会话 + 单号」串行执行 fn；不同单号互不阻塞。 */
  async function withOrderLock(parentSessionId, orderId, fn) {
    const key = parentSessionId + '\u0000' + orderId
    const previous = tails.get(key) ?? Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const tail = previous.then(() => gate)
    tails.set(key, tail)
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (tails.get(key) === tail) tails.delete(key)
    }
  }

  return { file, getOrder, listOrders, reserveOrder, patchOrder, withOrderLock, readState }
}
