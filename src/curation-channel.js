/**
 * 独立整理通道（Mnemos 1.9）
 *
 * 自动身份/经验整理不再把 mnemos_curate 任务投递给空闲会话：心跳到期后直接使用
 * 独立配置的 provider/model 做一次无工具模型调用（llm.stream 只发 messages，不传 tools），
 * 提案经校验后保存并尝试应用。保存、应用和冷却分开记账。
 *
 * 规则：
 * - 未同时配置 curationProvider 与 curationModel：自动整理不发、不占冷却、不回退到
 *   aux/review/validate/父会话路由（“未配不发、不默换”）。
 * - 手工 mnemos_curate 保持旧入口：同时配置了专用路由就用专用路由；两者都未配置时
 *   沿用调用会话的路由（兼容旧行为）；只配了其中之一则明确报路由不完整，不猜。
 * - 持久台账（<dataFile>.curation-channel.json）区分：
 *     attempt     最近一次尝试（running / saved / failed）
 *     application 提案保存后的应用结果（ok / code / revisionId）
 *     最近成功应用 lastApplied 与最近失败 lastFailure
 *   只有 attempt=saved 且 application.ok=true 视为“应用成功”，否则按失败冷却
 *   （默认 60 分钟，curationFailureCooldownMinutes 可调）。成功应用后由到期判据
 *   （revision 与周期）决定下一次，不靠本台账重复冷却。
 * - 失败冷却只记录在整理台账里，不影响手动整理，也不写入记忆库。
 */
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { acquireLock, assertLockHeld, releaseLock, atomicWriteFile } from './store-lock.js'
import { generateCurationProposal, curationFailureCode } from './curation-material.js'
import { curationResult } from './tool-results.js'

export const CURATION_ACTIONS = ['identity', 'experience']
export const DEFAULT_CURATION_FAILURE_COOLDOWN_MINUTES = 60
export const CURATION_DEADLINE_MS = 300000
// A live attempt can run at most CURATION_DEADLINE_MS. A 'running' marker older
// than this is from a crashed/aborted run and is treated as a failure.
export const CURATION_RUNNING_STALE_MS = 6 * 60 * 1000

const FAILURE_REASONS = {
  CANCELLED: '独立整理已取消',
  TIMEOUT: '独立整理已超时',
  LOAD_FAILED: '读取整理材料失败',
  CURATION_MATERIAL_TOO_LARGE: '整理材料超过 24000 字符，未调用模型',
  CURATION_MODEL_TRANSPORT: '模型通道不可用或调用未正常完成',
  CURATION_RESPONSE_TOO_LARGE: '模型回执过长',
  CURATION_JSON_INVALID: '回复不是单个完整 JSON 对象',
  CURATION_SHAPE_INVALID: '提案类目、操作字段或摘要格式无效',
  CURATION_TARGET_OVERLAP: '同一条目被重复处理或操作相互冲突',
  CURATION_CANDIDATE_TARGET: '身份候选只能作证据，不能作为变更目标',
  CURATION_EVIDENCE_INVALID: '证据编号不属于本次材料',
  CURATION_REFERENCES_INVALID: '目标编号不属于本次材料',
}

export function curationFailureReason(code) {
  return FAILURE_REASONS[code] || '未生成可用提案，按错误码查 identity.curate'
}

/** 专用整理路由；两个字段都非空才算配置完成。不读取任何其他路由。 */
export function resolveCurationRoute(config = {}) {
  const provider = typeof config?.curationProvider === 'string' ? config.curationProvider.trim() : ''
  const model = typeof config?.curationModel === 'string' ? config.curationModel.trim() : ''
  if (provider && model) return { ok: true, provider, model, source: 'dedicated' }
  return {
    ok: false,
    code: provider || model ? 'CURATION_ROUTE_INCOMPLETE' : 'CURATION_ROUTE_UNCONFIGURED',
    provider, model,
  }
}

/** 手工入口的路由：专用配置完整则优先；两者都空则沿用调用会话路由（旧行为）。 */
export function resolveManualCurationRoute(config = {}, parent = null) {
  const dedicated = resolveCurationRoute(config)
  if (dedicated.ok) return dedicated
  if (dedicated.provider || dedicated.model) return { ok: false, code: 'CURATION_ROUTE_INCOMPLETE' }
  let route = {}
  try {
    route = parent?.session?.requestHeader?.()?.config ?? parent?.options ?? {}
  } catch { route = {} }
  const provider = typeof route?.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route?.model === 'string' ? route.model.trim() : ''
  if (!provider || !model) return { ok: false, code: 'CURATION_ROUTE_UNAVAILABLE' }
  return { ok: true, provider, model, source: 'session' }
}

function normalizeFailureCooldown(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_CURATION_FAILURE_COOLDOWN_MINUTES
}

export function curationChannelFile(dataFile) {
  if (typeof dataFile !== 'string' || !dataFile) throw new Error('CURATION_STATE_UNAVAILABLE')
  return dataFile + '.curation-channel.json'
}

function emptyState() {
  return { version: 1, actions: {} }
}

function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('CURATION_STATE_INVALID')
  if (parsed.actions !== undefined && (!parsed.actions || typeof parsed.actions !== 'object' || Array.isArray(parsed.actions))) {
    throw new Error('CURATION_STATE_INVALID')
  }
  return { version: 1, actions: { ...(parsed.actions || {}) } }
}

export async function readCurationChannelState(dataFile) {
  const file = curationChannelFile(dataFile)
  let raw
  try { raw = await readFile(file, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return emptyState()
    throw error
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw new Error('CURATION_STATE_INVALID') }
  return normalizeState(parsed)
}

/**
 * 纯判读：最近一次尝试是否仍在占用或处于失败冷却。
 * 只有“最近一次保存的提案确实应用成功”才不算失败；attempt=saved 但 application
 * 未成功（应用被拒、取消、超时）同样进入失败冷却。
 */
export function inspectCurationCooldown(state, action, {
  now = Date.now(),
  failureCooldownMinutes = DEFAULT_CURATION_FAILURE_COOLDOWN_MINUTES,
  staleMs = CURATION_RUNNING_STALE_MS,
} = {}) {
  const record = state?.actions?.[action]
  const attempt = record?.attempt
  if (!attempt || !Number.isSafeInteger(attempt.at)) return { blocked: false }
  const cooldown = normalizeFailureCooldown(failureCooldownMinutes) * 60000
  if (attempt.outcome === 'running') {
    if (now - attempt.at < staleMs) {
      return { blocked: true, code: 'CURATION_IN_PROGRESS', reason: '上一次自动整理仍在运行', retryAt: attempt.at + staleMs }
    }
    if (now - attempt.at < cooldown) {
      return { blocked: true, code: 'CURATION_FAILURE_COOLDOWN', reason: '上次自动整理未正常结束，失败冷却中', retryAt: attempt.at + cooldown }
    }
    return { blocked: false }
  }
  const appliedOk = attempt.outcome === 'saved' && record?.application?.ok === true
  if (!appliedOk) {
    const at = Math.max(attempt.finishedAt || 0, record?.application?.at || 0, attempt.at)
    if (now - at < cooldown) {
      return { blocked: true, code: 'CURATION_FAILURE_COOLDOWN', reason: '上次自动整理未应用成功，失败冷却中', retryAt: at + cooldown }
    }
  }
  return { blocked: false }
}

async function withChannelState(dataFile, mutate) {
  const file = curationChannelFile(dataFile)
  const lock = await acquireLock(file)
  if (!lock.ok) throw new Error('CURATION_STATE_LOCKED')
  try {
    const state = await readCurationChannelState(dataFile)
    const result = await mutate(state)
    if (result.commit) {
      await atomicWriteFile(file, JSON.stringify(state, null, 2), () => assertLockHeld(lock))
    }
    return result.value
  } finally {
    await releaseLock(file, lock)
  }
}

/** 原子认领一次自动尝试；冷却中/正在运行则返回 blocked，不写状态。 */
export async function claimCurationAttempt(dataFile, action, {
  now = Date.now(),
  failureCooldownMinutes = DEFAULT_CURATION_FAILURE_COOLDOWN_MINUTES,
} = {}) {
  if (!CURATION_ACTIONS.includes(action)) throw new Error('INVALID_CURATION_ACTION')
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('INVALID_CURATION_TIME')
  return withChannelState(dataFile, async (state) => {
    const cooldown = inspectCurationCooldown(state, action, { now, failureCooldownMinutes })
    if (cooldown.blocked) return { commit: false, value: cooldown }
    const token = randomUUID()
    const record = state.actions[action] && typeof state.actions[action] === 'object' ? state.actions[action] : {}
    state.actions[action] = { ...record, attempt: { at: now, outcome: 'running', token } }
    return { commit: true, value: { blocked: false, token } }
  })
}

/**
 * 结束认领并分别记账：attempt（saved/failed）与 application（ok/失败码）。
 * token 不匹配（认领已被替换/清理）时不覆盖别人的记录。
 */
export async function finishCurationAttempt(dataFile, action, {
  token, saved, applied, code, proposalId, revisionId, now = Date.now(),
} = {}) {
  if (!CURATION_ACTIONS.includes(action)) throw new Error('INVALID_CURATION_ACTION')
  if (typeof token !== 'string' || !token) throw new Error('INVALID_CURATION_TOKEN')
  if (typeof saved !== 'boolean') throw new Error('INVALID_CURATION_ATTEMPT')
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('INVALID_CURATION_TIME')
  if (!saved && applied === true) throw new Error('INVALID_CURATION_ATTEMPT')
  return withChannelState(dataFile, async (state) => {
    const record = state.actions[action] && typeof state.actions[action] === 'object' ? state.actions[action] : {}
    const current = record.attempt
    if (!current || current.outcome !== 'running' || current.token !== token) {
      return { commit: false, value: { ok: false, code: 'CURATION_ATTEMPT_MISMATCH' } }
    }
    const attempt = {
      at: current.at,
      finishedAt: now,
      outcome: saved ? 'saved' : 'failed',
      token,
    }
    if (typeof code === 'string' && code) attempt.code = code
    if (typeof proposalId === 'string' && proposalId) attempt.proposalId = proposalId
    const next = { ...record, attempt }
    if (saved) {
      const application = { at: now, ok: applied === true }
      if (typeof proposalId === 'string' && proposalId) application.proposalId = proposalId
      if (typeof revisionId === 'string' && revisionId) application.revisionId = revisionId
      if (applied !== true && typeof code === 'string' && code) application.code = code
      next.application = application
    } else {
      next.application = { at: now, ok: false, ...(typeof code === 'string' && code ? { code } : {}) }
    }
    if (applied === true) {
      next.lastApplied = {
        at: now,
        ...(typeof proposalId === 'string' && proposalId ? { proposalId } : {}),
        ...(typeof revisionId === 'string' && revisionId ? { revisionId } : {}),
      }
      next.consecutiveFailures = 0
    } else {
      const failCode = typeof code === 'string' && code ? code : (saved ? 'APPLY_REJECTED' : 'CURATION_FAILED')
      next.lastFailure = { at: now, code: failCode }
      next.consecutiveFailures = (Number.isSafeInteger(record.consecutiveFailures) && record.consecutiveFailures >= 0
        ? record.consecutiveFailures : 0) + 1
    }
    state.actions[action] = next
    return { commit: true, value: { ok: true } }
  })
}

/** 一次整理：读材料 → 无工具模型生成 → 存提案 → 应用。自动/手工共用。 */
async function performCurationRequest({
  action, llm, store, route, callerSignal, deadlineMs = CURATION_DEADLINE_MS,
  sessionId = null, taskId = null, now = Date.now,
}) {
  const deadline = now() + deadlineMs
  const timeout = AbortSignal.timeout(deadlineMs)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
  let stage = 'load', savedId
  const failed = (error) => {
    const code = callerSignal?.aborted ? 'CANCELLED' : timeout.aborted || now() >= deadline ? 'TIMEOUT'
      : stage === 'load' ? 'LOAD_FAILED' : curationFailureCode(error)
    return { ok: false, action, code, reason: curationFailureReason(code) }
  }
  try {
    signal.throwIfAborted()
    await store.ensureLoaded()
    await store.refreshFromDisk()
    signal.throwIfAborted()
    stage = 'generate'
    const proposal = await generateCurationProposal(llm, route, store.memories.values(), action, signal)
    signal.throwIfAborted()
    if (now() >= deadline) return { ok: false, action, code: 'TIMEOUT', reason: curationFailureReason('TIMEOUT') }
    const summary = action === 'identity' ? '身份整理提案' : '经验整理提案'
    stage = 'save'
    const { id: proposalId } = await store.remember({
      content: JSON.stringify(proposal), summary,
      source: 'internal', tags: ['curation-proposal', 'curation:' + action], sessionId,
    })
    savedId = proposalId
    if (signal.aborted || now() >= deadline) {
      return {
        ok: true, action, proposalId, summary, applied: false,
        code: callerSignal?.aborted ? 'CANCELLED' : 'TIMEOUT',
        reason: callerSignal?.aborted ? '整理已取消，提案未应用' : '整理已超时，提案未应用',
      }
    }
    stage = 'apply'
    const applied = await store.applyCurationProposal(proposalId, { taskId, expectedAction: action, signal, deadline })
    return {
      ok: true, action, proposalId, summary, applied: applied.ok === true,
      ...(applied.revisionId ? { revisionId: applied.revisionId } : {}),
      ...(applied.ok ? {} : {
        reason: applied.reason,
        code: callerSignal?.aborted ? 'CANCELLED' : timeout.aborted || now() >= deadline ? 'TIMEOUT' : 'APPLY_REJECTED',
      }),
    }
  } catch (error) {
    // Once a write has started, an exception cannot establish that nothing changed.
    if (stage === 'save' || stage === 'apply') {
      return {
        ok: false, action, proposalId: savedId,
        code: stage === 'save' ? 'SAVE_UNCONFIRMED' : 'APPLY_UNCONFIRMED',
        reason: '写入结果未确认，先核对提案及修订状态，不要自动重试',
      }
    }
    return failed(error)
  }
}

/**
 * 自动整理：专用路由直调无工具模型；未配不发、不回退；不查找/投递会话。
 * 返回值约定：ok=true 仅当“提案已保存且应用成功且台账已记账”；其它情况 ok=false，
 * skipped=true 表示没有发起模型调用（未配/冷却/运行中）。
 */
export async function runAutoCurationChannel({
  ctx, store, action, config = {}, now = Date.now, deadlineMs = CURATION_DEADLINE_MS,
} = {}) {
  if (!CURATION_ACTIONS.includes(action)) {
    return { ok: false, action, code: 'INVALID_CURATION_ACTION', reason: 'action 只能是 identity 或 experience' }
  }
  const route = resolveCurationRoute(config)
  if (!route.ok) {
    return {
      ok: false, action, skipped: true, code: route.code,
      reason: route.code === 'CURATION_ROUTE_INCOMPLETE'
        ? '自动整理只配置了提供方或模型之一；未调用模型'
        : '未配置独立的整理提供方与模型；未调用模型，也不回退到会话路由',
    }
  }
  let llm
  try { llm = ctx?.get?.('llm') } catch { llm = undefined }
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, action, code: 'CURATION_MODEL_TRANSPORT', reason: '当前模型服务不可用，未调用模型' }
  }
  const failureCooldownMinutes = normalizeFailureCooldown(config.curationFailureCooldownMinutes)
  let claim
  try {
    claim = await claimCurationAttempt(store.dataFile, action, { now: now(), failureCooldownMinutes })
  } catch {
    return { ok: false, action, code: 'CURATION_STATE_UNAVAILABLE', reason: '整理尝试记录不可用，未调用模型' }
  }
  if (!claim.token) {
    return {
      ok: false, action, skipped: true, code: claim.code, reason: claim.reason,
      ...(claim.retryAt ? { retryAt: claim.retryAt } : {}),
    }
  }
  let base
  try {
    base = await performCurationRequest({
      action, llm, store, route: { provider: route.provider, model: route.model },
      deadlineMs, sessionId: null, taskId: null, now,
    })
  } catch {
    base = { ok: false, action, code: 'CURATION_UNKNOWN', reason: '整理执行异常，未确认提案状态' }
  }
  const saved = base.ok === true
  const applied = saved && base.applied === true
  const failureCode = applied ? undefined
    : base.code || (saved ? 'APPLY_REJECTED' : 'CURATION_UNKNOWN')
  const failureReason = applied ? undefined
    : base.reason || (saved ? '整理提案已生成但未应用' : '整理未生成可用提案')
  let recorded
  try {
    recorded = await finishCurationAttempt(store.dataFile, action, {
      token: claim.token, saved, applied, code: failureCode,
      proposalId: base.proposalId, revisionId: base.revisionId, now: now(),
    })
  } catch {
    recorded = { ok: false, code: 'CURATION_STATE_UNCONFIRMED' }
  }
  const ok = saved && applied && recorded.ok === true
  return {
    ok,
    action,
    mode: 'direct',
    saved,
    applied,
    ...(typeof base.proposalId === 'string' ? { proposalId: base.proposalId } : {}),
    ...(typeof base.summary === 'string' ? { summary: base.summary } : {}),
    ...(typeof base.revisionId === 'string' ? { revisionId: base.revisionId } : {}),
    ...(ok ? {} : {
      code: failureCode || (recorded.ok === true ? 'CURATION_UNKNOWN' : 'CURATION_STATE_UNCONFIRMED'),
      reason: recorded.ok === true ? failureReason : '整理结果已产生，但尝试记录未确认；先核对提案与台账，不要自动重试',
    }),
    route: { provider: route.provider, model: route.model },
    ...(recorded.ok === true ? {} : { ledger: { ok: false, code: recorded.code || 'CURATION_STATE_UNCONFIRMED' } }),
  }
}

/** 手动 mnemos_curate 的共享执行体；工具定义仍在 index.js（宿主测试会按函数名提取）。 */
export async function runManualCuration({ ctx, store, config = {}, args, exec } = {}) {
  const action = String(args?.action || '')
  if (!CURATION_ACTIONS.includes(action)) {
    return curationResult({ ok: false, code: 'INVALID_CURATION_ACTION', reason: 'action 只能是 identity 或 experience' })
  }
  const parent = exec?.agent
  const route = resolveManualCurationRoute(config, parent)
  if (!route.ok) {
    return curationResult({
      ok: false, action, code: route.code,
      reason: route.code === 'CURATION_ROUTE_INCOMPLETE'
        ? '整理通道只配置了提供方或模型之一，请同时填写；未调用模型'
        : '当前会话没有可用的模型路由，且未配置独立整理模型',
    })
  }
  let llm
  try { llm = ctx?.get?.('llm') } catch { llm = undefined }
  if (!llm || typeof llm.stream !== 'function') {
    return curationResult({ ok: false, action, code: 'CURATION_MODEL_TRANSPORT', reason: '模型通道不可用或调用未正常完成' })
  }
  const sessionId = parent?.session?.id ?? null
  const task = typeof store?.findOpenTaskBySession === 'function' ? store.findOpenTaskBySession(sessionId) : null
  const result = await performCurationRequest({
    action, llm, store, route: { provider: route.provider, model: route.model },
    callerSignal: exec?.signal, deadlineMs: CURATION_DEADLINE_MS,
    sessionId, taskId: task?.task?.id || null,
  })
  return curationResult(result)
}
