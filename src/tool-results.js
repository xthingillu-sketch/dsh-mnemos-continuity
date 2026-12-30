import {diagnose} from './service-pipeline.js'
/**
 * 工具返回值的**纯构造函数**（F-15 的一半：把"实际返回什么"变成可单测的东西）。
 *
 * 为什么单独一层：index.js 顶层 import 了宿主的 `@deepseek-ai/schemastery`，
 * 纯 node 单测**import 不了**它 —— 而"声明 vs 实际是否对齐"恰恰必须被断言
 * （这正是 schema 脱节类缺陷复发 4 次却始终没被测试抓住的原因）。
 * 把构造搬到这里后：
 *   · 单测可以喂**真实**输入（真 MemoryStore 的返回值、真 heartbeat.run 的结果、
 *     以及 null —— F-15 现场就是 null）来核对形状；
 *   · index.js 的 `execute` 只剩一句 `return xxxResult(...)`，测试里有一条静态断言盯着它。
 *
 * 纪律：本文件**不 import 任何宿主依赖**，也不做 I/O。
 */

// These are instructions for the next decision, never a grant. Do not infer consent from discovery.
const stopCodes=new Set(['PERMISSION_DENIED','APPROVAL_DENIED','OPERATION_DENIED','WRITE_DISABLED','DISABLED','ACCOUNT_MISMATCH','ACCOUNT_REVOKED','ACCOUNT_EXPIRED','ACCOUNT_UNAVAILABLE','IDENTITY_UNVERIFIED','INVALID_POLICY','AUTH_REJECTED','NO_SESSION','SESSION_CHANGED','CANCELED'])
function feedback(out,{approvalAvailable=false,requested=false}={}){
  if(out.ok)return out
  const stop=message=>({...out,nextAction:'stop',canRequestOnce:false,reason:[out.reason,message].filter(Boolean).join('。')})
  if(out.code==='APPROVAL_REQUIRED'){
    if(out.failedStep||out.steps)return stop('先核对失败步骤，不重放组合')
    if(requested||!approvalAvailable)return {...out,nextAction:'stop',canRequestOnce:false,reason:'需要授权，但本次已申请或没有可用的审批入口。停止，不自动重试'}
    return {...out,nextAction:'request_once',canRequestOnce:true,reason:'仅在用户已委托该操作时，可用相同目标与参数加 requestOnce:true 申请一次；申请不等于批准'}
  }
  if(out.code==='WRITE_UNCONFIRMED'){
    let reason='写入结果未确认，先到原平台核对，勿重发'
    if(out.service==='bili'&&out.tool==='cover_probe')reason='封面可能已上传，诊断结果未确认。未上传正片或投稿，勿自动重试'
    if(out.service==='bili'&&out.tool==='publish'){
      if(out.outcome==='not_submitted')reason='本次未放行最终投稿，素材可能已上传。保留锁，先核对，勿重发'
      if(out.outcome==='rejected')reason='投稿接口返回明确拒绝。保留锁，先核对，勿重发'
    }
    return {...out,nextAction:'verify_result',canRequestOnce:false,reason}
  }
  if(stopCodes.has(out.code))return stop('停止，不重试、不绕行；requestOnce 不能替代授权')
  if(out.code==='ACCOUNT_REQUIRED')return {...out,nextAction:'select_account',canRequestOnce:false,reason:'先用 accounts 核对可用账号，明确目标后带 account 查询；不要自行换号'}
  return out
}
export function serviceResult(value,context) {
  value=diagnose(value)
  const out = { ok: value.ok === true }
  for (const key of ['code','service','tool','reason','nextAction','steps','failedStep','outcome','checkpoint','statsWarning','originService','originTool','version','source','items','nextOffset','result','identity']) {
    if (Object.hasOwn(value, key)) out[key] = value[key]
  }
  return feedback(out,context)
}

/** 把一条记忆记录投影成回执用的紧凑形状（index.js 里原来叫 summarize）。 */
export function summarize(rec) {
  const out = {
    id: rec.id,
    summary: rec.summary,
    tags: rec.tags,
    layer: rec.layer,
    salience: rec.salience,
  }
  // ★ F-5：只有**真的发生**时才带上这两个字段（省略即"不适用"）。
  //   dormantUnscoped=true 表示 source=dormant 但当时没有 sessionId →
  //   降权**没有发生**，回执必须明说，不许照旧回一句"已写入"。
  if (rec.dormantUnscoped) out.dormantUnscoped = true
  if (rec.scope) out.scope = rec.scope
  // V6-29：自传体类目/身份状态；普通记忆不写这两个字段。
  if (rec.source === 'autobiography') {
    if (rec.category) out.category = rec.category
    if (rec.identityStatus) out.identityStatus = rec.identityStatus
    if (rec.occurredAt) out.occurredAt = rec.occurredAt
    // ★ 写入即校验：自传体必须让调用方当场知道"会不会被注入"
    //   （以前只有 identityStatus，candidate 也可能被误读成"写好了"）。
    if (rec.inject) out.inject = rec.inject
  }
  return out
}

/**
 * mnemos_remember 的回执形状。
 * @param {object} rec store.remember 的记录
 * @param {{superseded?: any[], possibleSupersedes?: any[]}} [extra] 由调用方决定的策略输入
 */
export function rememberResult(rec, extra = {}) {
  const out = summarize(rec)
  if (extra.superseded) out.superseded = extra.superseded
  if (extra.possibleSupersedes && extra.possibleSupersedes.length) {
    out.possibleSupersedes = extra.possibleSupersedes
  }
  return out
}

/** Only the coordinator may confirm a save or disclose a pending memory ID. */
export function rememberAttachmentResult(result) {
  if (result.ok === true) {
    return {
      ok: true, id: result.id, summary: result.summary, memoryId: result.memoryId, attachmentPending: false,
      attachment: projectOwnDefined(result.attachment, [
        'ok', 'pointerId', 'opId', 'rev', 'targetId', 'previousTarget', 'key', 'keyRev', 'seq', 'replyTo',
      ]),
    }
  }
  if (result.attachmentPending === true) {
    return { ok: false, code: result.code, attachmentPending: true, memoryId: result.memoryId, memorySaved: result.memorySaved }
  }
  return { ok: false, code: result.code, attachmentPending: false }
}

/** mnemos_recall：数组（两段式第一段）。非数组一律折成空数组 —— 形状必须可判定。 */
export function recallResult(list) {
  return Array.isArray(list) ? list : []
}

/** Keep the historical truth flag separate from the result of assessing supplied evidence. */
export function validateResult(validated, summary, assessment = {}) {
  const out = { validated: validated === true, summary: String(summary ?? '') }
  for (const key of ['status', 'verdict', 'code']) if (typeof assessment[key] === 'string') out[key] = assessment[key]
  return out
}

/** Proposal creation and successful application are separate outcomes. */
export function curationResult(v) {
  const x = v && typeof v === 'object' ? v : {}
  const out = { ok: x.ok === true }
  if (typeof x.code === 'string') out.code = x.code
  if (typeof x.action === 'string') out.action = x.action
  if (typeof x.proposalId === 'string') out.proposalId = x.proposalId
  if (typeof x.summary === 'string') out.summary = x.summary
  if (typeof x.reason === 'string') out.reason = x.reason
  if (x.applied === true || x.applied === false) out.applied = x.applied
  if (typeof x.revisionId === 'string') out.revisionId = x.revisionId
  return out
}

/** mnemos_constitution：字符串（未初始化时空串 → 由 self-text 的警告负责可见性）。 */
export function constitutionResult(text) {
  return typeof text === 'string' ? text : ''
}

/** mnemos_delete：只回摘要列表（原来就是 `deleted ? map(summary) : []`）。 */
export function deleteResult(deleted) {
  return { deleted: deleted ? deleted.map((d) => d.summary) : [] }
}

/** mnemos_deprecate：按 ok 分成两摞（`already` 保留，回执要说明"此前已作废"）。 */
export function deprecateResult(done) {
  const list = Array.isArray(done) ? done : []
  return { deprecated: list.filter((d) => d.ok), failed: list.filter((d) => !d.ok) }
}

/** mnemos_dormant：同型 + `unmarked` 如实反映"这次是撤销还是标记"。 */
export function dormantResult(done, unmarked = false) {
  const list = Array.isArray(done) ? done : []
  return { marked: list.filter((d) => d.ok), failed: list.filter((d) => !d.ok), unmarked: !!unmarked }
}

/**
 * mnemos_open：**永不返回 null**（F-15 现场之一）。
 * `store.open(id)` 查不到就返回 null，而声明是 `{type:'object'}` → 宿主报
 * "value must be an object"。改成 `{found:false}`：形状永远可判定，渲染据此回一句"未找到"。
 */
export function openResult(rec, resolution) {
  if (!rec || typeof rec !== 'object') return { found: false }
  const value = { found: true, ...rec }
  if (resolution) {
    const { pointerId, rev, mode, targetId, key, keyRev, seq } = resolution
    value.resolution = { pointerId, rev, mode, targetId }
    if (key !== undefined) value.resolution.key = key
    if (keyRev !== undefined) value.resolution.keyRev = keyRev
    if (seq !== undefined) value.resolution.seq = seq
  }
  return value
}

export function pointerOpenFailureResult(code, currentRev, currentKeyRev) {
  const value = { found: false, code: typeof code === 'string' ? code : 'STORE_UNAVAILABLE' }
  if (code !== 'UNAVAILABLE') {
    if (Number.isSafeInteger(currentRev) && currentRev > 0) value.currentRev = currentRev
    if (Number.isSafeInteger(currentKeyRev) && currentKeyRev >= 0) value.currentKeyRev = currentKeyRev
  }
  return value
}

export function pointerFailureResult(code, currentRev, currentKeyRev) {
  const { found, ...failure } = pointerOpenFailureResult(code, currentRev, currentKeyRev)
  return { ok: false, ...failure }
}

function projectOwnDefined(value, keys) {
  const out = {}
  for (const key of keys) if (Object.hasOwn(value, key) && value[key] != null) out[key] = value[key]
  return out
}

function collectionPage(result) {
  const { pointerId, rev, mode, items, hasMore, truncated } = result
  const page = {
    kind: 'collection', pointerId, rev, mode, hasMore, truncated,
    items: items.map((item) => projectOwnDefined(item, item.code
      ? ['key', 'keyRev', 'rev', 'code']
      : ['key', 'keyRev', 'rev', 'targetId', 'source', 'summary'])),
  }
  if (hasMore && result.nextCursor !== undefined) page.nextCursor = result.nextCursor
  return page
}

export function pointerCollectionOpenResult(result) {
  return { found: true, ...collectionPage(result) }
}

function taskLogPage(result) {
  const { pointerId, rev, throughSeq, closed, mode, items, hasMore, truncated } = result
  const visible = ['seq', 'rev', 'actorSessionId', 'time', 'replyTo']
  const page = {
    kind: 'collection', type: 'log', pointerId, rev, throughSeq, closed, mode, hasMore, truncated,
    items: items.map((item) => projectOwnDefined(item, item.code
      ? [...visible, 'code']
      : [...visible, 'targetId', 'source', 'summary'])),
  }
  if (hasMore && result.nextCursor !== undefined) page.nextCursor = result.nextCursor
  return page
}

export function taskLogCollectionOpenResult(result) {
  return { found: true, ...taskLogPage(result) }
}

export function taskLogResult(result) {
  if (result?.ok !== true) return pointerFailureResult(result?.code, result?.currentRev)
  if (result.kind === 'collection') return { ok: true, ...taskLogPage(result) }
  return { ok: true, ...projectOwnDefined(result, [
    'pointerId', 'rev', 'throughSeq', 'closed', 'seq', 'targetId', 'opId', 'type', 'replyTo',
  ]) }
}

export function pointerResult(result) {
  if (result?.ok !== true) return pointerFailureResult(result?.code, result?.currentRev, result?.currentKeyRev)
  if (result.kind === 'collection') return { ok: true, ...collectionPage(result) }
  const value = { ok: true, ...projectOwnDefined(result, ['pointerId', 'rev', 'targetId', 'previousTarget', 'opId', 'type', 'key', 'keyRev']) }
  if (result.items !== undefined) value.items = result.items.map((item) => projectOwnDefined(item, [
    'rev', 'action', 'time', 'actorSessionId', 'opId', 'reason', 'targetId', 'code', 'key', 'keyRev',
  ]))
  return value
}

/**
 * mnemos_consolidate：**永不返回 null**（F-15 的直接病灶）。
 *
 * ★ 顺带修掉一个真 bug：回执原来用 `value.scope === '__unassigned__' || !value.sessionId`
 *   判"未作用域化"，而旧 `summarize()` 里**根本没有 sessionId** → `!undefined` 恒为真 →
 *   **有会话的归档也会被说成"当前会话没有 id"**。判定搬到构造函数（这里能看见 rec 的全部字段），
 *   产出显式的 `unscoped` 布尔，渲染只读它。
 */
export function consolidateResult(rec, report = null) {
  // ★ 归档闸门（2026-10-17）：受保护记录不参与归档，回执必须说清"有几条被留下"，
  //   否则"没有可归档的短时记忆"会被误读成"真的没有记录"。
  const kept = report && Number.isFinite(report.protected) ? report.protected : 0
  const protectedField = kept > 0 ? { protected: kept } : {}
  if (!rec || typeof rec !== 'object') return { archived: false, unscoped: false, ...protectedField }
  const out = { archived: true, ...summarize(rec) }
  out.unscoped = rec.scope === '__unassigned__' || !rec.sessionId
  return { ...out, ...protectedField }
}

/** mnemos_heartbeat：取 heartbeat.run 的 {ranAt, refresh, results}；非对象一律折成合法空形状。 */
export function heartbeatResult(run) {
  const r = run && typeof run === 'object' ? run : {}
  const out = {
    ranAt: Number.isFinite(r.ranAt) ? r.ranAt : Date.now(),
    results: Array.isArray(r.results) ? r.results : [],
  }
  if (typeof r.skipped === 'boolean') out.skipped = r.skipped
  if (typeof r.reason === 'string') out.reason = r.reason
  // ★ V6-01：心跳先刷新的回执（缺省不写，保持旧形状对老调用方兼容）
  if (r.refresh && typeof r.refresh === 'object') {
    const f = r.refresh
    out.refresh = {
      ok: f.ok !== false,
      refreshed: !!f.refreshed,
      added: Number.isFinite(f.added) ? f.added : 0,
      tombstoned: Number.isFinite(f.tombstoned) ? f.tombstoned : 0,
      total: Number.isFinite(f.total) ? f.total : 0,
    }
    if (typeof f.error === 'string') out.refresh.error = f.error
  }
  return out
}

/** mnemos_maintenance_list：数组。 */
export function maintenanceListResult(list) {
  return Array.isArray(list) ? list : []
}

/** mnemos_heartbeat_toggle：只回一个布尔。 */
export function toggleResult(enabled) {
  return { enabled: !!enabled }
}

/**
 * mnemos_propose_skill：真正的构造函数是 skill-review.js 的 `createSkill`
 * （它自己已有 omitNulls 与 100~103 节的断言）。这里只做**最后一道兜底**：
 * null/undefined 到宿主那里就是 "value must be an object"，所以折成一个形状合法的拒绝回执。
 */
export function proposeSkillResult(r) {
  if (r && typeof r === 'object' && !Array.isArray(r)) return r
  return { ok: false, verdict: 'rejected', reason: '内部错误：技能提议没有返回结果对象' }
}

/* ───────── 任务图（多 agent 协作，2026-10-17）：三个形状固定的构造函数 ─────────
 *
 * 共同纪律：**成功与拒绝形状同构** —— 拒绝时只有 `{ok:false, reason}`，绝不返回 null，
 * 也绝不把 reason 之外的字段泄漏出去（F-15 的老病灶就是不存在的形状）。
 */

/** mnemos_task_open：开图回执。 */
export function taskOpenResult(r) {
  const v = r && typeof r === 'object' ? r : {}
  const out = { ok: v.ok === true }
  if (typeof v.reason === 'string') out.reason = v.reason
  if (typeof v.taskId === 'string') out.taskId = v.taskId
  if (typeof v.graphId === 'string') out.graphId = v.graphId
  if (typeof v.ownerSession === 'string') out.ownerSession = v.ownerSession
  if (Array.isArray(v.assignments)) out.assignments = v.assignments.filter((x) => typeof x === 'string')
  if (Array.isArray(v.links)) out.links = v.links.filter((x) => typeof x === 'string')
  if (v.linkTruncated === true) out.linkTruncated = true
  if (v.review && typeof v.review === 'object') {
    out.review = {
      planStatus: typeof v.review.planStatus === 'string' ? v.review.planStatus : '',
      gates: Array.isArray(v.review.gates) ? v.review.gates.filter((x) => typeof x === 'string') : [],
    }
  }
  return out
}

/** mnemos_task_gate：评审闸门回执。 */
export function taskGateResult(r) {
  const v = r && typeof r === 'object' ? r : {}
  const out = { ok: v.ok === true }
  if (typeof v.reason === 'string') out.reason = v.reason
  if (typeof v.taskId === 'string') out.taskId = v.taskId
  if (typeof v.action === 'string') out.action = v.action
  if (typeof v.planStatus === 'string') out.planStatus = v.planStatus
  if (typeof v.gateId === 'string') out.gateId = v.gateId
  if (typeof v.gateStatus === 'string') out.gateStatus = v.gateStatus
  if (typeof v.verdict === 'string') out.verdict = v.verdict
  if (Number.isFinite(v.reworkCount)) out.reworkCount = v.reworkCount
  if (v.already === true) out.already = true
  if (Array.isArray(v.blockedGates)) {
    out.blockedGates = v.blockedGates
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        id: typeof x.id === 'string' ? x.id : '',
        stage: typeof x.stage === 'string' ? x.stage : '',
        status: typeof x.status === 'string' ? x.status : '',
      }))
  }
  return out
}

/** mnemos_task_update：把回执填进图后的回执。 */
export function taskHandoffResult(value) {
  const out = { ok: value?.ok === true }
  for (const key of ['reason', 'taskId', 'assign', 'handoffId', 'childGraphId']) {
    if (typeof value?.[key] === 'string') out[key] = value[key]
  }
  return out
}

export function taskUpdateResult(r) {
  const v = r && typeof r === 'object' ? r : {}
  const out = { ok: v.ok === true }
  if (typeof v.reason === 'string') out.reason = v.reason
  if (typeof v.taskId === 'string') out.taskId = v.taskId
  if (typeof v.assign === 'string') out.assign = v.assign
  if (typeof v.status === 'string') out.status = v.status
  if (typeof v.handoffId === 'string') out.handoffId = v.handoffId
  if (Number.isFinite(v.graphVersion)) out.graphVersion = v.graphVersion
  return out
}

/** mnemos_task_close：收尾回执（含未完成清单与"丢弃了哪些临时中间结果"）。 */
export function taskCloseResult(r) {
  const v = r && typeof r === 'object' ? r : {}
  const out = { ok: v.ok === true }
  if (typeof v.reason === 'string') out.reason = v.reason
  if (typeof v.code === 'string') out.code = v.code
  if (out.ok && v.discussion?.closed === true) {
    out.discussion = projectOwnDefined(v.discussion, ['id', 'pointerId', 'rev', 'throughSeq', 'closed'])
  }
  if (typeof v.taskId === 'string') out.taskId = v.taskId
  if (typeof v.graphId === 'string') out.graphId = v.graphId
  if (typeof v.longTermId === 'string') out.longTermId = v.longTermId
  if (Array.isArray(v.rolled)) {
    out.rolled = v.rolled
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        assign: typeof x.assign === 'string' ? x.assign : '',
        status: typeof x.status === 'string' ? x.status : '',
        ...(typeof x.handoffId === 'string' ? { handoffId: x.handoffId } : {}),
        ...(typeof x.note === 'string' && x.note ? { note: x.note } : {}),
      }))
  }
  if (Array.isArray(v.missing)) {
    out.missing = v.missing
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        id: typeof x.id === 'string' ? x.id : '',
        task: typeof x.task === 'string' ? x.task : '',
        status: typeof x.status === 'string' ? x.status : '',
      }))
  }
  // ★ V6-07：历史遗留（有 handoff 但缺 assign 标签）—— 收尾时如实列出，不阻断
  if (Array.isArray(v.unlabeledHandoffs)) {
    out.unlabeledHandoffs = v.unlabeledHandoffs
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        id: typeof x.id === 'string' ? x.id : '',
        handoffId: typeof x.handoffId === 'string' ? x.handoffId : '',
      }))
  }
  if (v.discarded && typeof v.discarded === 'object') {
    out.discarded = {
      count: Number.isFinite(v.discarded.count) ? v.discarded.count : 0,
      items: Array.isArray(v.discarded.items)
        ? v.discarded.items
            .filter((x) => x && typeof x === 'object')
            .map((x) => ({
              id: typeof x.id === 'string' ? x.id : '',
              summary: typeof x.summary === 'string' ? x.summary : '',
            }))
        : [],
    }
  }
  if (Number.isFinite(v.keptScratch)) out.keptScratch = v.keptScratch
  if (Number.isFinite(v.doneCount)) out.doneCount = v.doneCount
  if (Number.isFinite(v.usesCount)) out.usesCount = v.usesCount
  if (Number.isFinite(v.linksCount)) out.linksCount = v.linksCount
  if (v.review && typeof v.review === 'object') {
    out.review = {
      planStatus: typeof v.review.planStatus === 'string' ? v.review.planStatus : '',
      gates: Array.isArray(v.review.gates)
        ? v.review.gates.filter((x) => x && typeof x === 'object').map((x) => ({
            id: typeof x.id === 'string' ? x.id : '',
            status: typeof x.status === 'string' ? x.status : '',
            ...(typeof x.verdict === 'string' ? { verdict: x.verdict } : {}),
            ...(Number.isFinite(x.reworkCount) ? { reworkCount: x.reworkCount } : {}),
          }))
        : [],
    }
  }
  if (v.abandoned === true) out.abandoned = true
  if (Array.isArray(v.blockedGates)) {
    out.blockedGates = v.blockedGates
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        id: typeof x.id === 'string' ? x.id : '',
        stage: typeof x.stage === 'string' ? x.stage : '',
        status: typeof x.status === 'string' ? x.status : '',
      }))
  }
  return out
}

/** mnemos_task_done：追加里程碑回执。 */
export function taskDoneResult(r) {
  const v = r && typeof r === 'object' ? r : {}
  const out = { ok: v.ok === true }
  if (typeof v.reason === 'string') out.reason = v.reason
  if (typeof v.taskId === 'string') out.taskId = v.taskId
  if (Number.isFinite(v.doneCount)) out.doneCount = v.doneCount
  if (typeof v.truncated === 'boolean') out.truncated = v.truncated
  return out
}

/** mnemos_task_cite：登记依赖回执。 */
export function taskCiteResult(r) {
  const v = r && typeof r === 'object' ? r : {}
  const out = { ok: v.ok === true }
  if (typeof v.reason === 'string') out.reason = v.reason
  if (typeof v.taskId === 'string') out.taskId = v.taskId
  if (Number.isFinite(v.added)) out.added = v.added
  if (Number.isFinite(v.skipped)) out.skipped = v.skipped
  if (Number.isFinite(v.usesCount)) out.usesCount = v.usesCount
  if (typeof v.truncated === 'boolean') out.truncated = v.truncated
  return out
}
