/**
 * mnemos_agent：Mnemos 标准化派工入口（创建/复用/名单/模型查询）。
 *
 * 关键时序（创建）：
 *   1. 预占真实 childId 与派工单（<store.dataFile>.agents.json，按父会话+单号去重）；
 *   2. 在任何写权/图绑定之前先做完模型与宿主资格预检（不让绑定悬空）；
 *   3. 先授工作空间写权（可撤，先做），再绑定任务图 workerSessionId（正式分工，后做）；
 *   4. 最后才调用 ctx.subagents.startActivation 并原样传预留 childId —— 先绑定再放行。
 * 失败/超时：同 orderId 重试复用同一 childId；已存在的子代理绝不二次启动，
 * 绑定字段/提示词摘要不同的同单号请求直接判冲突，防串单。
 *
 * 宿主依据（DSH 0.4.0-rc.2）：dsh-subagent/src/index.ts 的 startActivation 预留 childId 契约与
 * dsh-tool-subagent/src/model-selection.ts 的授权语义；详见 agent-policy.js 顶部注释。
 */
import { createHash, randomUUID } from 'node:crypto'
import { createAgentLedger } from './agent-ledger.js'
import { hasSecret, redactSecrets } from './secret-patterns.js'
import { installToolPolicy, recheckPolicies } from './tool-policy.js'
import {
  AgentError, assertLiveParent, assertNativeToolAllowed, DEFINITE_START_FAILURE_CODES, getService, normalizeModelRequest, queryModels,
  requireParentAgent, requireSubagents, resolveBackend, resolveChildModelOptions, sessionIdOf,
} from './agent-policy.js'

export const AGENT_TOOL_NAME = 'mnemos_agent'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/
const CONTROL_RE = /[\u0000-\u001f\u007f]/

const digest = (text) => createHash('sha256').update(String(text)).digest('hex')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalText(value, name, max = 1000) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new AgentError('INVALID_ARGS', `${name} 必须是字符串`)
  const text = value.trim()
  if (!text) return undefined
  if (text.length > max) throw new AgentError('INVALID_ARGS', `${name} 过长（最多 ${max} 字符）`)
  return text
}

function requiredText(value, name, max) {
  const text = optionalText(value, name, max)
  if (text === undefined) throw new AgentError('INVALID_ARGS', `缺少 ${name} 或为空`)
  return text
}

function requiredPrompt(value) {
  if (typeof value !== 'string') throw new AgentError('INVALID_ARGS', 'prompt 必须是字符串')
  if (!value.trim()) throw new AgentError('INVALID_ARGS', 'prompt 不能为空')
  if (value.length > 1000000) throw new AgentError('INVALID_ARGS', 'prompt 过长')
  return value
}

function validateChildName(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !NAME_RE.test(value) || value === 'lead') {
    throw new AgentError('INVALID_ARGS', 'name 只能是 1-32 位小写字母/数字/连字符，以字母开头，且不能是 lead')
  }
  return value
}

function validateWorkId(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new AgentError('INVALID_ARGS', 'workId 必须是字符串')
  if (value === '') return undefined
  if (!UUID_RE.test(value)) throw new AgentError('INVALID_ARGS', 'workId 必须是工作空间 UUID')
  return value
}

function parseTaskBinding(args) {
  const taskId = optionalText(args.taskId, 'taskId', 256)
  const assign = optionalText(args.assign, 'assign', 256)
  if ((taskId === undefined) !== (assign === undefined)) {
    throw new AgentError('INVALID_ARGS', 'taskId 与 assign 必须同时提供')
  }
  return { taskId, assign }
}

function validateOrderId(value) {
  if (typeof value !== 'string') throw new AgentError('INVALID_ARGS', 'orderId 必须是字符串')
  const text = value.trim()
  if (!text || text.length > 160 || CONTROL_RE.test(text)) {
    throw new AgentError('INVALID_ARGS', 'orderId 必须是 1-160 字符且不含控制字符')
  }
  return text
}

function hashOrderId(prefix, text) {
  const id = `${prefix}:${digest(text).slice(0, 24)}`
  return validateOrderId(id)
}

function deriveCreateOrderId(request) {
  if (request.taskId && request.assign) {
    const candidate = `task:${request.taskId}/${request.assign}`
    return candidate.length <= 160 && !CONTROL_RE.test(candidate) ? validateOrderId(candidate) : hashOrderId('task', candidate)
  }
  if (request.name) return validateOrderId(`name:${request.name}`)
  return hashOrderId('label', request.description)
}

function deriveReuseOrderId(request) {
  return hashOrderId('send', request.target + '\u0000' + request.prompt)
}

function parseCreateRequest(args) {
  const description = requiredText(args.description, 'description', 200)
  const prompt = requiredPrompt(args.prompt)
  const name = validateChildName(args.name)
  const workId = validateWorkId(args.workId)
  if (args.write !== undefined && typeof args.write !== 'boolean') throw new AgentError('INVALID_ARGS', 'write 必须是布尔值')
  if (args.retry !== undefined && typeof args.retry !== 'boolean') throw new AgentError('INVALID_ARGS', 'retry 必须是布尔值')
  // 默认只读：受邀协作者不因创建动作自动拿到主状态写权；只有显式 write:true 才授予。
  const write = args.write === true
  const retry = args.retry === true
  const { taskId, assign } = parseTaskBinding(args)
  const model = normalizeModelRequest(args)
  const orderId = args.orderId === undefined || args.orderId === null || args.orderId === ''
    ? undefined
    : validateOrderId(args.orderId)
  return {
    description, prompt, name, workId, write, retry, taskId, assign, orderId,
    provider: model.provider, model: model.model, reasoningEffort: model.reasoning_effort,
  }
}

function parseReuseRequest(args) {
  const target = requiredText(args.target, 'target', 300)
  const prompt = requiredPrompt(args.prompt)
  const workId = validateWorkId(args.workId)
  if (args.write !== undefined && typeof args.write !== 'boolean') throw new AgentError('INVALID_ARGS', 'write 必须是布尔值')
  const write = args.write === true
  const { taskId, assign } = parseTaskBinding(args)
  const orderId = args.orderId === undefined || args.orderId === null || args.orderId === ''
    ? undefined
    : validateOrderId(args.orderId)
  return { target, prompt, workId, write, taskId, assign, orderId }
}

function assertSameCreateRequest(existing, request) {
  if (existing.kind !== 'create') throw new AgentError('ORDER_CONFLICT', '同一单号已被其他类型的派工占用，换一个 orderId')
  const same = existing.label === request.description
    && (existing.requestedName ?? null) === (request.name ?? null)
    && (existing.explicitWorkId ?? null) === (request.workId ?? null)
    && (existing.write ?? false) === request.write
    && (existing.taskId ?? null) === (request.taskId ?? null)
    && (existing.assign ?? null) === (request.assign ?? null)
    && (existing.provider ?? null) === (request.provider ?? null)
    && (existing.model ?? null) === (request.model ?? null)
    && (existing.reasoningEffort ?? null) === (request.reasoningEffort ?? null)
    && existing.promptDigest === digest(request.prompt)
  if (!same) throw new AgentError('ORDER_CONFLICT', '同一单号对应了不同的派工内容；拒绝串单，请原样重试或换新 orderId')
}

function assertSameReuseRequest(existing, request) {
  if (existing.kind !== 'reuse') throw new AgentError('ORDER_CONFLICT', '同一单号已被 create 派工占用，换一个 orderId')
  const same = existing.targetRef === request.target
    && existing.promptDigest === digest(request.prompt)
    && (existing.explicitWorkId ?? null) === (request.workId ?? null)
    && (existing.write ?? false) === request.write
    && (existing.taskId ?? null) === (request.taskId ?? null)
    && (existing.assign ?? null) === (request.assign ?? null)
  if (!same) throw new AgentError('ORDER_CONFLICT', '同一单号对应了不同的复用内容；拒绝串单，请原样重试或换新 orderId')
}

// ---------- 工作空间绑定 ----------

function requireWorkAccess(work) {
  if (!work || typeof work.access !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', '工作空间模块缺少 access()，无法核对绑定')
  }
}

function requireWorkGrant(work) {
  requireWorkAccess(work)
  if (typeof work.grant !== 'function' || typeof work.revoke !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', '工作空间模块缺少 grant()/revoke()，无法授予或回滚写权')
  }
}

async function precheckWorkTarget({ work, parentId, workId }) {
  requireWorkGrant(work)
  const access = await work.access(parentId, workId)
  if (!access || access.ok !== true) {
    throw new AgentError(access?.code || 'WORK_NOT_FOUND', `工作空间 ${workId} 不存在或不可访问`)
  }
  if (access.isOwner !== true) {
    throw new AgentError('NOT_OWNER', '只有工作空间所有者能通过 mnemos_agent 授写权并派工')
  }
  if (access.state === 'ended') {
    throw new AgentError('WORK_ENDED', '工作空间已结束，拒绝绑定与派工')
  }
  if (typeof access.workId !== 'string' || !access.workId) {
    throw new AgentError('WORK_UNAVAILABLE', '工作空间访问回执缺少 workId')
  }
  return { workId: access.workId, title: access.title ?? '', state: access.state ?? 'active', ownerSessionId: access.ownerSessionId }
}

async function resolveWorkTargetForCreate({ ctx, exec, work, parentId, requestedWorkId }) {
  if (requestedWorkId) {
    if (!work) throw new AgentError('HOST_UNSUPPORTED', '要求绑定工作空间但工作空间模块不可用')
    return await precheckWorkTarget({ work, parentId, workId: requestedWorkId })
  }
  if (!work) return null
  if (typeof work.planCurrent !== 'function' || typeof work.commitDefault !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', '缺少只读预检接口，拒绝先建工作再检查授权')
  }
  await assertNativeToolAllowed({ ctx, exec, name: 'mnemos_work', args: { action: 'current' } })
  const current = work.planCurrent(parentId)
  if (!current || current.ok === false || typeof current.workId !== 'string' || !current.workId) {
    throw new AgentError(current?.code || 'WORK_CURRENT_FAILED', '无法确定父会话当前工作空间，拒绝派工')
  }
  if (current.pendingDefault) return current
  return await precheckWorkTarget({ work, parentId, workId: current.workId })
}

/**
 * 确保受邀关系与写权符合本次派工：
 * - write:true  → 需要 canWrite（可 switch/add_ref）；不足时 grant(true)。
 * - write:false → 需要受邀可讨论（canDiscuss）；不足时 grant(false)。只读受邀可追加讨论，
 *   但不能 switch/add_ref/改主状态。已有写权不会被 false 降级（false 只表示本次不授写）。
 * 检查前计划，授权后再写。ensureWorkGrant 返回 grantedNow，补偿仅针对本次变更。
 */
async function planGrant({ ctx, exec, work, parentId, target, childId, write }) {
  if (!target) return null
  requireWorkGrant(work)
  const { workId } = target
  const before = target.pendingDefault ? { ok: true, ...target } : await work.access(childId, workId, true)
  if (!before?.ok) throw new AgentError(before?.code || 'WORK_NOT_FOUND', '无法核对受邀会话的权限')
  const satisfied = write ? before.canWrite === true : (before.canDiscuss === true || before.canWrite === true)
  if (!satisfied) {
    if (before.state === 'ended') throw new AgentError('WORK_ENDED', '工作已结束，拒绝邀请或授写')
    if (!target.pendingDefault) await precheckWorkTarget({ work, parentId, workId })
    await assertNativeToolAllowed({ ctx, exec, name: 'mnemos_work',
      args: { action: 'grant', workId, sessionId: childId, write } })
  }
  const info = {
    workId, title: before.title ?? '', state: before.state ?? 'active', write: write || before.canWrite === true,
    canDiscuss: true, invited: !satisfied || before.invited === true,
  }
  return { info, change: !satisfied, stamp: before.grantStamp ?? null, wasInvited: before.invited === true, wasWriter: before.canWrite === true }
}

// The local workspace service is synchronous. Read again after the last
// ledger await, before giving an agent a message that asserts membership.
function verifyGrant(work, childId, plan, grant) {
  if (!plan) return
  const { workId, title, state, write, invited } = plan.info
  const current = work.access(childId, workId, true)
  const stamp = grant.grantedNow ? grant.previous.appliedStamp : plan.stamp
  if (!current?.ok || current.grantStamp !== stamp || current.title !== title || current.state !== state
      || current.invited !== invited || current.canWrite !== write || !current.canDiscuss) {
    throw new AgentError('WORK_CHANGED', '工作或协作权限已变化，未投递，请核对原单')
  }
}

async function ensureWorkGrant({ ctx, exec, plan, work, parentId, childId, signal }) {
  const { workId, write: wantWrite, title, state } = plan.info
  const before = await work.access(childId, workId, true)
  if (!before?.ok || before.title !== title || before.state !== state || (before.invited === true) !== plan.wasInvited
      || before.grantStamp !== plan.stamp || (before.canWrite === true) !== plan.wasWriter) {
    throw new AgentError('WORK_CHANGED', '授权检查期间工作或权限变化，请核对后再派工')
  }
  recheckPolicies(ctx, exec)
  const snapshot = {
    invited: before.invited === true, canWrite: before.canWrite === true, canDiscuss: before.canDiscuss === true,
  }
  if (!plan.change) {
    return {
      invited: before.invited === true, write: before.canWrite === true, canDiscuss: before.canDiscuss === true,
      grantedNow: false, previous: snapshot,
    }
  }
  signal?.throwIfAborted?.()
  const res = await work.grant(parentId, workId, childId, wantWrite, plan.stamp)
  if (!res || res.ok !== true || res.workId !== workId || res.sessionId !== childId
    || res.ownerSessionId !== parentId || res.write !== wantWrite || res.readOnly !== !wantWrite) {
    throw new AgentError(res?.code || 'WORK_GRANT_FAILED', '工作空间邀请/写权授予失败或回执不符，未放行子代理')
  }
  const after = await work.access(childId, workId, true)
  if (!after || after.ok !== true || after.workId !== workId || !Number.isSafeInteger(res.grantStamp) || after.grantStamp !== res.grantStamp) {
    throw new AgentError('WORK_GRANT_UNCONFIRMED', '工作空间邀请/写权授予后复核未通过，未放行子代理')
  }
  if (wantWrite) {
    if (after.canWrite !== true) throw new AgentError('WORK_GRANT_UNCONFIRMED', '工作空间写权授予后复核未通过，未放行子代理')
  } else if (after.canDiscuss !== true || after.invited !== true || after.canWrite === true) {
    throw new AgentError('WORK_GRANT_UNCONFIRMED', '工作空间只读受邀复核未通过（需要 invited+canDiscuss 且无写权），未放行子代理')
  }
  return {
    invited: after.invited === true, write: after.canWrite === true, canDiscuss: after.canDiscuss === true,
    grantedNow: true, previous: { ...snapshot, appliedStamp: res.grantStamp },
  }
}

/**
 * 只回滚本次调用新授予的权限：
 * - 原本已有写权：grantedNow=false，调用方不会走到这里；
 * - 原本只有受邀可讨论（已是成员）：把本次升级的写权降回只读受邀（grant false），不整条撤销；
 * - 原本不是成员：撤销本次邀请。
 */
async function rollbackWorkGrant({ work, parentId, workId, childId, previous }) {
  try {
    if (previous?.invited === true && previous?.canWrite !== true) {
      const res = await work.grant(parentId, workId, childId, false, previous.appliedStamp)
      if (res?.code === 'GRANT_CHANGED') return 'superseded'
      const ok = res?.ok === true && res.workId === workId && res.sessionId === childId
        && res.ownerSessionId === parentId && res.write === false && res.readOnly === true
      if (!ok) return 'failed'
      const after = await work.access(childId, workId)
      return after?.ok === true && after.canDiscuss === true && after.canWrite === false ? 'restored-readonly' : 'failed'
    }
    const res = await work.revoke(parentId, workId, childId, previous.appliedStamp)
    if (res?.code === 'GRANT_CHANGED') return 'superseded'
    if (res?.ok === true) return 'revoked'
    if (res?.code === 'NOT_GRANTED') return 'absent'
    return 'failed'
  } catch { return 'failed' }
}

// ---------- 任务图正式分工绑定（store 现有接口，只读核验 + updateTask） ----------

function requireTaskStore(store) {
  if (!store || typeof store.findOpenTask !== 'function' || typeof store.updateTask !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', '记忆库缺少 findOpenTask()/updateTask()，无法安全绑定任务图分工')
  }
}

async function precheckTask({ store, parentId, childId, taskId, assign }) {
  requireTaskStore(store)
  if (typeof store.ensureLoaded === 'function') await store.ensureLoaded()
  const graph = store.findOpenTask(taskId)
  if (!graph) throw new AgentError('TASK_NOT_OPEN', `找不到未收尾的任务图 ${taskId}，拒绝绑定`)
  if (graph.sessionId !== parentId) throw new AgentError('NOT_GRAPH_OWNER', '只有任务图创建者会话能绑定执行会话')
  const slot = (graph.task?.assignments || []).find(item => item.id === assign)
  if (!slot) throw new AgentError('ASSIGNMENT_NOT_FOUND', `任务 ${taskId} 里没有分工 ${assign}`)
  if (slot.workerSessionId) {
    if (slot.workerSessionId !== childId) {
      throw new AgentError('ASSIGNMENT_ALREADY_BOUND', `分工 ${assign} 已绑定其他执行会话，拒绝串单`)
    }
    return { graphId: graph.id, already: true }
  }
  if (slot.status !== 'pending' || slot.handoffId || slot.childGraphId) {
    throw new AgentError('ASSIGNMENT_NOT_BINDABLE', '分工已开始或有交接记录，不能绑定新的执行会话')
  }
  return { graphId: graph.id, already: false }
}

async function applyTaskBinding({ store, parentId, childId, taskId, assign, prechecked }) {
  if (prechecked.already) return { graphId: prechecked.graphId }
  let res
  try {
    res = await store.updateTask({ taskId, assign, status: 'pending', workerSessionId: childId, sessionId: parentId })
  } catch (error) {
    throw new AgentError('ASSIGNMENT_BIND_FAILED', `任务图绑定抛错：${error?.message || error}`)
  }
  if (!res || res.ok !== true) throw new AgentError('ASSIGNMENT_BIND_FAILED', res?.reason || '任务图绑定失败')
  if (typeof store.ensureLoaded === 'function') await store.ensureLoaded()
  const graph = store.findOpenTask(taskId)
  const slot = graph?.task?.assignments?.find(item => item.id === assign)
  if (!graph || graph.sessionId !== parentId || slot?.workerSessionId !== childId) {
    throw new AgentError('ASSIGNMENT_BIND_UNCONFIRMED', '任务图绑定回执与复核不符')
  }
  return { graphId: graph.id }
}

// ---------- 子代理状态探测 ----------

/**
 * 核实预留 childId 是否已在宿主里出现（存活 / 会话 / 持久化 / 父级目录）。
 * 只有至少一条可靠观测（persistence.stat 明确没有，或 listDescendants 成功且不含该 child）才 known=true。
 */
async function probeChild({ ctx, parent, childId, signal }) {
  let live = false
  let session = false
  let persisted = false
  const agents = getService(ctx, 'agents')
  if (agents && typeof agents.get === 'function') {
    live = agents.get(childId) !== undefined
  }
  const sessions = getService(ctx, 'sessions')
  if (sessions && typeof sessions.get === 'function') {
    session = sessions.get(childId) !== undefined
  }
  let known = false
  const persistence = getService(ctx, 'sessionPersistence')
  if (persistence && typeof persistence.stat === 'function') {
    try {
      const stat = await persistence.stat(childId, signal ? { signal } : undefined)
      if (stat !== undefined && stat !== null) persisted = true
      known = true
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      if (error?.code === 'ENOENT') known = true
    }
  }
  const subagents = getService(ctx, 'subagents')
  if (subagents && typeof subagents.rootOf === 'function' && typeof subagents.listDescendants === 'function') {
    try {
      const root = subagents.rootOf(parent)
      const rootId = root.id ?? sessionIdOf(root)
      const entries = await subagents.listDescendants(rootId, signal)
      known = true
      const hit = entries.find(entry => entry.id === childId && entry.kind === 'child')
      if (hit) return { known: true, exists: true, catalog: hit, live, session, persisted }
      return { known: true, exists: live || session || persisted, catalog: undefined, live, session, persisted }
    } catch (error) {
      if (error?.name === 'AbortError') throw error
    }
  }
  return { known: known || live || session || persisted, exists: live || session || persisted, catalog: undefined, live, session, persisted }
}

// ---------- 给子代理的入口说明 ----------

function buildPrompt({ kind, prompt, workInfo, taskInfo }) {
  const lines = []
  if (workInfo) {
    lines.push('【Mnemos 工作空间】')
    lines.push(`工作号 workId=${workInfo.workId}（${workInfo.title || '未命名'}；状态 ${workInfo.state}）。`)
    if (workInfo.state === 'ended') {
      lines.push('该工作已结束：只读，不能切换、追加讨论或写入引用。')
      lines.push(`只读入口：mnemos_work {"action":"discussion","workId":"${workInfo.workId}"}；mnemos_work {"action":"detail","workId":"${workInfo.workId}"}。`)
    } else if (workInfo.write) {
      if (workInfo.state === 'active') {
        lines.push(kind === 'reuse'
          ? `若你尚未切换到该工作空间，请先调用 mnemos_work {"action":"switch","workId":"${workInfo.workId}"}；已在该工作时它保持当前段。`
          : `首轮请先调用 mnemos_work {"action":"switch","workId":"${workInfo.workId}"}，切换到该工作空间并开启工作段。`)
      } else {
        lines.push(`该工作当前为 ${workInfo.state}：不要调用 switch（会被拒）；仍可按 workId 读讨论并按写权追加。`)
      }
      lines.push('讨论区属于工作空间，不属任务图：')
      lines.push(`- 追加：先用 mnemos_remember 写下你本人 sessionId 的记忆（拿 memoryId），再调用 mnemos_work {"action":"discuss","workId":"${workInfo.workId}","memoryId":"<该记忆 UUID>","note":"可选说明"}`)
      lines.push(`- 读取：mnemos_work {"action":"discussion","workId":"${workInfo.workId}","after":0,"limit":10}`)
      lines.push(`- 详情：mnemos_work {"action":"detail","workId":"${workInfo.workId}"}`)
      lines.push('你拥有该工作空间的写权（可 switch 开段、用 mnemos_work action=add_ref 追加引用、追加讨论）；不要修改工作本身或他人内容。')
    } else if (workInfo.canDiscuss) {
      lines.push('你是该工作空间的受邀协作者（只读）：可以读工作与讨论，也可以追加常设讨论；不能 switch、add_ref、suspend/end 或修改主状态。')
      lines.push('讨论区属于工作空间，不属任务图：')
      lines.push(`- 追加讨论（受邀即可）：先用 mnemos_remember 写下你本人 sessionId 的记忆（拿 memoryId），再调用 mnemos_work {"action":"discuss","workId":"${workInfo.workId}","memoryId":"<该记忆 UUID>","note":"可选说明"}`)
      lines.push(`- 读取：mnemos_work {"action":"discussion","workId":"${workInfo.workId}","after":0,"limit":10}`)
      lines.push(`- 详情：mnemos_work {"action":"detail","workId":"${workInfo.workId}"}`)
      lines.push('不要调用 switch 或 add_ref（会被拒）。')
    } else {
      lines.push('你对该工作空间没有受邀讨论权，只能只读查看；不要调用 switch、discuss 或 add_ref：')
      lines.push(`- mnemos_work {"action":"discussion","workId":"${workInfo.workId}"}；mnemos_work {"action":"detail","workId":"${workInfo.workId}"}`)
    }
  }
  if (taskInfo) {
    lines.push('【Mnemos 正式分工】')
    lines.push(`任务图 taskId=${taskInfo.taskId}，graphId=${taskInfo.graphId}，分工 assign=${taskInfo.assign}。你的 sessionId（${taskInfo.childId}）已被绑定为该分工的执行会话。`)
    lines.push(`先读图：mnemos_open {"id":"${taskInfo.graphId}"}。完成前用 mnemos_task_handoff 提交交接（taskId、assign、summary、content；需要时附 childGraphId）；只提交，不改图。讨论发在工作空间，不写进任务图；意见不代替交接。`)
  }
  if (lines.length === 0) return prompt
  lines.push('', kind === 'reuse' ? '【后续派工】' : '【任务】', prompt)
  return lines.join('\n')
}

// ---------- 结果构造函数 ----------

function startedCreateResult(order, reused) {
  return {
    action: 'create', ok: true, status: 'started', orderId: order.orderId, childId: order.childId,
    name: order.name ?? order.requestedName ?? order.childId, label: order.label, reused: reused === true,
    ...(order.workId ? { workId: order.workId, write: order.write === true } : {}),
    ...(order.taskId ? { taskId: order.taskId, assign: order.assign } : {}),
    ...(order.resolvedProvider ? { provider: order.resolvedProvider } : {}),
    ...(order.resolvedModel ? { model: order.resolvedModel } : {}),
    ...(order.resolvedReasoningEffort ? { reasoningEffort: order.resolvedReasoningEffort } : {}),
    ...(order.messageId ? { messageId: order.messageId } : {}),
    ...(order.confirmedBy === 'catalog' ? { reconciled: true } : {}),
  }
}

function startingCreateResult(order, note) {
  return {
    action: 'create', ok: true, status: 'starting', orderId: order.orderId, childId: order.childId,
    ...(order.name ? { name: order.name } : {}), label: order.label,
    ...(order.workId ? { workId: order.workId, write: order.write === true } : {}),
    ...(order.taskId ? { taskId: order.taskId, assign: order.assign } : {}),
    note,
  }
}

function sentReuseResult(order, reused) {
  return {
    action: 'reuse', ok: true, status: 'sent', orderId: order.orderId, childId: order.childId,
    name: order.name ?? order.childId, messageId: order.messageId, reused: reused === true,
    ...(order.workId ? { workId: order.workId } : {}),
    ...(order.taskId ? { taskId: order.taskId, assign: order.assign } : {}),
  }
}

function pickLatestCreateOrder(orders, childId) {
  let found
  for (const order of orders) {
    if (order.kind === 'create' && order.childId === childId && order.status === 'started') found = order
  }
  return found
}

function attachOrderMeta(error, order) {
  if (error && typeof error === 'object' && order) {
    try {
      if (error.orderId === undefined) error.orderId = order.orderId
      if (error.childId === undefined) error.childId = order.childId
    } catch {}
  }
  return error
}

// ---------- 创建 ----------

function checkCreate(ctx, exec, providerName, request, prompt) {
  return assertNativeToolAllowed({
    ctx, exec, name: providerName === 'fork' ? 'subagent_fork' : 'subagent',
    args: {
      description: request.description, prompt,
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.provider === undefined ? {} : { provider: request.provider }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.reasoningEffort === undefined ? {} : { reasoning_effort: request.reasoningEffort }),
    },
  })
}

function verifyImplicitTarget(work, parentId, request, target) {
  if (request.workId || !target) return
  const current = work.planCurrent(parentId)
  if (!current.ok || current.pendingDefault || current.workId !== target.workId) {
    throw new AgentError('WORK_CHANGED', '检查期间当前工作已变化，拒绝改绑或继续派工')
  }
}

async function planCreate({ ctx, exec, store, work, providerName, parentId, request, existing }) {
  // 预检工作空间（默认父会话当前工作；没有工作空间模块时不强行绑定）。
  const workTarget = await resolveWorkTargetForCreate({ ctx, exec, work, parentId, requestedWorkId: request.workId })
  if (existing.workResolved === true && (existing.workId ?? null) !== (workTarget?.workId ?? null)) {
    throw new AgentError('ORDER_CONFLICT', '同一单号对应的工作空间已变化；拒绝串单')
  }
  // 预检任务图（存在、所有者、分工未绑定给他人）。
  const taskPrecheck = request.taskId
    ? await precheckTask({ store, parentId, childId: existing.childId, taskId: request.taskId, assign: request.assign })
    : null
  const childId = existing.childId
  const taskInfo = taskPrecheck && { taskId: request.taskId, assign: request.assign, graphId: taskPrecheck.graphId, childId }
  if (taskPrecheck && !taskPrecheck.already) {
    const args = { taskId: request.taskId, assign: request.assign, status: 'pending', workerSessionId: childId }
    await assertNativeToolAllowed({ ctx, exec, name: 'mnemos_task', args: { action: 'update', ...args } })
    await assertNativeToolAllowed({ ctx, exec, name: 'mnemos_task_update', args })
  }
  const grant = await planGrant({ ctx, exec, work, parentId, target: workTarget, childId, write: request.write })
  const prepared = buildPrompt({ kind: 'create', prompt: request.prompt, workInfo: grant?.info, taskInfo })
  if (prepared !== request.prompt) await checkCreate(ctx, exec, providerName, request, prepared)
  recheckPolicies(ctx, exec)
  if (!workTarget?.pendingDefault) verifyImplicitTarget(work, parentId, request, workTarget)
  return { workTarget, taskPrecheck, grant, prepared }
}

async function handleCreate(args, exec, deps) {
  const { ctx, store, work, ledger, clock, providerName } = deps
  const parent = requireParentAgent(exec)
  const parentId = sessionIdOf(parent)
  const signal = exec?.signal ?? new AbortController().signal
  const request = parseCreateRequest(args)
  await checkCreate(ctx, exec, providerName, request, request.prompt)
  const orderId = request.orderId ?? deriveCreateOrderId(request)
  return ledger.withOrderLock(parentId, orderId, async () => {
    const existing = await ledger.getOrder(parentId, orderId)
    if (existing) {
      assertSameCreateRequest(existing, request)
      return await continueCreate({ ctx, exec, store, work, ledger, clock, providerName, parent, parentId, request, existing, signal })
    }
    const childId = randomUUID()
    const now = clock()
    const pending = {
      orderId, parentSessionId: parentId, kind: 'create', childId, status: 'reserved',
      label: request.description, requestedName: request.name ?? null,
      explicitWorkId: request.workId ?? null, workId: null, write: request.write, workResolved: false,
      taskId: request.taskId ?? null, assign: request.assign ?? null,
      provider: request.provider ?? null, model: request.model ?? null, reasoningEffort: request.reasoningEffort ?? null,
      promptDigest: digest(request.prompt), attempts: 0, createdAt: now, updatedAt: now,
    }
    const plan = await planCreate({ ctx, exec, store, work, providerName, parentId, request, existing: pending })
    const reserved = await ledger.reserveOrder(parentId, orderId, pending)
    if (!reserved.created) {
      assertSameCreateRequest(reserved.order, request)
      throw new AgentError('ORDER_CONFLICT', '预检期间同一单号已被占用，请核对原单')
    }
    return await continueCreate({ ctx, exec, store, work, ledger, clock, providerName, parent, parentId, request, existing: reserved.order, plan, signal })
  })
}

async function continueCreate({ ctx, exec, plan, store, work, ledger, clock, providerName, parent, parentId, request, existing, signal }) {
  try {
    assertLiveParent(ctx, parent)
    resolveBackend(ctx, { providerName }) // 版本/资格门槛先过；不能安全绑定的宿主在这里明确拒绝
  } catch (error) {
    const current = await ledger.getOrder(parentId, existing.orderId)
    if (current?.status === 'reserved') {
      const code = typeof error?.code === 'string' && error.code ? error.code : 'HOST_UNSUPPORTED'
      await ledger.patchOrder(parentId, existing.orderId, { status: 'failed', errorCode: code, lastError: error?.message || String(error) })
    }
    throw attachOrderMeta(error, existing)
  }
  if (existing.status === 'started') return startedCreateResult(existing, true)
  if (existing.status === 'starting' || existing.status === 'failed') {
    const probe = await probeChild({ ctx, parent, childId: existing.childId, signal })
    if (probe.catalog) {
      const patched = await ledger.patchOrder(parentId, existing.orderId, {
        status: 'started', name: probe.catalog.path ?? probe.catalog.name ?? existing.name ?? existing.childId,
        confirmedBy: 'catalog', errorCode: null, lastError: null,
      })
      return startedCreateResult(patched, true)
    }
    if (probe.exists) {
      const patched = existing.status === 'starting' ? existing : await ledger.patchOrder(parentId, existing.orderId, { status: 'starting' })
      return startingCreateResult(patched, '子代理已存在或仍在启动；本单未重派，等待完成通知或用 action=list 查看')
    }
    if (existing.status === 'starting') {
      if (request.retry === true && probe.known && !probe.exists) {
        // 操作者显式确认宿主没有该子代理后，才允许同单原 childId 再放行。
      } else {
        return startingCreateResult(existing, probe.known
          ? '启动结果未定；本单未重派；确认宿主无该子代理后显式 retry:true 才可原单重放'
          : '无法核实子代理是否已出现；本单未重派')
      }
    }
  }
  try {
    return await bindAndStartCreate({ ctx, exec, plan, store, work, ledger, clock, providerName, parent, parentId, request, existing, signal })
  } catch (error) {
    // 预检/绑定前失败：把仍停在 reserved 的单标记失败，避免名单里长期显示未决；
    // 已绑定或已尝试启动的单由各自分支记录更精确的状态。
    const current = await ledger.getOrder(parentId, existing.orderId)
    if (current?.status === 'reserved') {
      const code = typeof error?.code === 'string' && error.code ? error.code : 'CREATE_FAILED'
      await ledger.patchOrder(parentId, existing.orderId, { status: 'failed', errorCode: code, lastError: error?.message || String(error) })
    }
    throw attachOrderMeta(error, existing)
  }
}

async function bindAndStartCreate({ ctx, exec, plan, store, work, ledger, clock, providerName, parent, parentId, request, existing, signal }) {
  const { subagents, provider, maxDepth } = resolveBackend(ctx, { providerName })
  const modelRequest = {
    provider: request.provider, model: request.model, reasoning_effort: request.reasoningEffort,
    explicit: request.provider !== undefined || request.model !== undefined || request.reasoningEffort !== undefined,
  }
  // 1) 预检：模型授权/思考强度和宿主资格都在任何绑定之前完成。
  const { agentOptions } = await resolveChildModelOptions({ ctx, parent, provider, request: modelRequest, signal })
  plan ??= await planCreate({ ctx, exec, store, work, providerName, parentId, request, existing })
  const { workTarget, taskPrecheck, grant, prepared } = plan
  recheckPolicies(ctx, exec)
  if (workTarget?.pendingDefault) {
    const committed = work.commitDefault(parentId, workTarget.workId)
    if (!committed.ok) throw new AgentError(committed.code, '默认工作已变化或不可用，拒绝改绑')
  }
  verifyImplicitTarget(work, parentId, request, workTarget)
  await ledger.patchOrder(parentId, existing.orderId, {
    workResolved: true,
    workId: workTarget?.workId ?? null,
    write: workTarget ? request.write : null,
    workTitle: workTarget?.title ?? null, workState: workTarget?.state ?? null,
    resolvedProvider: agentOptions?.provider ?? null,
    resolvedModel: agentOptions?.model ?? null,
    resolvedReasoningEffort: agentOptions?.reasoningEffort ?? null,
    graphId: taskPrecheck?.graphId ?? null,
  })
  verifyImplicitTarget(work, parentId, request, workTarget)
  // 4) 先授工作空间写权（可撤销的绑定先做；只读不授 write）。
  const workInfo = grant?.info
  const workGrant = grant && await ensureWorkGrant({ ctx, exec, plan: grant, work, parentId, childId: existing.childId, signal })
  // 5) 再绑定任务图正式分工（不可轻撤，放在最后一道绑定）。
  if (taskPrecheck) {
    try {
      recheckPolicies(ctx, exec)
      verifyImplicitTarget(work, parentId, request, workTarget)
      verifyGrant(work, existing.childId, grant, workGrant)
      await applyTaskBinding({
        store, parentId, childId: existing.childId, taskId: request.taskId, assign: request.assign, prechecked: taskPrecheck,
      })
    } catch (error) {
      // 只回滚本次调用新授予/升级的权限；原本已有的写权/受邀关系绝不被误撤。
      const rollback = workGrant?.grantedNow === true
        ? await rollbackWorkGrant({ work, parentId, workId: workTarget.workId, childId: existing.childId, previous: workGrant.previous })
        : 'skipped'
      const code = typeof error?.code === 'string' && error.code ? error.code : 'ASSIGNMENT_BIND_FAILED'
      await ledger.patchOrder(parentId, existing.orderId, {
        status: 'bind_failed', errorCode: code, lastError: error?.message || String(error),
        granted: workInfo?.invited === true, rollback, rollbackFailed: rollback === 'failed',
      })
      throw attachOrderMeta(new AgentError(code, (error?.message || '任务图绑定失败') + (rollback === 'failed' ? '；工作空间邀请/写权回滚失败，请所有者手动核对' : '')), existing)
    }
  }
  // These failures are known to precede submission. Do not label them an unknown host outcome.
  let starting, spec
  try {
    const verify = () => {
      recheckPolicies(ctx, exec)
      verifyImplicitTarget(work, parentId, request, workTarget)
      verifyGrant(work, existing.childId, grant, workGrant)
    }
    verify()
    const bound = await ledger.patchOrder(parentId, existing.orderId, {
      status: 'bound', granted: workInfo?.invited === true,
    })
    verify()
    starting = await ledger.patchOrder(parentId, existing.orderId, {
      status: 'starting', attempts: (bound.attempts ?? 0) + 1, attemptStartedAt: clock(),
      errorCode: null, lastError: null,
    })
    spec = {
      provider: providerName,
      label: request.description,
      ...(request.name ? { name: request.name } : {}),
      childId: starting.childId,
      parent,
      prompt: [{ type: 'text', text: prepared }],
      signal,
      delivery: 'parent',
      ...(agentOptions !== undefined ? { agentOptions } : {}),
      maxDepth,
    }
    verify()
  } catch (error) {
    const rollback = workGrant?.grantedNow
      ? await rollbackWorkGrant({ work, parentId, workId: workTarget.workId, childId: existing.childId, previous: workGrant.previous })
      : 'skipped'
    const code = error?.code || 'CREATE_FAILED'
    await ledger.patchOrder(parentId, existing.orderId, {
      status: 'failed', errorCode: code, lastError: error.message, rollback, rollbackFailed: rollback === 'failed',
    })
    const reason = error.message + (rollback === 'failed' ? '；权限回滚失败，请所有者核对' : '')
    throw attachOrderMeta(new AgentError(code, reason), existing)
  }
  let started
  try {
    started = await subagents.startActivation(spec)
  } catch (error) {
    const outcome = await recordStartFailure({ ctx, parent, parentId, order: starting, error, signal, ledger })
    if (outcome.result) return outcome.result
    throw outcome.error
  }
  // 7) 核验宿主确实按预留 childId 启动并返回消息回执；不满足则停掉该实例并明确拒绝。
  if (!started || started.childId !== starting.childId || typeof started.messageId !== 'string' || !started.messageId) {
    if (started && typeof started.dispose === 'function') {
      try { await started.dispose() } catch {}
    }
    await ledger.patchOrder(parentId, starting.orderId, {
      status: 'failed', errorCode: 'HOST_UNSUPPORTED', lastError: '宿主未按预留 childId 启动或未返回 messageId',
    })
    throw attachOrderMeta(new AgentError('HOST_UNSUPPORTED', '当前宿主未按预留 childId 启动子代理或未返回消息回执；已停止该实例并拒绝本单（任务图绑定可能已存在，需人工核对）'), starting)
  }
  const patched = await ledger.patchOrder(parentId, starting.orderId, {
    status: 'started',
    name: started.name ?? request.name ?? starting.childId,
    messageId: started.messageId, confirmedBy: 'host', errorCode: null, lastError: null,
  })
  return startedCreateResult(patched, false)
}

async function recordStartFailure({ ctx, parent, parentId, order, error, signal, ledger }) {
  const rawCode = typeof error?.code === 'string' && error.code ? error.code : undefined
  const code = rawCode ?? (error?.name === 'AbortError' || signal?.aborted ? 'ABORTED' : 'START_FAILED')
  const message = error?.message || String(error)
  let probe
  try { probe = await probeChild({ ctx, parent, childId: order.childId }) } catch {}
  if (probe?.catalog) {
    const patched = await ledger.patchOrder(parentId, order.orderId, {
      status: 'started',
      name: probe.catalog.path ?? probe.catalog.name ?? order.name ?? order.childId,
      confirmedBy: 'catalog', errorCode: null, lastError: null,
    })
    return { result: startedCreateResult(patched, true) }
  }
  // 只有白名单 code 能证明启动在发布前失败（宿主已清理半成品）；超时/取消/未知/无法核实一律视为不确定，
  // 标 starting 且绝不自动重发；需要操作者确认宿主无该子代理后显式 retry:true。
  const definite = rawCode !== undefined && DEFINITE_START_FAILURE_CODES.has(rawCode)
    && error?.name !== 'AbortError' && signal?.aborted !== true && probe?.exists !== true
  const uncertain = !definite
  if (uncertain) {
    const patched = await ledger.patchOrder(parentId, order.orderId, { status: 'starting', errorCode: code, lastError: message })
    return { result: startingCreateResult(patched, probe?.exists
      ? '子代理已存在或仍在启动；本单未重派，等待完成通知或用 action=list 查看'
      : '启动结果未定；本单未重派；确认宿主无该子代理后显式 retry:true 才可原单重放') }
  }
  await ledger.patchOrder(parentId, order.orderId, { status: 'failed', errorCode: code, lastError: message })
  return { error: attachOrderMeta(new AgentError(code, message), order) }
}

// ---------- 复用 ----------

async function handleReuse(args, exec, deps) {
  const { ctx, store, work, ledger, clock } = deps
  const parent = requireParentAgent(exec)
  const parentId = sessionIdOf(parent)
  const signal = exec?.signal ?? new AbortController().signal
  const request = parseReuseRequest(args)
  await assertNativeToolAllowed({ ctx, exec, name: 'send_message', args: { agent: request.target, message: request.prompt } })
  const orderId = request.orderId ?? deriveReuseOrderId(request)
  return ledger.withOrderLock(parentId, orderId, async () => {
    const existing = await ledger.getOrder(parentId, orderId)
    if (existing) {
      assertSameReuseRequest(existing, request)
      if (existing.messageId && (existing.status === 'sent' || existing.status === 'starting')) return sentReuseResult(existing, true)
      if (existing.status === 'sending') {
        return {
          action: 'reuse', ok: false, code: 'SEND_UNCONFIRMED', status: 'sending',
          orderId, childId: existing.childId,
          reason: '该单上一尝试结果未确认，本单未自动重发；确认后用新 orderId 重发',
        }
      }
    }
    assertLiveParent(ctx, parent)
    const subagents = requireSubagents(ctx, ['sendMessage', 'rootOf', 'resolveName', 'listDescendants'])
    const root = subagents.rootOf(parent)
    const rootId = root.id ?? sessionIdOf(root)
    const targetId = await subagents.resolveName(parent, request.target, signal)
    if (!targetId) throw new AgentError('INVALID_ARGS', '无法解析目标子代理')
    if (targetId === parentId || targetId === rootId) throw new AgentError('INVALID_ARGS', '不能把后续派工发给自己或根代理')
    if (existing && existing.childId !== targetId) throw new AgentError('ORDER_CONFLICT', '同一单号的目标子代理不一致；拒绝串单')
    const entries = await subagents.listDescendants(rootId, signal)
    const entry = entries.find(item => item.id === targetId)
    if (!entry) throw new AgentError('AGENT_NOT_IN_TREE', '目标子代理不在当前派工树中，拒绝复用')
    if (entry.kind !== 'child') throw new AgentError('AGENT_UNREADABLE', `目标子代理目录不可读（${entry.reason}）`)
    if (entry.mode !== 'continuable') throw new AgentError('AGENT_NOT_CONTINUABLE', '目标不是可续聊的本地子代理，拒绝复用')
    const name = entry.path ?? entry.name ?? existing?.name ?? targetId
    const orders = await ledger.listOrders(parentId)
    const prior = pickLatestCreateOrder(orders, targetId)
    const workId = request.workId ?? prior?.workId
    if (existing?.workId && workId !== existing.workId) throw new AgentError('ORDER_CONFLICT', '同一单号的工作空间不一致；拒绝串单')
    if (!workId && request.write) {
      throw new AgentError('INVALID_ARGS', 'write:true 需要可用的工作空间（workId 或该子代理的建单工作）')
    }
    let taskInfo = null
    if (request.taskId) {
      const pre = await precheckTask({ store, parentId, childId: targetId, taskId: request.taskId, assign: request.assign })
      if (!pre.already) throw new AgentError('ASSIGNMENT_NOT_BOUND_TO_TARGET', '复用时给出的正式分工尚未绑定到该子代理；拒绝串单或代绑')
      taskInfo = { taskId: request.taskId, assign: request.assign, graphId: pre.graphId, childId: targetId }
    } else if (prior?.taskId && prior.assign && store && typeof store.findOpenTask === 'function') {
      if (typeof store.ensureLoaded === 'function') await store.ensureLoaded()
      const graph = store.findOpenTask(prior.taskId)
      const slot = graph?.task?.assignments?.find(item => item.id === prior.assign)
      if (graph && slot?.workerSessionId === targetId) {
        taskInfo = { taskId: prior.taskId, assign: prior.assign, graphId: graph.id, childId: targetId }
      }
    }
    const plan = await planGrant({ ctx, exec, work, parentId, target: workId ? { workId } : null, childId: targetId, write: request.write })
    const prepared = buildPrompt({ kind: 'reuse', prompt: request.prompt, workInfo: plan?.info, taskInfo })
    if (prepared !== request.prompt) {
      await assertNativeToolAllowed({ ctx, exec, name: 'send_message', args: { agent: request.target, message: prepared } })
    }
    recheckPolicies(ctx, exec)
    let order = existing
    if (!order) {
      const now = clock()
      const reserved = await ledger.reserveOrder(parentId, orderId, {
        orderId, parentSessionId: parentId, kind: 'reuse', childId: targetId, targetRef: request.target,
        promptDigest: digest(request.prompt), explicitWorkId: request.workId ?? null,
        write: request.write,
        workId: workId ?? null, taskId: request.taskId ?? null, assign: request.assign ?? null,
        label: name, name, status: 'reserved', attempts: 0, createdAt: now, updatedAt: now,
      })
      if (!reserved.created) {
        assertSameReuseRequest(reserved.order, request)
        if (reserved.order.messageId && reserved.order.status === 'sent') return sentReuseResult(reserved.order, true)
        if (reserved.order.status === 'sending') {
          return {
            action: 'reuse', ok: false, code: 'SEND_UNCONFIRMED', status: 'sending',
            orderId, childId: reserved.order.childId,
            reason: '该单在另一处已被受理但回执未确认，本单未自动重发；确认后用新 orderId 重发',
          }
        }
        throw new AgentError('ORDER_CONFLICT', '预检期间复用单号已被占用，请核对原单')
      }
      order = reserved.order
    }
    const grant = plan && await ensureWorkGrant({ ctx, exec, plan, work, parentId, childId: targetId, signal })
    let messageId, submitted = false
    try {
      order = await ledger.patchOrder(parentId, orderId, {
        workId: workId ?? null, name, label: name,
        write: request.write,
        taskId: request.taskId ?? null, assign: request.assign ?? null,
        graphId: taskInfo?.graphId ?? null,
      })
      recheckPolicies(ctx, exec)
      verifyGrant(work, targetId, plan, grant)
      signal?.throwIfAborted?.()
      await ledger.patchOrder(parentId, orderId, {
        status: 'sending', attempts: (order.attempts ?? 0) + 1, attemptStartedAt: clock(),
        errorCode: null, lastError: null,
      })
      recheckPolicies(ctx, exec)
      verifyGrant(work, targetId, plan, grant)
      submitted = true
      messageId = await subagents.sendMessage(parent, targetId, [{ type: 'text', text: prepared }], { signal })
    } catch (error) {
      const rawCode = typeof error?.code === 'string' && error.code ? error.code : undefined
      const code = rawCode ?? (error?.name === 'AbortError' || signal?.aborted ? 'ABORTED' : 'SEND_FAILED')
      const message = error?.message || String(error)
      // A coded timeout is not proof of non-delivery. Only a pre-delivery refusal is retryable.
      const uncertain = submitted && (!['NOT_RESUMABLE', 'NOT_CONTINUABLE', 'UNAUTHORIZED'].includes(rawCode) || error?.name === 'AbortError' || signal?.aborted === true)
      if (uncertain) {
        await ledger.patchOrder(parentId, orderId, { status: 'sending', errorCode: code, lastError: message })
        return {
          action: 'reuse', ok: false, code: 'SEND_UNCONFIRMED', status: 'sending',
          orderId, childId: targetId, reason: '发送结果未确认，本单未自动重发；确认后用新 orderId 重发',
        }
      }
      // 明确未受理：只回滚本次新授/升级的权限（不误撤已有权限）；不确定路径已在上面返回、不回滚。
      let rollback = 'skipped'
      if (grant?.grantedNow) {
        rollback = await rollbackWorkGrant({ work, parentId, workId, childId: targetId, previous: grant.previous })
      }
      await ledger.patchOrder(parentId, orderId, {
        status: 'failed', errorCode: code, lastError: message, rollback, rollbackFailed: rollback === 'failed',
      })
      const reason = message + (rollback === 'failed' ? '；本次新授的工作空间权限回滚失败，请所有者手动核对' : '')
      throw attachOrderMeta(new AgentError(code, reason), { orderId, childId: targetId })
    }
    if (typeof messageId !== 'string' || !messageId) {
      await ledger.patchOrder(parentId, orderId, { status: 'sending', errorCode: 'SEND_UNCONFIRMED', lastError: '宿主未返回 messageId' })
      return {
        action: 'reuse', ok: false, code: 'SEND_UNCONFIRMED', status: 'sending',
        orderId, childId: targetId, reason: '宿主未返回消息回执，本单未自动重发；确认后用新 orderId 重发',
      }
    }
    const patched = await ledger.patchOrder(parentId, orderId, {
      status: 'sent', messageId, name, ...(workId ? { workId } : {}),
    })
    return sentReuseResult(patched, false)
  })
}

// ---------- 名单 ----------

async function handleList(args, exec, deps) {
  const { ctx, ledger } = deps
  const parent = requireParentAgent(exec)
  await assertNativeToolAllowed({ ctx, exec, name: 'list_agents', args: {} })
  const parentId = sessionIdOf(parent)
  const signal = exec?.signal ?? new AbortController().signal
  const subagents = requireSubagents(ctx, ['rootOf', 'listDescendants', 'capacityOf'])
  const root = subagents.rootOf(parent)
  const rootId = root.id ?? sessionIdOf(root)
  const entries = await subagents.listDescendants(rootId, signal)
  const capacity = subagents.capacityOf(parent)
  const orders = await ledger.listOrders(parentId)
  const latestByChild = new Map()
  for (const order of orders) {
    if (order.kind === 'create' && order.childId) latestByChild.set(order.childId, order)
  }
  const agents = getService(ctx, 'agents')
  const statusOf = (id) => agents?.get?.(id)?.status === 'running' ? 'running' : 'inactive'
  const rows = [{ id: rootId, name: 'lead', status: statusOf(rootId), root: true, description: 'root agent' }]
  for (const entry of entries) {
    if (entry.kind === 'diagnostic') {
      rows.push({ id: entry.id, name: entry.path ?? entry.id, status: entry.reason })
      continue
    }
    if (entry.mode !== 'continuable') continue
    const row = {
      id: entry.id, name: entry.path ?? entry.name ?? entry.id, status: statusOf(entry.id),
      ...(entry.label === undefined ? {} : { description: entry.label }),
    }
    const order = latestByChild.get(entry.id)
    if (order) {
      if (order.workId) { row.workId = order.workId; row.write = order.write === true }
      if (order.taskId) { row.taskId = order.taskId; row.assign = order.assign }
      row.orderId = order.orderId
    }
    rows.push(row)
  }
  const pendingOrders = orders
    .filter(order => ['reserved', 'bound', 'bind_failed', 'starting', 'sending', 'failed'].includes(order.status))
    .slice(-20)
    .map(order => ({
      orderId: order.orderId, kind: order.kind, status: order.status, childId: order.childId,
      ...(order.label === undefined ? {} : { label: order.label }),
      ...(order.workId ? { workId: order.workId } : {}),
      ...(order.write === true || order.write === false ? { write: order.write } : {}),
      ...(order.taskId ? { taskId: order.taskId, assign: order.assign } : {}),
      updatedAt: order.updatedAt,
    }))
  return {
    action: 'list', ok: true, running: capacity.running, limit: capacity.limit, agents: rows,
    ...(pendingOrders.length ? { orders: pendingOrders } : {}),
  }
}

// ---------- 模型查询 ----------

async function handleModels(args, exec, deps) {
  const { ctx } = deps
  const parent = requireParentAgent(exec)
  const provider = args.provider === '' ? undefined : args.provider
  const model = args.model === '' ? undefined : args.model
  if (provider !== undefined && typeof provider !== 'string') throw new AgentError('INVALID_ARGS', 'provider 必须是字符串')
  if (model !== undefined && typeof model !== 'string') throw new AgentError('INVALID_ARGS', 'model 必须是字符串')
  if (model !== undefined && provider === undefined) throw new AgentError('INVALID_ARGS', 'model 查询需要同时提供 provider')
  await assertNativeToolAllowed({
    ctx, exec, name: 'list_subagent_models',
    args: { ...(provider === undefined ? {} : { provider }), ...(model === undefined ? {} : { model }) },
  })
  return await queryModels({ ctx, parent, provider, model, signal: exec?.signal ?? new AbortController().signal })
}

// ---------- 输出形状与渲染 ----------

const str = () => ({ type: 'string' })
const bool = () => ({ type: 'boolean' })
const num = () => ({ type: 'number' })
const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) })
const agentRow = object({
  id: str(), name: str(), status: str(), description: str(), root: bool(),
  workId: str(), write: bool(), taskId: str(), assign: str(), orderId: str(),
}, ['name', 'status'])
const orderRow = object({
  orderId: str(), kind: str(), status: str(), childId: str(), label: str(),
  workId: str(), write: bool(), taskId: str(), assign: str(), updatedAt: num(),
}, ['orderId', 'kind', 'status'])
const providerRow = object({ id: str(), name: str() }, ['id', 'name'])
const modelRow = object({ id: str(), name: str(), description: str() }, ['id', 'name'])
const effortRow = object({ id: str(), name: str(), description: str(), default: bool() }, ['id', 'name'])
const modelInfoRow = object({ id: str(), name: str(), description: str(), efforts: { type: 'array', items: effortRow } }, ['id', 'name'])

export const AGENT_OUTPUT_SCHEMA = object({
  action: str(), ok: bool(), code: str(), reason: str(), note: str(),
  orderId: str(), status: str(), childId: str(), name: str(), label: str(),
  reused: bool(), reconciled: bool(), messageId: str(),
  workId: str(), write: bool(), taskId: str(), assign: str(),
  provider: str(), model: str(), reasoningEffort: str(),
  running: num(), limit: num(),
  agents: { type: 'array', items: agentRow },
  orders: { type: 'array', items: orderRow },
  providers: { type: 'array', items: providerRow },
  models: { type: 'array', items: modelRow },
  modelInfo: modelInfoRow,
}, ['ok'])

function renderAgent(args, value) {
  const action = value?.action || args?.action || '?'
  if (!value || value.ok !== true) {
    const code = value?.code || 'ERROR'
    const reason = value?.reason ? ` — ${value.reason}` : ''
    return [{ type: 'text', text: `mnemos_agent ${action} 失败：${code}${reason}` }]
  }
  if (action === 'create') {
    const lines = []
    if (value.status === 'started') {
      lines.push((value.reused ? '子代理已存在，本单未重派：' : '已启动子代理：') + (value.name || value.childId))
    } else {
      lines.push('子代理启动结果未定，本单未重派：' + (value.name || value.childId))
    }
    lines.push(`childId=${value.childId}；单号=${value.orderId}`)
    if (value.workId) lines.push(`工作空间=${value.workId}${value.write === false ? '（只读）' : '（可写）'}`)
    if (value.taskId) lines.push(`正式分工=${value.taskId}/${value.assign}`)
    if (value.provider || value.model) lines.push(`模型=${value.provider || '?'}/${value.model || '?'}${value.reasoningEffort ? ' · ' + value.reasoningEffort : ''}`)
    if (value.note) lines.push(value.note)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (action === 'reuse') {
    return [{ type: 'text', text: `已向子代理 ${value.name || value.childId} 发送后续派工（messageId=${value.messageId || '?'}；单号=${value.orderId}）` }]
  }
  if (action === 'list') {
    const lines = [`子代理容量：running=${value.running}, limit=${value.limit}`]
    for (const agent of value.agents || []) {
      let line = `${agent.name}${agent.root ? '（根）' : ''} [${agent.status}]`
      if (agent.id) line += ` · ${agent.id}`
      if (agent.workId) line += ` · 工作 ${agent.workId}${agent.write === false ? '（只读）' : '（可写）'}`
      if (agent.taskId) line += ` · 分工 ${agent.taskId}/${agent.assign}`
      if (agent.description && !agent.root) line += ` — ${agent.description}`
      lines.push(line)
    }
    for (const order of value.orders || []) {
      lines.push(`待决单 ${order.orderId}［${order.status}］${order.kind} ${order.childId || ''}${order.label ? ' · ' + order.label : ''}`)
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (action === 'models') {
    if (value.providers) {
      const text = value.providers.length
        ? '可用模型供应商：\n' + value.providers.map(p => `${p.id} — ${p.name}`).join('\n')
        : '没有可用的模型供应商'
      return [{ type: 'text', text }]
    }
    if (value.models) {
      const lines = [`供应商 ${value.provider} 的可用模型：`]
      if (value.models.length === 0) lines.push('（无）')
      for (const model of value.models) lines.push(`${value.provider}/${model.id} — ${model.name}${model.description ? ': ' + model.description : ''}`)
      return [{ type: 'text', text: lines.join('\n') }]
    }
    if (value.modelInfo) {
      const info = value.modelInfo
      const lines = [`${value.provider}/${info.id} — ${info.name}${info.description ? ': ' + info.description : ''}`]
      const efforts = info.efforts || []
      if (efforts.length === 0) lines.push('思考强度：（未声明）')
      else {
        lines.push('思考强度：')
        for (const effort of efforts) {
          lines.push(`${effort.id}${effort.default ? ' (default)' : ''} — ${effort.name}${effort.description ? ': ' + effort.description : ''}`)
        }
      }
      return [{ type: 'text', text: lines.join('\n') }]
    }
    return [{ type: 'text', text: '（无模型信息）' }]
  }
  return [{ type: 'text', text: JSON.stringify(value) }]
}

// ---------- 工具定义 ----------

export function createWorkAgent({ ctx, store, work, now = Date.now, providerName = 'spawn' } = {}) {
  if (typeof now !== 'function') throw new TypeError('createWorkAgent: now must be a function')
  installToolPolicy(ctx)
  const clock = () => now()
  let ledger
  const getLedger = () => {
    if (ledger) return ledger
    if (typeof store?.dataFile !== 'string' || !store.dataFile) {
      throw new AgentError('LEDGER_PATH_UNAVAILABLE', '记忆库缺少 dataFile 路径，无法建立派工台账；拒绝派工')
    }
    ledger = createAgentLedger({
      dataFile: store.dataFile, now: clock,
      onWarn: (msg) => { try { ctx?.logger?.warn?.(msg) } catch {} },
    })
    return ledger
  }
  const deps = { ctx, store, work, clock, providerName, get ledger() { return getLedger() } }
  const params = {
    action: { type: 'string', enum: ['create', 'reuse', 'list', 'models'] },
    orderId: { type: 'string', description: '父会话内唯一，同单只用原参' },
    description: { type: 'string', description: 'create 短标签' },
    name: { type: 'string', description: '小写字母开头，限 a-z 0-9 -，≤32，非 lead' },
    prompt: { type: 'string' },
    target: { type: 'string', description: 'reuse 的子代理 ID 或路径' },
    workId: { type: 'string', description: 'create 默认当前，reuse 默认沿用' },
    write: { type: 'boolean', description: '默认邀请讨论；true 才授写，不撤原权' },
    retry: { type: 'boolean', description: '仅 create 未确认且已查明未启动后可显式重试' },
    taskId: { type: 'string', description: '与 assign 成对，reuse 须已绑定' },
    assign: { type: 'string' },
    provider: { type: 'string', description: '与 model 成对，仅 create 选路' },
    model: { type: 'string' },
    reasoning_effort: { type: 'string', description: '需指定模型' },
  }
  return {
    name: AGENT_TOOL_NAME,
    description: '派工 create(description,prompt) 预留 childId，先邀请和绑定再启动。reuse(target,prompt) 续派。list 核成员与待决单；models 查可选路由。未确认不自动重发。见 work.agent。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: params,
      required: ['action'],
    },
    output: { schema: AGENT_OUTPUT_SCHEMA, render: renderAgent },
    timeoutMs: 120000,
    async execute(args, exec) {
      const action = args?.action
      try {
        if (!isPlainObject(args)) return { action: undefined, ok: false, code: 'INVALID_ARGS', reason: '参数必须是对象' }
        if (Object.values(args).some(v => typeof v === 'string' && hasSecret(v))) throw new AgentError('SECRET_IN_DISPATCH', '派工输入疑含凭据，请脱敏')
        if (action === 'create') return await handleCreate(args, exec, deps)
        if (action === 'reuse') return await handleReuse(args, exec, deps)
        if (action === 'list') return await handleList(args, exec, deps)
        if (action === 'models') return await handleModels(args, exec, deps)
        return { action: action, ok: false, code: 'INVALID_ARGS', reason: 'action 只能是 create / reuse / list / models' }
      } catch (error) {
        const code = typeof error?.code === 'string' && error.code
          ? error.code
          : (error?.name === 'AbortError' ? 'ABORTED' : 'INTERNAL')
        const reason = typeof error?.message === 'string' && error.message ? error.message : String(error)
        const result = { ok: false, code, reason: redactSecrets(reason) }
        if (typeof action === 'string' && action) result.action = action
        if (typeof error?.orderId === 'string') result.orderId = error.orderId
        if (typeof error?.childId === 'string') result.childId = error.childId
        return result
      }
    },
  }
}
