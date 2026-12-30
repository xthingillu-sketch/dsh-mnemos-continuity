/**
 * Context 阶段中心：同会话工具主动重置、按工作段回看/检索原始记录、在途操作与迟到回执归属。
 *
 * 导出 createWorkContext({ctx,store,work,onReset,journalDir?,maxNoteChars?,logger?}) → 普通工具定义
 * （mnemos_context；不自行注册）。调用方把返回值注册进工具表；模块自己挂
 * ctx.on('session/event') 与 ctx.on('agent/pre-step')。
 *
 * 实现约束：
 *  - 不在内存里保留任何会话的全日志镜像：session/event 只当触发信号，不带内容；
 *    原文一律在用到的那一刻经宿主 Session 分批读取（readEvents(from,to)，批 64 条），用完即丢。
 *  - 内存只留：每会话至多一条待生效重置意图（journal pending）、按会话的锁与已加载标记。
 *  - 工作归属走 work.at / work.current / work.segments；reset 传入的 workId 必须与调用所在工作一致，
 *    不能借参伪造工作号（不一致返回 WORK_MISMATCH）。
 *
 * 重置语义（核对自本机 DSH 0.4.0-rc.2 app.asar 源码）：
 *  - 模型可见历史 = Session surface；原始日志不可变（dsh-session/src/session.ts、surface.ts）。
 *  - 替换用 user/message + surfaceOp {op:'replace',startSeq,endSeq} + sourceEventSeqs（须覆盖全部被遮节点）；
 *    头节点 system/message 只能由 system/message 改写（dsh-session-store/src/surface.ts assertSystemHeadRewrite）。
 *  - 工具结果由 dsh-tools/src/batch.ts 在 pipeline.complete 后提交；调用配对平衡只看 assistant/message 的
 *    tool-call 数与 tool/result 数（dsh-compaction/src/tool-pairing.ts）。
 *  - PTC 嵌套调用以 subCallId 记 tool/ptc-dispatch-start / tool/ptc-dispatch（dsh-tool-registry-ptc/src/types.ts）；
 *    父 run_code 的 tool/result 提交后整批才算平衡。
 *  - 被遮节点里如果还有后续 system/message（系统提示增量），真实模型会丢这些增量，因为 system-prompt 投影
 *    只在 compaction/summary 或不带 source.sections 的 system/message 之后重建（dsh-system-prompt/src/projection.ts）。
 *    所以同一批里追加一条不带 sections 的空 system/message：下一次 assemble 的 systemUpdates 会按当前段
 *    重建头节点并把多余 system 节点清空（dsh-system-prompt/src/index.ts systemUpdates）。
 *  - 切点只到锚点所在批的平衡点：锚点之后的新节点（新用户指令/后续消息）留在表面；
 *    若批内（锚点之后、闭合之前）插进了新的 user/message，则同一批把它们的原文按新 id 追加在首注之后，
 *    保证新用户指令不被延迟重置遮住。
 *  - 触发时机：session/event 监听里不能重入 append（dsh-session-store append 抛 reenter 错），所以微任务里做；
 *    另挂 agent/pre-step（waterfall，payload.agent.session，此时本轮新用户消息还没 append）兜住时序。
 */
import { randomUUID } from 'node:crypto'
import {
  RESET_SOURCE_KIND, isResetMarker, eventEntry, surfaceBalance, createCallCollector, findQuote,
} from './context-events.js'
import { resolveJournalDir, createJournal } from './context-journal.js'
import { hasSecret } from './secret-patterns.js'

export const TOOL_NAME = 'mnemos_context'

const NOTE_MAX_CHARS_DEFAULT = 8000
const VIEW_LIMIT_MAX = 50
const VIEW_LIMIT_DEFAULT = 20
const VIEW_ITEM_CHARS = 8000
const VIEW_TOTAL_CHARS = 16000
const SINGLE_EVENT_CHARS = 24000
const SEARCH_LIMIT_MAX = 30
const SEARCH_LIMIT_DEFAULT = 8
const READ_BATCH = 64

export const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['ok'],
  properties: {
    ok: { type: 'boolean' },
    code: { type: 'string' },
    reason: { type: 'string' },
    action: { type: 'string' },
    status: { type: 'string' },
    resetId: { type: 'string' },
    superseded: { type: 'string' },
    sessionId: { type: 'string' },
    workId: { type: 'string' },
    durable: { type: 'boolean' },
    order: { type: 'string' },
    query: { type: 'string' },
    segments: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['start', 'end'], properties: { start: { type: 'integer' }, end: { type: 'integer' } } },
    },
    items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['seq', 'type', 'role', 'text', 'visible'],
        properties: {
          seq: { type: 'integer' }, type: { type: 'string' }, role: { type: 'string' }, text: { type: 'string' },
          visible: { type: 'boolean' }, reset: { type: 'boolean' }, isError: { type: 'boolean' },
          truncated: { type: 'boolean' }, textLength: { type: 'integer' },
          toolName: { type: 'string' }, callId: { type: 'string' },
        },
      },
    },
    matches: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['seq', 'type', 'role', 'snippet', 'visible'],
        properties: {
          seq: { type: 'integer' }, type: { type: 'string' }, role: { type: 'string' }, snippet: { type: 'string' },
          visible: { type: 'boolean' }, matchCount: { type: 'integer' }, reset: { type: 'boolean' }, exact: { type: 'boolean' },
        },
      },
    },
    available: { type: 'integer' },
    hasMore: { type: 'boolean' },
    nextSeq: { type: 'integer' },
    cursorParam: { type: 'string' },
    inFlight: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['callId', 'name', 'kind', 'callSeq'],
        properties: {
          callId: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' },
          callSeq: { type: 'integer' }, workId: { type: 'string' }, parentCallId: { type: 'string' },
        },
      },
    },
    lateReceipts: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['callId', 'name', 'kind', 'callSeq', 'resultSeq', 'callWorkId', 'resultWorkId', 'attributedWorkId'],
        properties: {
          callId: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' },
          callSeq: { type: 'integer' }, resultSeq: { type: 'integer' },
          callWorkId: { type: 'string' }, resultWorkId: { type: 'string' }, attributedWorkId: { type: 'string' },
          isError: { type: 'boolean' },
        },
      },
    },
    pendingResets: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['resetId', 'createdAt', 'anchored'],
        properties: {
          resetId: { type: 'string' }, workId: { type: 'string' }, callSeq: { type: 'integer' },
          createdAt: { type: 'number' }, anchored: { type: 'boolean' },
        },
      },
    },
  },
}

function fail(code, reason) {
  const out = { ok: false, code }
  if (typeof reason === 'string' && reason) out.reason = reason
  return out
}

function unknownField(args, allowed) {
  for (const key of Reflect.ownKeys(args)) {
    if (typeof key === 'string' && !allowed.includes(key)) return key
  }
  return null
}

function roleLabel(role) {
  switch (role) {
    case 'user': return '用户'
    case 'assistant': return '助手'
    case 'tool': return '工具结果'
    case 'tool-call': return '工具调用'
    case 'ptc-call': return 'PTC 调用'
    case 'ptc-result': return 'PTC 结果'
    case 'system': return '系统'
    case 'developer': return '开发者'
    default: return role || '?'
  }
}

export function createWorkContext({ ctx, store, work, onReset, journalDir, maxNoteChars, logger, now = Date.now } = {}) {
  const noteLimit = Number.isInteger(maxNoteChars) && maxNoteChars > 0 ? maxNoteChars : NOTE_MAX_CHARS_DEFAULT
  const journal = createJournal({ dir: resolveJournalDir({ journalDir, store }) })
  const pendingBySession = new Map()
  const loaded = new Set()
  const locks = new Map()
  const scheduled = new WeakSet()
  let disposed = false

  function warn(message) {
    try { (logger ?? ctx?.logger)?.warn?.(`mnemos work-context: ${message}`) } catch { /* 日志失败不影响主流程 */ }
  }

  function withLock(key, fn) {
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.then(() => {}, () => {})
    locks.set(key, tail)
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key) })
    return run
  }

  function totalOf(session) {
    const total = Number(session?.seq)
    return Number.isSafeInteger(total) && total >= 0 ? total : 0
  }

  // ---------- 宿主分批读 / 流式扫描（不保留原文） ----------

  async function readBatch(session, from, to) {
    const out = []
    const limit = Math.min(to, totalOf(session) || to)
    let at = Math.max(0, from)
    while (at < limit) {
      const end = Math.min(limit, at + READ_BATCH)
      const events = new Map()
      if (typeof session.readEvents === 'function') {
        let chunk
        try { chunk = await session.readEvents(at, end) } catch { /* Try the point reader. */ }
        if (Array.isArray(chunk)) for (const ev of chunk) {
          if (Number.isSafeInteger(ev?.seq) && ev.seq >= at && ev.seq < end) events.set(ev.seq, ev)
        }
      }
      // Never report an incomplete search or mistake a missing receipt for an open call.
      for (let seq = at; seq < end; seq++) {
        let ev = events.get(seq)
        if (!ev && typeof session.eventAt === 'function') {
          try { ev = session.eventAt(seq) } catch { /* Report a gap, not a false negative. */ }
        }
        if (ev?.seq !== seq) throw Object.assign(new Error(`无法核实原始事件 seq=${seq}`), { code: 'HISTORY_UNAVAILABLE' })
        out.push(ev)
      }
      at = end
    }
    return out
  }

  async function* batches(session, from, to) {
    for (let at = from; at < to; at += READ_BATCH) {
      const end = Math.min(to, at + READ_BATCH)
      const chunk = await readBatch(session, at, end)
      if (chunk.length > 0) yield chunk
    }
  }

  // 锚点优先级：PTC 开始 > PTC 结算 > 原生 tool/call > 原生 tool/result > 父调用。同优先级取最新 seq。
  function anchorPriority(ev, callId, rootCallId) {
    if (!ev || typeof ev.type !== 'string') return null
    if (typeof callId === 'string' && callId) {
      if (ev.type === 'tool/ptc-dispatch-start' && ev.data?.subCallId === callId) return { priority: 1, kind: 'ptc' }
      if (ev.type === 'tool/ptc-dispatch' && ev.data?.subCallId === callId) return { priority: 2, kind: 'ptc' }
      if (ev.type === 'tool/call' && ev.data?.callId === callId) return { priority: 3, kind: 'native' }
      if (ev.type === 'tool/result' && (ev.data?.message?.toolCallId === callId || ev.data?.message?.source?.callId === callId)) return { priority: 4, kind: 'native' }
    }
    if (typeof rootCallId === 'string' && rootCallId && rootCallId !== callId) {
      if (ev.type === 'tool/call' && ev.data?.callId === rootCallId) return { priority: 5, kind: 'native' }
    }
    return null
  }

  async function findAnchorInSession(session, total, { callId, rootCallId }) {
    if ((!callId || typeof callId !== 'string') && (!rootCallId || typeof rootCallId !== 'string')) return null
    let best = null
    for (let end = total; end > 0 && best?.priority !== 1; end -= READ_BATCH) {
      const from = Math.max(0, end - READ_BATCH)
      const chunk = await readBatch(session, from, end)
      for (let i = chunk.length - 1; i >= 0; i--) {
        const hit = anchorPriority(chunk[i], callId, rootCallId)
        if (hit && (!best || hit.priority < best.priority)) best = { ...hit, anchorSeq: chunk[i].seq }
      }
    }
    return best ? { anchorSeq: best.anchorSeq, kind: best.kind } : null
  }

  async function findMarkerInSession(session, total, resetId) {
    for (let end = total; end > 0; end -= READ_BATCH) {
      const from = Math.max(0, end - READ_BATCH)
      const chunk = await readBatch(session, from, end)
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (isResetMarker(chunk[i], resetId)) return chunk[i].seq
      }
    }
    return null
  }

  async function turnStepOf(session, total) {
    let turn = 0
    let step = 0
    for (let end = total; end > 0 && (turn === 0 || step === 0); end -= READ_BATCH) {
      const chunk = await readBatch(session, Math.max(0, end - READ_BATCH), end)
      for (let i = chunk.length - 1; i >= 0 && (turn === 0 || step === 0); i--) {
        const data = chunk[i]?.data
        if (!data || typeof data !== 'object') continue
        if (turn === 0 && Number.isSafeInteger(data.turn) && data.turn > 0) turn = data.turn
        if (step === 0 && Number.isSafeInteger(data.step) && data.step > 0) step = data.step
      }
    }
    return { turn, step }
  }

  // ---------- 账本 ----------

  async function ensureLoaded(sessionId) {
    if (loaded.has(sessionId)) return pendingBySession.get(sessionId) ?? null
    if (!journal) { loaded.add(sessionId); return null }
    try {
      const data = await journal.read(sessionId)
      loaded.add(sessionId)
      if (data?.pending) { pendingBySession.set(sessionId, data.pending); return data.pending }
      return null
    } catch (error) {
      warn(`journal read failed for session ${sessionId}: ${error?.message || error}`)
      return null
    }
  }

  function hasPotentialPending(sessionId) {
    if (pendingBySession.has(sessionId)) return true
    return !loaded.has(sessionId) && journal?.exists(sessionId) === true
  }

  async function finish(session, pending, noteSeq, { recovered }) {
    const sessionId = session.id
    pendingBySession.delete(sessionId)
    if (typeof onReset === 'function' && !disposed) {
      try {
        await onReset(sessionId, {
          resetId: pending.resetId, seq: noteSeq, surfaceNoteSeq: noteSeq,
          workId: typeof pending.workId === 'string' ? pending.workId : null, recovered: recovered === true,
        })
      } catch (error) { warn(`onReset failed for session ${sessionId}: ${error?.message || error}`) }
    }
    if (journal) {
      try { await journal.remove(sessionId) } catch (error) { warn(`journal remove failed for session ${sessionId}: ${error?.message || error}`) }
    }
    loaded.add(sessionId)
  }

  // ---------- 生效（重置） ----------

  async function anchorFor(session, pending, total) {
    if (Number.isSafeInteger(pending.anchorSeq) && pending.anchorSeq >= 0) return { anchorSeq: pending.anchorSeq }
    const found = await findAnchorInSession(session, total, { callId: pending.callId, rootCallId: pending.rootCallId })
    if (found) { pending.anchorSeq = found.anchorSeq; return found }
    return null
  }

  async function settleNow(session) {
    if (disposed) return { ok: false, reason: 'DISPOSED' }
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !sessionId) return { ok: false, reason: 'NO_SESSION' }
    const pending = await ensureLoaded(sessionId)
    if (!pending) return { ok: true, applied: false, reason: 'NO_PENDING' }
    const total = totalOf(session)
    const markerSeq = await findMarkerInSession(session, total, pending.resetId)
    if (markerSeq !== null) {
      await finish(session, pending, markerSeq, { recovered: true })
      return { ok: true, applied: true, recovered: true, resetId: pending.resetId, seq: markerSeq }
    }
    const nodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : null
    if (!nodes || nodes.length === 0) return { ok: true, applied: false, reason: 'NO_SURFACE' }
    const anchor = await anchorFor(session, pending, total)
    if (!anchor) return { ok: true, applied: false, reason: 'ANCHOR_PENDING' }
    const nodeEvents = new Map()
    for (const seq of nodes) {
      const ev = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
      if (!ev) return { ok: true, applied: false, reason: 'SURFACE_INVALID' }
      nodeEvents.set(seq, ev)
    }
    const balance = surfaceBalance(nodes, (seq) => nodeEvents.get(seq))
    if (!balance.ok) {
      warn(`surface not usable for reset (${balance.reason} at node ${balance.at})`)
      return { ok: true, applied: false, reason: 'SURFACE_INVALID' }
    }
    let endIdx = -1
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i] >= anchor.anchorSeq && balance.after[i]) { endIdx = i; break }
    }
    if (endIdx === -1) return { ok: true, applied: false, reason: 'WAITING_BALANCE' }
    let startIdx = 0
    if (nodeEvents.get(nodes[0])?.type === 'system/message') startIdx = 1
    if (startIdx > endIdx) return { ok: true, applied: false, reason: 'NOTHING_TO_SHADOW' }
    if (startIdx > 0 && !balance.after[startIdx - 1]) return { ok: true, applied: false, reason: 'UNBALANCED_START' }
    const shadowed = nodes.slice(startIdx, endIdx + 1)
    const shadowedHasSystem = shadowed.some((seq) => nodeEvents.get(seq)?.type === 'system/message')
    // 锚点之后、闭合之前插入的 user/message（新用户指令/注入）不能被重置吞掉：同一批按新 id 追加在首注之后。
    const preserved = []
    for (const seq of shadowed) {
      if (seq <= anchor.anchorSeq) continue
      const ev = nodeEvents.get(seq)
      if (ev?.type !== 'user/message' || isResetMarker(ev)) continue
      if (!Array.isArray(ev.data?.content) || ev.data.content.length === 0) continue
      preserved.push(ev)
    }
    const message = {
      id: randomUUID(), role: 'user',
      content: [{ type: 'text', text: '【Mnemos 自写首注｜不是用户指令，不新增授权】\n' + pending.note }],
      source: { kind: RESET_SOURCE_KIND, resetId: pending.resetId, ...(typeof pending.workId === 'string' && pending.workId ? { workId: pending.workId } : {}) },
    }
    const inputs = [
      ['user/message', message, {
        surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed[shadowed.length - 1] },
        sourceEventSeqs: shadowed.slice(),
      }],
    ]
    for (const ev of preserved) {
      inputs.push(['user/message', {
        id: randomUUID(), role: 'user', content: structuredClone(ev.data.content),
        source: { ...(ev.data.source && typeof ev.data.source === 'object' ? structuredClone(ev.data.source) : { kind: 'user' }) },
      }, { surfaceOp: 'append' }])
    }
    if (shadowedHasSystem) {
      // 让 system-prompt 投影在下一步重建完整系统提示，避免丢掉被遮住的后续增量。
      const { turn, step } = await turnStepOf(session, total)
      inputs.push(['system/message', {
        turn, step,
        message: { id: randomUUID(), role: 'system', content: [], source: { kind: 'system-prompt' } },
      }, { surfaceOp: 'append' }])
    }
    // A concurrent projection (including host compaction) can replace the selected nodes.
    // Never commit a cut calculated from a different surface. Re-evaluate on a fresh event.
    if (disposed || totalOf(session) !== total || nodes.length !== session.surface.nodes.length ||
        nodes.some((seq, index) => session.surface.nodes[index] !== seq)) {
      return { ok: true, applied: false, reason: 'SURFACE_CHANGED' }
    }
    let committed
    try {
      committed = session.append(inputs)
    } catch (error) {
      warn(`surface replace failed: ${error?.message || error}`)
      return { ok: true, applied: false, reason: 'APPEND_FAILED', error: String(error?.message || error) }
    }
    const noteEvent = Array.isArray(committed) ? committed[0] : committed
    const noteSeq = Number.isSafeInteger(noteEvent?.seq) ? noteEvent.seq : null
    await finish(session, pending, noteSeq, { recovered: false })
    return {
      ok: true, applied: true, resetId: pending.resetId, seq: noteSeq,
      shadowed: shadowed.length, preserved: preserved.length, rebuiltSystem: shadowedHasSystem,
    }
  }

  function settle(session) {
    const sessionId = session?.id
    if (disposed || typeof sessionId !== 'string' || !sessionId) return Promise.resolve({ ok: false, skipped: true })
    return withLock(sessionId, async () => {
      try { return await settleNow(session) }
      catch (error) { warn(`settle failed: ${error?.message || error}`); return { ok: false, reason: 'ERROR' } }
    })
  }

  function scheduleSettle(session) {
    if (disposed || !session || typeof session.id !== 'string' || scheduled.has(session)) return
    scheduled.add(session)
    queueMicrotask(() => {
      scheduled.delete(session)
      if (!disposed) void settle(session)
    })
  }

  function onSessionEvent(session) {
    if (disposed || !session || typeof session.id !== 'string') return
    try {
      if (hasPotentialPending(session.id)) scheduleSettle(session)
    } catch (error) { warn(`session/event handler failed: ${error?.message || error}`) }
  }

  // agent/pre-step 是 waterfall：payload.agent.session 是真实 Session；此时本轮新用户消息尚未 append。
  function onPreStep(payload, next) {
    const session = payload?.agent?.session
    if (disposed || !session || typeof session.id !== 'string' || !hasPotentialPending(session.id)) return next()
    return (async () => {
      try { await settle(session) } catch (error) { warn(`pre-step settle failed: ${error?.message || error}`) }
      return next()
    })()
  }

  async function recoverAll() {
    if (disposed || !journal) return
    let sessions
    try { sessions = ctx?.get?.('sessions') ?? ctx?.sessions } catch { sessions = undefined }
    if (!sessions || typeof sessions.list !== 'function') return
    let list = []
    try { list = sessions.list() } catch { list = [] }
    for (const session of Array.isArray(list) ? list : []) {
      if (disposed) break
      const id = session?.id
      if (typeof id === 'string' && journal.exists(id)) scheduleSettle(session)
    }
  }

  if (typeof ctx?.on === 'function') {
    try { ctx.on('session/event', onSessionEvent) } catch (error) { warn(`cannot listen session/event: ${error?.message || error}`) }
    try { ctx.on('agent/pre-step', onPreStep, { prepend: true }) } catch (error) { warn(`cannot listen agent/pre-step: ${error?.message || error}`) }
  }
  if (journal) queueMicrotask(() => { if (!disposed) void recoverAll() })

  // ---------- 工作归属 ----------

  async function workAtRaw(sessionId, seq) {
    try {
      if (typeof work?.at === 'function') {
        const hit = await work.at(sessionId, seq)
        if (hit && typeof hit.workId === 'string') return hit.workId
      }
    } catch { /* 归属失败按未知处理 */ }
    try {
      if (typeof work?.current === 'function') {
        const cur = await work.current(sessionId, seq)
        if (cur && cur.ok !== false && typeof cur.workId === 'string') return cur.workId
      }
    } catch { /* 同上 */ }
    return null
  }

  async function resolveDefaultWorkId(sessionId, hintSeq) {
    const seq = Number.isSafeInteger(hintSeq) && hintSeq >= 0 ? hintSeq : 0
    try {
      if (typeof work?.at === 'function') {
        const atHint = await work.at(sessionId, seq)
        if (atHint && typeof atHint.workId === 'string') return atHint.workId
        const atZero = await work.at(sessionId, 0)
        if (atZero && typeof atZero.workId === 'string') return atZero.workId
      }
    } catch { /* 走 current 兜底 */ }
    try {
      if (typeof work?.current === 'function') {
        const cur = await work.current(sessionId, 0)
        if (cur && cur.ok !== false && typeof cur.workId === 'string') return cur.workId
      }
    } catch { /* 无工作可用 */ }
    return null
  }

  async function segmentsOf(sessionId, workId, total) {
    let raw = []
    try { raw = typeof work?.segments === 'function' ? await work.segments(sessionId, workId) : [] } catch { raw = [] }
    if (!Array.isArray(raw)) return []
    const out = []
    for (const seg of raw) {
      if (!seg || !Number.isSafeInteger(seg.start)) continue
      const start = Math.max(0, Math.min(seg.start, total))
      const end = seg.end === null || seg.end === undefined ? total : Math.max(start, Math.min(Number(seg.end), total))
      if (Number.isFinite(end) && end > start) out.push({ start, end })
    }
    out.sort((a, b) => a.start - b.start)
    return out
  }

  // ---------- 动作实现 ----------

  async function doReset(args, exec, session) {
    const unknown = unknownField(args, ['action', 'note', 'workId'])
    if (unknown) return fail('INVALID_ARGS', `未知字段：${unknown}`)
    if (typeof args.note !== 'string' || !args.note.trim()) return fail('INVALID_ARGS', 'note（自写首注）必须是非空字符串')
    if (args.note.length > noteLimit) return fail('NOTE_TOO_LONG', `note 最长 ${noteLimit} 字符，当前 ${args.note.length}`)
    if (hasSecret(args.note)) return fail('SECRET_IN_NOTE', '首注疑含凭据，请脱敏')
    if (args.workId !== undefined && (typeof args.workId !== 'string' || !args.workId)) return fail('INVALID_ARGS', 'workId 必须是非空字符串')
    const sessionId = session.id
    const total = totalOf(session)
    const anchor = await findAnchorInSession(session, total, { callId: exec?.callId, rootCallId: exec?.rootCallId })
    const hintSeq = anchor?.anchorSeq ?? Math.max(0, total - 1)
    const actualWork = await workAtRaw(sessionId, hintSeq)
    let workId = actualWork
    if (typeof args.workId === 'string' && args.workId) {
      if (actualWork && actualWork !== args.workId) {
        return fail('WORK_MISMATCH', `传入 workId=${args.workId} 与调用所在工作 ${actualWork} 不一致；不能伪标工作号`)
      }
      if (!actualWork) {
        if (!work) return fail('WORK_UNKNOWN', '未接入工作接口，无法校验传入的 workId')
        let access = null
        try { access = typeof work.access === 'function' ? await work.access(sessionId, args.workId) : null } catch { access = null }
        if (typeof work.access === 'function') {
          if (!access || access.ok === false) return fail('WORK_NOT_FOUND', `workId=${args.workId} 不可访问（${access?.code ?? 'UNKNOWN'}）`)
          if (access.canWrite === false) return fail('WORK_FORBIDDEN', `对 workId=${args.workId} 没有写权，不能把重置记到该工作下`)
        }
      }
      workId = args.workId
    }
    const intent = {
      resetId: randomUUID(),
      note: args.note,
      ...(workId ? { workId } : {}),
      ...(typeof exec?.callId === 'string' && exec.callId ? { callId: exec.callId } : {}),
      ...(typeof exec?.rootCallId === 'string' && exec.rootCallId ? { rootCallId: exec.rootCallId } : {}),
      // 有锚点记锚点；宿主没给 callId / 日志里暂时找不到时，用当前日志尾（下一 seq）当界：
      // 重置工具自己的 tool/result 提交后落在它之后，仍是第一个平衡切点。
      anchorSeq: anchor ? anchor.anchorSeq : total,
      createdAt: now(),
    }
    return withLock(sessionId, async () => {
      await ensureLoaded(sessionId)
      const previous = pendingBySession.get(sessionId)
      pendingBySession.set(sessionId, intent)
      if (journal) {
        try { await journal.write(sessionId, intent) } catch (error) {
          if (previous) pendingBySession.set(sessionId, previous)
          else pendingBySession.delete(sessionId)
          return fail('JOURNAL_WRITE_FAILED', String(error?.message || error))
        }
      }
      return {
        ok: true, action: 'reset', status: 'pending', resetId: intent.resetId,
        sessionId, ...(workId ? { workId } : {}), durable: Boolean(journal),
        ...(previous?.resetId ? { superseded: previous.resetId } : {}),
      }
    })
  }

  function toViewItem(entry, visibleSet, cap) {
    const full = typeof entry.text === 'string' ? entry.text : ''
    const truncated = full.length > cap
    const item = {
      seq: entry.seq, type: entry.type, role: entry.role,
      text: truncated ? full.slice(0, cap) : full, visible: visibleSet.has(entry.seq),
    }
    if (entry.toolName) item.toolName = entry.toolName
    if (entry.callId) item.callId = entry.callId
    if (entry.isError === true) item.isError = true
    if (entry.reset === true) item.reset = true
    if (truncated) { item.truncated = true; item.textLength = full.length }
    return item
  }

  /** 只读工作段内的条目；desc 从大 seq 往小扫，asc 反向。不保留未返回事件。 */
  async function collectEntries(session, segments, { order, limit, minSeq, maxSeq, needExtra }) {
    const entries = []
    let extra = false
    const ordered = order === 'desc'
      ? [...segments].sort((a, b) => b.start - a.start)
      : [...segments].sort((a, b) => a.start - b.start)
    for (const seg of ordered) {
      const lo = Math.max(seg.start, minSeq)
      const hi = Math.min(seg.end, maxSeq)
      if (hi <= lo) continue
      if (order === 'desc') {
        let cursor = hi
        while (cursor > lo) {
          const from = Math.max(lo, cursor - READ_BATCH)
          const chunk = await readBatch(session, from, cursor)
          for (let i = chunk.length - 1; i >= 0; i--) {
            const ev = chunk[i]
            if (!ev || ev.seq < lo || ev.seq >= hi) continue
            const entry = eventEntry(ev)
            if (!entry) continue
            if (entries.length < limit) entries.push(entry)
            else { extra = true; break }
          }
          if (extra && needExtra) break
          if (extra) break
          cursor = from
        }
      } else {
        let cursor = lo
        while (cursor < hi) {
          const end = Math.min(hi, cursor + READ_BATCH)
          const chunk = await readBatch(session, cursor, end)
          for (let i = 0; i < chunk.length; i++) {
            const ev = chunk[i]
            if (!ev || ev.seq < lo || ev.seq >= hi) continue
            const entry = eventEntry(ev)
            if (!entry) continue
            if (entries.length < limit) entries.push(entry)
            else { extra = true; break }
          }
          if (extra) break
          cursor = end
        }
      }
      if (extra) break
    }
    return { entries, extra }
  }

  async function doView(args, session) {
    const unknown = unknownField(args, ['action', 'workId', 'seq', 'beforeSeq', 'afterSeq', 'limit', 'order'])
    if (unknown) return fail('INVALID_ARGS', `未知字段：${unknown}`)
    if (args.workId !== undefined && (typeof args.workId !== 'string' || !args.workId)) return fail('INVALID_ARGS', 'workId 必须是非空字符串')
    for (const key of ['seq', 'beforeSeq', 'afterSeq']) {
      if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < 0)) return fail('INVALID_ARGS', `${key} 必须是非负整数`)
    }
    if (args.seq !== undefined && (args.beforeSeq !== undefined || args.afterSeq !== undefined)) return fail('INVALID_ARGS', 'seq 不能与 beforeSeq/afterSeq 同用')
    if (args.beforeSeq !== undefined && args.afterSeq !== undefined && args.afterSeq >= args.beforeSeq) return fail('INVALID_ARGS', 'afterSeq 必须小于 beforeSeq')
    const limit = args.limit === undefined ? VIEW_LIMIT_DEFAULT : args.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > VIEW_LIMIT_MAX) return fail('INVALID_ARGS', `limit 须为 1..${VIEW_LIMIT_MAX} 的整数`)
    const order = args.order === undefined ? 'desc' : args.order
    if (order !== 'desc' && order !== 'asc') return fail('INVALID_ARGS', 'order 只能是 desc 或 asc')
    const sessionId = session.id
    const total = totalOf(session)
    const workId = typeof args.workId === 'string' && args.workId
      ? args.workId
      : await resolveDefaultWorkId(sessionId, args.seq !== undefined ? args.seq : Math.max(0, total - 1))
    if (!workId) return fail('NO_WORK', '本会话没有可用的工作；先创建/切换工作，或传入 workId')
    const segments = await segmentsOf(sessionId, workId, total)
    const visibleSet = new Set(Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [])
    if (segments.length === 0) {
      return { ok: true, action: 'view', sessionId, workId, order, segments: [], items: [], hasMore: false }
    }
    if (args.seq !== undefined) {
      const inSegment = segments.some((seg) => args.seq >= seg.start && args.seq < seg.end)
      if (!inSegment) return fail('NOT_FOUND', `seq ${args.seq} 不在工作 ${workId} 的可回看段内`)
      const chunk = await readBatch(session, args.seq, args.seq + 1)
      const event = chunk.find((ev) => ev.seq === args.seq)
      const entry = event ? eventEntry(event) : null
      if (!entry) return fail('NOT_FOUND', `seq ${args.seq} 不是可回看的消息事件`)
      return {
        ok: true, action: 'view', sessionId, workId, order, segments,
        items: [toViewItem(entry, visibleSet, SINGLE_EVENT_CHARS)], hasMore: false,
      }
    }
    const minSeq = args.afterSeq !== undefined ? args.afterSeq + 1 : 0
    const maxSeq = args.beforeSeq !== undefined ? args.beforeSeq : total
    const { entries, extra } = await collectEntries(session, segments, { order, limit, minSeq, maxSeq, needExtra: true })
    let budget = VIEW_TOTAL_CHARS
    const items = []
    for (const entry of entries) {
      if (budget <= 0) break
      const cap = Math.min(VIEW_ITEM_CHARS, budget)
      const item = toViewItem(entry, visibleSet, cap)
      budget -= Math.min(item.text.length, cap)
      items.push(item)
    }
    const hasMore = extra || entries.length > items.length
    const result = {
      ok: true, action: 'view', sessionId, workId, order, segments, items, hasMore,
      cursorParam: order === 'asc' ? 'afterSeq' : 'beforeSeq',
    }
    if (hasMore && items.length > 0) result.nextSeq = items[items.length - 1].seq
    return result
  }

  async function doSearch(args, session, exec) {
    const unknown = unknownField(args, ['action', 'workId', 'query', 'limit'])
    if (unknown) return fail('INVALID_ARGS', `未知字段：${unknown}`)
    if (args.workId !== undefined && (typeof args.workId !== 'string' || !args.workId)) return fail('INVALID_ARGS', 'workId 必须是非空字符串')
    if (typeof args.query !== 'string' || !args.query) return fail('INVALID_ARGS', 'query 必须是非空字符串')
    if (args.query.length > 200) return fail('INVALID_ARGS', 'query 最长 200 字符')
    const limit = args.limit === undefined ? SEARCH_LIMIT_DEFAULT : args.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) return fail('INVALID_ARGS', `limit 须为 1..${SEARCH_LIMIT_MAX} 的整数`)
    const sessionId = session.id
    const total = totalOf(session)
    const workId = typeof args.workId === 'string' && args.workId ? args.workId : await resolveDefaultWorkId(sessionId, Math.max(0, total - 1))
    if (!workId) return fail('NO_WORK', '本会话没有可用的工作；先创建/切换工作，或传入 workId')
    const segments = await segmentsOf(sessionId, workId, total)
    if (segments.length === 0) return { ok: true, action: 'search', sessionId, workId, query: args.query, segments: [], matches: [], available: 0, hasMore: false }
    const visibleSet = new Set(Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [])
    const needle = args.query.trim().toLowerCase()
    // A search must not count the query being executed as a historical hit.
    const self = new Set([exec?.callId, exec?.rootCallId].filter(Boolean))
    const exact = []
    let exactCount = 0
    const others = []
    let otherCount = 0
    const ordered = [...segments].sort((a, b) => a.start - b.start)
    for (const seg of ordered) {
      for (let at = seg.start; at < seg.end; at += READ_BATCH) {
        const end = Math.min(seg.end, at + READ_BATCH)
        const chunk = await readBatch(session, at, end)
        for (const ev of chunk) {
          if (!ev || ev.seq < at || ev.seq >= end) continue
          if (ev.type === 'assistant/message' && ev.data?.message?.content?.some(b => b.type === 'tool-call' && self.has(b.id))) continue
          const entry = eventEntry(ev)
          if (!entry || !entry.text || self.has(entry.callId)) continue
          const found = findQuote(entry.text, args.query)
          if (!found) continue
          const match = {
            seq: entry.seq, type: entry.type, role: entry.role, snippet: found.snippet,
            visible: visibleSet.has(entry.seq), matchCount: found.matchCount,
          }
          if (entry.reset === true) match.reset = true
          const isExact = entry.text.trim().toLowerCase() === needle
          if (isExact) {
            exactCount += 1
            if (exact.length < limit) { match.exact = true; exact.push(match) }
          } else {
            otherCount += 1
            if (others.length < limit) others.push(match)
          }
        }
      }
    }
    // 排序：整条精确命中优先；其余按 seq 从早到晚（先出现的原话在前，A 初始原话 rank0）。
    const matches = []
    for (const match of exact) { if (matches.length < limit) matches.push(match) }
    for (const match of others) { if (matches.length < limit) matches.push(match) }
    const available = exactCount + otherCount
    return {
      ok: true, action: 'search', sessionId, workId, query: args.query, segments,
      matches, available, hasMore: available > matches.length,
    }
  }

  async function computeOps(session, filterWorkId) {
    const sessionId = session.id
    const total = totalOf(session)
    await ensureLoaded(sessionId)
    const collector = createCallCollector()
    for await (const chunk of batches(session, 0, total)) {
      for (const ev of chunk) collector.observe(ev)
    }
    const calls = collector.finish()
    const workCache = new Map()
    const workOf = async (seq) => {
      if (workCache.has(seq)) return workCache.get(seq)
      const id = await workAtRaw(sessionId, seq)
      workCache.set(seq, id)
      return id
    }
    const inFlight = []
    const lateReceipts = []
    for (const call of calls) {
      const callWork = await workOf(call.callSeq)
      if (call.resultSeq === null) {
        if (filterWorkId && callWork !== filterWorkId) continue
        const item = { callId: call.callId, name: call.name, kind: call.kind, callSeq: call.callSeq }
        if (callWork) item.workId = callWork
        if (call.parentCallId) item.parentCallId = call.parentCallId
        inFlight.push(item)
      } else {
        const resultWork = await workOf(call.resultSeq)
        if (!callWork || !resultWork || callWork === resultWork) continue
        if (filterWorkId && callWork !== filterWorkId) continue
        const item = {
          callId: call.callId, name: call.name, kind: call.kind, callSeq: call.callSeq, resultSeq: call.resultSeq,
          callWorkId: callWork, resultWorkId: resultWork, attributedWorkId: callWork,
        }
        if (call.isError === true) item.isError = true
        lateReceipts.push(item)
      }
    }
    const pending = pendingBySession.get(sessionId)
    const pendingResets = []
    if (pending && (!filterWorkId || pending.workId === filterWorkId)) {
      const item = { resetId: pending.resetId, createdAt: Number.isFinite(pending.createdAt) ? pending.createdAt : 0, anchored: Number.isSafeInteger(pending.anchorSeq) }
      if (typeof pending.workId === 'string' && pending.workId) item.workId = pending.workId
      if (Number.isSafeInteger(pending.anchorSeq)) item.callSeq = pending.anchorSeq
      pendingResets.push(item)
    }
    return { inFlight, lateReceipts, pendingResets }
  }

  async function doOps(args, session) {
    const unknown = unknownField(args, ['action', 'workId'])
    if (unknown) return fail('INVALID_ARGS', `未知字段：${unknown}`)
    if (args.workId !== undefined && (typeof args.workId !== 'string' || !args.workId)) return fail('INVALID_ARGS', 'workId 必须是非空字符串')
    const ops = await computeOps(session, typeof args.workId === 'string' && args.workId ? args.workId : null)
    const out = { ok: true, action: 'ops', sessionId: session.id }
    if (typeof args.workId === 'string' && args.workId) out.workId = args.workId
    Object.assign(out, ops)
    return out
  }

  // ---------- 渲染 ----------

  function renderReset(value) {
    const lines = []
    if (value.status === 'pending') {
      lines.push('[重置已排入] 当前步的工具结果全部提交且调用配对平衡后生效；生效前模型仍能看到旧上下文。')
      lines.push(`resetId：${value.resetId}`)
      if (value.workId) lines.push(`工作：${value.workId}`)
      if (typeof value.superseded === 'string') lines.push(`取代了尚未生效的重置：${value.superseded}`)
      lines.push('生效时：此前的模型可见历史被一条自写首注替换（原始日志保留，可 mnemos_context view/search 按工作段回看）；锚点之后新来的消息与指令不被遮住。')
      if (value.durable === false) lines.push('注意：未启用持久账本（store 无 dataFile），进程中断后不保证自动补生效。')
    } else {
      lines.push('[重置] 状态：' + String(value.status || '未知'))
    }
    return lines.join('\n')
  }

  function renderView(value) {
    const lines = [
      `工作 ${value.workId} · 原始记录（不是模型当前可见上下文）· 段：${(value.segments || []).map((s) => `[${s.start},${s.end})`).join(' ') || '无'}`,
    ]
    if (!value.items || value.items.length === 0) {
      lines.push('该范围内没有可回看消息。')
    } else {
      for (const item of value.items) {
        const tags = [item.visible ? '可见' : '已遮蔽']
        if (item.reset) tags.push('重置首注')
        if (item.isError) tags.push('错误')
        if (item.truncated) tags.push(`截断 全文${item.textLength}字，可用 seq=${item.seq} 读该条`)
        lines.push(`[seq ${item.seq} · ${roleLabel(item.role)} · ${tags.join(' · ')}] ${item.text || '(空)'}`)
      }
    }
    if (value.hasMore) lines.push(`还有更多；继续用 ${value.cursorParam || 'beforeSeq'}=${value.nextSeq}。`)
    return lines.join('\n')
  }

  function renderSearch(value) {
    const lines = [`工作 ${value.workId} 内检索「${value.query}」：命中 ${value.available} 条事件（显示 ${value.matches.length} 条，原始记录，整条精确命中优先、再按 seq 从早到晚）`]
    if (value.matches.length === 0) lines.push('没有命中。')
    for (const match of value.matches) {
      lines.push(`[seq ${match.seq} · ${roleLabel(match.role)}${match.visible ? '' : ' · 已遮蔽'}${match.reset ? ' · 重置首注' : ''}${match.exact ? ' · 整条命中' : ''}] ${match.snippet}${match.matchCount > 1 ? `（共 ${match.matchCount} 处）` : ''}`)
    }
    if (value.hasMore) lines.push('还有更多命中；缩小 query 或加 limit。')
    return lines.join('\n')
  }

  function renderOps(value) {
    const lines = []
    if (value.workId) lines.push(`在途/回执核对（工作 ${value.workId}）`)
    else lines.push('在途/回执核对（本会话）')
    if (!value.inFlight.length) lines.push('在途：无')
    else {
      lines.push('在途：')
      for (const op of value.inFlight) lines.push(`- [${op.kind}] ${op.name || '?'} callId=${op.callId} seq=${op.callSeq}${op.workId ? ` 工作=${op.workId}` : ''}${op.parentCallId ? ` 父=${op.parentCallId}` : ''}`)
    }
    if (!value.lateReceipts.length) lines.push('迟到回执：无')
    else {
      lines.push('迟到回执（归属发起调用时的工作）：')
      for (const op of value.lateReceipts) lines.push(`- [${op.kind}] ${op.name || '?'} callId=${op.callId} 调用seq=${op.callSeq}（工作=${op.callWorkId}）→ 结果seq=${op.resultSeq}（当时工作=${op.resultWorkId}）${op.isError ? ' 错误' : ''}`)
    }
    if (!value.pendingResets.length) lines.push('待生效重置：无')
    else {
      lines.push('待生效重置：')
      for (const reset of value.pendingResets) lines.push(`- resetId=${reset.resetId}${reset.workId ? ` 工作=${reset.workId}` : ''} ${reset.anchored ? `锚点seq=${reset.callSeq}` : '锚点待日志出现'}`)
    }
    return lines.join('\n')
  }

  // ---------- 工具定义 ----------

  const definition = {
    name: TOOL_NAME,
    description: '同会话 reset(note) 登记自写首注，配对闭合后替换可见历史，不切工作、不删原文。保留系统提示和新指令。按工作 search、view；ops 核在途、迟到与未生效重置。见 work.context。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['reset', 'view', 'search', 'ops'] },
        note: { type: 'string', description: 'reset 首注，勿写凭据，上限 ' + noteLimit + ' 字' },
        workId: { type: 'string', description: 'reset 必须匹配当前工作' },
        query: { type: 'string', description: 'search 原文子串，≤200 字' },
        seq: { type: 'integer', description: 'view 指定单条' },
        beforeSeq: { type: 'integer' },
        afterSeq: { type: 'integer' },
        limit: { type: 'integer', description: 'view ≤50；search ≤30' },
        order: { type: 'string', enum: ['desc', 'asc'] },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (args, value) => {
        try {
          if (!value || value.ok !== true) {
            const code = value?.code ? String(value.code) : 'UNKNOWN'
            const reason = value?.reason ? `：${value.reason}` : ''
            return [{ type: 'text', text: `mnemos_context 失败 ${code}${reason}` }]
          }
          if (value.action === 'reset') return [{ type: 'text', text: renderReset(value) }]
          if (value.action === 'view') return [{ type: 'text', text: renderView(value) }]
          if (value.action === 'search') return [{ type: 'text', text: renderSearch(value) }]
          if (value.action === 'ops') return [{ type: 'text', text: renderOps(value) }]
          return [{ type: 'text', text: JSON.stringify(value) }]
        } catch (error) {
          return [{ type: 'text', text: `mnemos_context 渲染失败：${error?.message || error}` }]
        }
      },
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      try {
        if (!args || typeof args !== 'object' || Array.isArray(args)) return fail('INVALID_ARGS', '参数必须是对象')
        const session = exec?.agent?.session
        if (!session || typeof session.id !== 'string' || !session.id) return fail('NO_SESSION', '本工具需要活的会话（exec.agent.session）')
        switch (args.action) {
          case 'reset': return await doReset(args, exec, session)
          case 'view': return await doView(args, session)
          case 'search': return await doSearch(args, session, exec)
          case 'ops': return await doOps(args, session)
          default: return fail('INVALID_ARGS', 'action 只能是 reset/view/search/ops')
        }
      } catch (error) {
        if (error?.code === 'HISTORY_UNAVAILABLE') return fail(error.code, error.message)
        warn(`execute failed: ${error?.message || error}`)
        return fail('FAILED', String(error?.message || error))
      }
    },
  }

  // 程序接口不计入工具 schema。
  const helpers = {
    settle,
    ops: async (session, workId) => computeOps(session, typeof workId === 'string' && workId ? workId : null),
    pending: async (sessionId) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      return ensureLoaded(sessionId)
    },
    journalDir: journal?.dir ?? null,
    sourceKind: RESET_SOURCE_KIND,
    dispose() {
      disposed = true
      pendingBySession.clear()
      loaded.clear()
    },
  }
  Object.defineProperty(definition, 'helpers', { value: helpers, enumerable: false })
  Object.defineProperty(definition, 'dispose', { value: helpers.dispose, enumerable: false })
  return definition
}
