/**
 * dsh-mnemos 记忆存储（纯逻辑，无 DSH 依赖，可独立测试）。
 * 记忆是外部存储，不是上下文。
 */
import { randomUUID } from 'node:crypto'
import { lstatSync, promises as fs, statSync } from 'node:fs'
import path from 'node:path'
import { findSecrets, describeHits } from './secret-patterns.js'
import { defaultDataFile } from './paths.js'
import { searchMemories, searchAssociative, collectAssociativeSentences } from './fansearch.js'
import { PointerStore } from './pointer-store.js'
import {
  taskEvidenceRef, makeTaskEvidence, taskEvidenceState, evidenceTargetVersion, taskEvidenceKey, taskFixedTargetIds,
} from './pointer-evidence.js'
import {
  acquireLock, assertLockHeld, releaseLock, mergeMemories, atomicWriteFile,
  readTombstones, mergeTombstones, capTombstones, writeTombstones,
  tombstonePathFor, lockPathFor, MAX_TOMBSTONES,
  DEFAULT_STALE_MS, DEFAULT_RETRIES, DEFAULT_BACKOFF_MS,
} from './store-lock.js'

export const SALIENCE_WEIGHT = { low: 1, normal: 2, high: 3 }

/** "会话存档型巨物"的体积阈值（detail 字符数 / tags 个数）——见 isArchiveLike 的注释。 */
const ARCHIVE_LIKE_DETAIL_CHARS = 20000
const ARCHIVE_LIKE_TAGS = 200
export const LAYERS = ['short', 'hot', 'cold', 'permanent']
export const SOURCES = ['internal', 'external', 'deprecated', 'dormant', 'validation', 'autobiography']
export const SALIENCES = ['low', 'normal', 'high']

const evidenceFailure = code => ({ ok: false, reason: `固定证据不可用：${code}` })
const hasEvidenceInput = input => Object.hasOwn(input || {}, 'evidence') || Object.hasOwn(input || {}, 'evidenceSource')
const discussionFailure = (code = 'STORE_UNAVAILABLE') => ({ ok: false, code, reason: `讨论区封写或归档未确认：${code}` })
const memoryBusy = () => Object.assign(new Error('MEMORY_BUSY: memory has an active writer'), { code: 'MEMORY_BUSY' })
const attachmentError = code => Object.assign(new Error(code), { code })

/* ───────── V6-29：自传体五类 / 身份两段（草案落地的第一切片） ───────── */

export const AUTOBIOGRAPHY_CATEGORIES = ['identity', 'decision', 'experience', 'event', 'other']
/**
 * 身份注入预算（**质量闸门，不是成本闸门** —— 2026-11-10 用户明确）。
 *
 * 它存在的目的：防止"什么都往身份里写"（低价值条目占位、身份被稀释），
 * **不是**为了省 token —— 身份段是每轮固定的前缀，基本走缓存命中，实际增量成本很低。
 *
 * 因此使用原则：
 *   · 被挡住时，先问"这条是不是必须每轮注入"；不是 → 留在记忆里按需召回即可（更该这样）。
 *   · 是 → **不要自己硬挤**，如实上报"必须注入但进不来"，由用户决定扩容。
 *   · 800 是当时估计值，可按实际调整；调大不会破坏语义（它本来就只是防滥用）。
 */
export const DEFAULT_IDENTITY_BUDGET = 800
export const DEFAULT_RECENT_DECISION_COUNT = 3
export const DEFAULT_IMPORTANT_EXPERIENCE_COUNT = 5

/**
 * 身份区两层预算（2026-11-16 用户定）：**自我画像 / 行为约束各自独立预算，互不侵占**。
 *
 * 背景：原来身份只有**一个** 800 字池子，画像与约束同池竞争 —— 写一条画像就挤掉一条
 * 约束，反之亦然，而且被挤掉时不报是哪一层不够。现在拆成两池：
 *   · portrait（自我画像）：整段描述"我是什么样的存在"，用 tag identity-portrait 标记
 *   · rule（行为约束）：一条条的动作/纪律，用 tag identity-rule 或**缺省**归入
 * 能力指针（identity-pointer）不占任何池子。
 *
 * 超限语义：写不进对应池时，回执必须指明**是哪一层**不够，且该层的预算可**单独**扩容
 * （identityPortraitBudget / identityRuleBudget 两个配置项互不影响）。
 */
export const DEFAULT_IDENTITY_PORTRAIT_BUDGET = 600
export const DEFAULT_IDENTITY_RULE_BUDGET = 600
export const IDENTITY_KIND_PORTRAIT = 'portrait'
export const IDENTITY_KIND_RULE = 'rule'
export const IDENTITY_KIND_TAG = {
  [IDENTITY_KIND_PORTRAIT]: 'identity-portrait',
  [IDENTITY_KIND_RULE]: 'identity-rule',
}
export const IDENTITY_KIND_LABEL = {
  [IDENTITY_KIND_PORTRAIT]: '自我画像',
  [IDENTITY_KIND_RULE]: '行为约束',
}

/**
 * 身份条目属于哪一层。缺省 = rule —— 兼容 2026-11-16 之前写入的全部身份条（它们全是约束）。
 * 指针条不参与分层（不占预算）。
 */
export function identityKindOf(m) {
  const tags = (m && m.tags) || []
  return tags.includes(IDENTITY_KIND_TAG[IDENTITY_KIND_PORTRAIT]) ? IDENTITY_KIND_PORTRAIT : IDENTITY_KIND_RULE
}

/** 某层的默认预算。 */
export function identityBudgetOf(kind, config) {
  const value = config?.[identityBudgetConfigKey(kind)]
  if (Number.isSafeInteger(value) && value > 0) return value
  return kind === IDENTITY_KIND_PORTRAIT ? DEFAULT_IDENTITY_PORTRAIT_BUDGET : DEFAULT_IDENTITY_RULE_BUDGET
}

/** 某层扩容要改的配置项名（回执里要原样报给用户）。 */
export function identityBudgetConfigKey(kind) {
  return kind === IDENTITY_KIND_PORTRAIT ? 'identityPortraitBudget' : 'identityRuleBudget'
}

/**
 * tag 匹配：兼容两种写法，且不改变系统协议 tag 的精确语义。
 * - 旧 tag: "learner"
 * - 双语 tag: "learner 学习" 视为 token ["learner","学习"]
 * - 整串输入 "learner 学习" 在 token 顺序不同时也能命中
 * 只按空白拆 token，不拆 hyphen：task-graph 不会被当成 task + graph。
 */
function tagNeedle(s) {
  return String(s ?? '').trim().toLowerCase()
}

export function splitTagTokens(tag) {
  return tagNeedle(tag).split(/\s+/).filter(Boolean)
}

export function tagMatches(storedTags, wanted) {
  if (typeof wanted === 'string' && /^(task|assign)[:=][^\s:=]+$/.test(wanted)) {
    const canonical = wanted.replace('=', ':')
    return Array.isArray(storedTags) && storedTags.some(tag => typeof tag === 'string' && tag.replace('=', ':') === canonical)
  }
  const want = tagNeedle(wanted)
  if (!want || !Array.isArray(storedTags)) return false
  const wantTokens = want.split(/\s+/).filter(Boolean)
  for (const stored of storedTags) {
    const st = tagNeedle(stored)
    if (!st) continue
    if (st === want) return true
    const tokens = st.split(/\s+/).filter(Boolean)
    if (tokens.includes(want)) return true
    if (wantTokens.length > 1 && wantTokens.every((t) => tokens.includes(t))) return true
  }
  return false
}


/**
 * 自传体主类目推断：显式 `category` 优先，否则按旧 tags 兼容。
 * 只给 source=autobiography 用；普通记忆没有类目。
 */
export function autobiographyCategoryOf(m) {
  const c = m && m.category
  if (AUTOBIOGRAPHY_CATEGORIES.includes(c)) return c
  const tags = new Set((m && m.tags) || [])
  if (tags.has('identity')) return 'identity'
  if (tags.has('decision')) return 'decision'
  if (tags.has('experience') || tags.has('ability')) return 'experience'
  if (tags.has('event')) return 'event'
  return 'other'
}

/** 是否身份候选（candidate 不注入、不召回；只给 curation 用）。 */
export function isIdentityCandidate(m) {
  return m && m.source === 'autobiography' && m.identityStatus === 'candidate'
}

/** 身份指针：只指向 other 中的详情，不占 identity 内容预算。 */
export function isIdentityPointer(m) {
  return m && m.source === 'autobiography' && autobiographyCategoryOf(m) === 'identity' &&
    (m.tags || []).includes('identity-pointer')
}

// Same checks before persistence and immediately before applying to the current store view.
export function eligibleForCuration(m, action) {
  return m.source === 'autobiography' && !m.supersededBy && autobiographyCategoryOf(m) === action &&
    m.identityStatus !== 'archived' && (action === 'identity' || m.identityStatus !== 'candidate') && !isIdentityPointer(m)
}

export function checkCurationOperations(data, records, action) {
  const bad = (code = 'CURATION_SHAPE_INVALID') => { throw new Error(code) }
  const keys = ['keep', 'remove', 'add', 'replace', 'merge']
  const object = v => v && typeof v === 'object' && !Array.isArray(v)
  const text = value => typeof value === 'string' && !!value.trim()
  if (!object(data) || data.action !== action || !keys.some(k => Object.hasOwn(data, k))) bad()
  if (Object.keys(data).some(k => k !== 'action' && !keys.includes(k))) bad()
  const allowed = new Map(records.map(m => [m.id, m]))
  const touched = new Set()
  const claim = id => {
    if (!text(id)) bad()
    if (!allowed.has(id)) bad('CURATION_REFERENCES_INVALID')
    if (allowed.get(id).identityStatus === 'candidate') bad('CURATION_CANDIDATE_TARGET')
    if (touched.has(id)) bad('CURATION_TARGET_OVERLAP')
    touched.add(id)
  }
  for (const key of keys) {
    if (!Object.hasOwn(data, key)) continue
    if (!Array.isArray(data[key])) bad()
    for (const entry of data[key]) {
      if (key === 'keep' || key === 'remove') { claim(entry); continue }
      if (!object(entry)) bad()
      if (key === 'replace') claim(entry.id)
      if (key === 'merge') {
        if (!Array.isArray(entry.from) || !entry.from.length) bad()
        entry.from.forEach(claim)
      }
      if (!text(entry.summary) || (entry.why !== undefined && !text(entry.why))) bad()
      if (entry.kind !== undefined && (action !== 'identity' || !['portrait','rule'].includes(entry.kind))) bad()
      const fields = ['summary','why','evidenceIds','kind']
      if (key === 'replace') fields.push('id')
      if (key === 'merge') fields.push('from')
      if (Object.keys(entry).some(k => !fields.includes(k))) bad()
      if (entry.evidenceIds !== undefined) {
        if (!Array.isArray(entry.evidenceIds) || !entry.evidenceIds.every(text)) bad()
        if (entry.evidenceIds.some(id => !allowed.has(id))) bad('CURATION_EVIDENCE_INVALID')
      }
    }
  }
}

/** 任务图的标签前缀（`task:<taskId>`）。**与归档闸门共用这一处**，别在别处硬编码字符串。 */
export const TASK_TAG_PREFIX = 'task:'

function taskInputHasSecrets(input) {
  const pending = [input]
  const seen = new Set()
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === 'string' && findSecrets(value).length) return true
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    for (const item of Object.values(value)) pending.push(item)
  }
  return false
}

function taskCheckpointLabel(assignment) {
  const worker = assignment.workerSessionId ? `［执行会话 ${assignment.workerSessionId} · mnemos_task_handoff］` : ''
  if (assignment.childGraphId) return worker + `［子图 ${assignment.childGraphId}］`
  return worker + (assignment.checkpointRequired ? '［需要子图］先以 checkpointOf 开图，交接附 childGraphId' : '')
}
/** 标记"这是任务图本身"的标签。 */
export const TASK_GRAPH_TAG = 'task-graph'
/** 任务图未收尾的标签。收尾时把这条记录改成 `TASK_CLOSED_TAG`（唯一写者是主模型）。 */
export const TASK_OPEN_TAG = 'open'
export const TASK_CLOSED_TAG = 'closed'
/** 收尾时写出的"任务结论"记录的标签。 */
export const TASK_RESULT_TAG = 'task-result'
/** 收尾摘要记忆的标签（与 task-result 同一份，不另写第二份正文）。 */
export const TASK_SUMMARY_TAG = 'task-summary'
/** 任务过程中的临时中间结果（`scratch`）—— 收尾时**默认丢弃**。 */
export const TASK_SCRATCH_TAG = 'scratch'
/** 打了这个标签的 scratch 才在收尾时保留（并进长期结论）。 */
export const TASK_KEEP_TAG = 'keep'
/** 超时被机制强制归档的任务（长期结论与图都会带上它）。 */
export const TASK_EXPIRED_TAG = 'expired'
/**
 * 任务图最长保留多久（**没有任何进展**才算过期）：默认 **7 天**。
 *
 * 为什么需要它：图在收尾前受归档闸门保护 —— 如果会话崩了、图没收尾，那批记录会永远不被归档
 * （也删不掉），变成"孤儿任务图"。这是引入闸门时**新产生的悬空风险**，必须有回收。
 * 为什么不短一点：用户要求"尽量给任务图留长一点"，而且正常长任务会不断 update（刷新 lastActivityAt），
 * 所以只要还在推进就不会被误收；7 天是为了回收**真正被遗忘**的图。
 */
export const DEFAULT_TASK_OPEN_MAX_MS = 7 * 24 * 3600 * 1000
/** 分工允许的完成状态。 */
export const TASK_STATUSES = ['pending', 'done', 'partial', 'blocked']

/* ───────── V6-21：任务图的"任务档案"扩展（只存元数据，正文留在记忆里） ───────── */

/** 已完成里程碑的文字上限（代码强制，防止图膨胀）。 */
export const TASK_DONE_TEXT_MAX = 80
/** 依赖项 `why` 的字数上限。 */
export const TASK_USE_WHY_MAX = 80
/** 前序图 `why` 的字数上限（必填）。 */
export const TASK_LINK_WHY_MAX = 120
/** 依赖项条数上限（结构性上限，超了直接拒绝）。 */
export const TASK_USES_MAX = 30
/** 前序图条数上限。 */
export const TASK_LINKS_MAX = 5
/** 视图里最多渲染多少条已完成里程碑。 */
export const TASK_DONE_RENDER_MAX = 20
/** 标"重要结论"的标签（图读时据此派生，不复制正文）。 */
export const TASK_CONCLUSION_TAG = 'conclusion'
/** 前序图的关系类型（具体原因放 `why`）。 */
export const TASK_LINK_RELATIONS = ['continues', 'depends', 'supersedes', 'evidence', 'related']

/* ───────── 评审闸门（review gates）：主模型规划阶段，评审只读验收 ───────── */
export const REVIEW_PLAN_STATUSES = ['proposed', 'approved', 'rejected', 'changed']
export const REVIEW_GATE_STATUSES = ['pending', 'submitted', 'passed', 'rework', 'escalated']
export const REVIEW_VERDICTS = ['pass', 'rework', 'escalate']
export const REVIEW_GATES_MAX = 12
export const REVIEW_GATE_ID_MAX = 40
export const REVIEW_GATE_TEXT_MAX = 500
export const REVIEW_EVIDENCE_MAX = 20
export const REVIEW_EVIDENCE_TEXT_MAX = 240

/** 统一裁字：折叠空白、去首尾、超长截断；回执要能看出"截过"。 */
function clipText(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= max) return { text: s, truncated: false }
  return { text: s.slice(0, max), truncated: true }
}

/**
 * 规范化评审阶段定义。空数组 = 不启用评审，返回 null。
 * 只校验结构；判据质量/是否够覆盖由评审在 approve-plan 时判断。
 */
function normalizeReviewGates(input) {
  if (input == null) return { ok: true, review: null }
  if (!Array.isArray(input)) return { ok: false, reason: 'reviewGates 必须是数组' }
  if (input.length === 0) return { ok: true, review: null }
  if (input.length > REVIEW_GATES_MAX) return { ok: false, reason: `reviewGates 最多 ${REVIEW_GATES_MAX} 个` }
  const gates = []
  const ids = new Set()
  for (const raw of input) {
    const id = String(raw?.id || '').trim()
    if (!id) return { ok: false, reason: '每个 review gate 都要有 id' }
    if (id.length > REVIEW_GATE_ID_MAX) return { ok: false, reason: `gate id 最长 ${REVIEW_GATE_ID_MAX} 字` }
    if (ids.has(id)) return { ok: false, reason: `gate id 重复：${id}` }
    ids.add(id)
    const stage = String(raw?.stage || '').trim()
    const criteria = clipText(raw?.criteria, REVIEW_GATE_TEXT_MAX)
    if (!stage) return { ok: false, reason: `gate ${id} 缺 stage` }
    if (!criteria.text) return { ok: false, reason: `gate ${id} 缺 criteria` }
    const evidence = []
    for (const e of Array.isArray(raw?.requiredEvidence) ? raw.requiredEvidence : []) {
      const t = clipText(e, REVIEW_EVIDENCE_TEXT_MAX).text
      if (t && !evidence.includes(t)) evidence.push(t)
      if (evidence.length >= REVIEW_EVIDENCE_MAX) break
    }
    gates.push({
      id,
      stage,
      criteria: criteria.text,
      criteriaTruncated: criteria.truncated,
      requiredEvidence: evidence,
      required: raw?.required !== false,
      status: 'pending',
      evidenceIds: [],
      claims: '',
      knownGaps: [],
      verdict: null,
      failedCriteria: [],
      missingEvidence: [],
      note: '',
      reworkCount: 0,
      submittedAt: null,
      reviewedAt: null,
    })
  }
  return { ok: true, review: { planStatus: 'proposed', approvedAt: null, rejectedAt: null, gates } }
}

function reviewGateLine(review, g, hasEvidence = true) {
  const status = effectiveGateStatus(review, g, hasEvidence)
  return `- ${g.id}［${status}］${g.stage}` +
    (g.required ? '' : '（可选）') +
    (g.reworkCount ? ` ×返工${g.reworkCount}` : '') +
    (g.verdict && status !== '待重审' ? ` → ${g.verdict}` : '')
}

function validReviewReport(record, reviewer, taskId) {
  return record?.source === 'internal' && !record.supersededBy && record.sessionId === reviewer &&
    tagMatches(record.tags, `${TASK_TAG_PREFIX}${taskId}`) &&
    (!record.tags.includes(TASK_SCRATCH_TAG) || record.tags.includes(TASK_KEEP_TAG))
}

function gateAuthorized(review, id) {
  return review.reviewerGateIds === undefined ||
    (Array.isArray(review.reviewerGateIds) && review.reviewerGateIds.includes(id))
}

function hasCurrentPass(review, g) {
  if (!gateAuthorized(review, g.id)) return false
  return review.planStatus === 'approved' && g.status === 'passed' && g.verdict === 'pass' &&
    Boolean(review.planVersion && review.reviewerSessionId && g.submissionId) &&
    g.reviewedPlanVersion === review.planVersion && g.reviewedBySession === review.reviewerSessionId &&
    g.reviewedSubmissionId === g.submissionId
}

function effectiveGateStatus(review, gate, hasEvidence = true) {
  if (gate.status === 'passed' && (!hasEvidence || !hasCurrentPass(review, gate))) return '待重审'
  return gate.status
}

function reviewBlockedGates(task, evidence) {
  const review = task?.review
  const gates = review?.gates
  if (!Array.isArray(gates)) return []
  return gates.filter(g => g.required).map(g => ({
    id: g.id, stage: g.stage, status: effectiveGateStatus(review, g, evidence.passed(g)),
  })).filter(g => g.status !== 'passed')
}


/** 任务依赖边的来源类型；旧边没有 kind 时从目标记忆/技能前缀推断。 */
export function taskUseKindOf(use, target = null) {
  if (use && typeof use.kind === 'string' && use.kind) return use.kind
  const id = String(use?.id || '')
  if (id.startsWith('skill:')) return 'skill'
  if (target?.source === 'autobiography') return `autobiography:${autobiographyCategoryOf(target)}`
  if (target) return 'memory'
  return 'unknown'
}

/** 任务依赖边的展示标签。 */
export function taskUseLabel(kind) {
  if (kind === 'skill' || String(kind).startsWith('skill:')) return '技能'
  if (kind === 'autobiography:identity') return '自传体·身份'
  if (kind === 'autobiography:decision') return '自传体·决策'
  if (kind === 'autobiography:experience') return '自传体·经验'
  if (kind === 'autobiography:event') return '自传体·事件'
  if (kind === 'autobiography:other') return '自传体·其他'
  if (kind === 'autobiography') return '自传体'
  if (kind === 'memory') return '记忆'
  return '未知来源'
}

/**
 * 外部信息隔离验证记录（`source=validation`）的保留窗口 —— 超出即**销毁**（双条件都要满足）。
 * 为什么要有界：这类记录受归档闸门保护、永不进长期，不销毁就会无限堆积。
 * 50 条 ≈ 按当前节奏（约 1 条/天）够看三周多；7 天保证"刚验证完的结论"不会被清掉。
 */
export const DEFAULT_VALIDATION_KEEP_RECENT = 50
export const DEFAULT_VALIDATION_KEEP_MS = 7 * 24 * 3600 * 1000

/**
 * ★ 归档闸门（2026-10-17 加）：**哪些短时记录不许被任何自动归档路径吃掉**。
 *
 * 为什么必须在这里（存储层）而不是在提示词里：归档有三条入口 ——
 * `archiveSession`（`mnemos_consolidate` 走它）、心跳的 `archive_due`（按年龄）、
 * 心跳的 `archive_when_full`（按总量）。只拦一条等于没拦，而"按年龄/按总量"那两条
 * 是**无人值守自动跑**的，最容易把东西悄悄吃掉。
 *
 * 两类受保护：
 *   1. **外部信息隔离验证**（`source === 'validation'`）—— 它本来就是"只存短期、不转长期"，
 *      以前这句话只是**约定**（落 `layer='short'`，但没有任何闸门拦着归档），现在才是机制；
 *   2. **未收尾任务里的记录**（标签里带 `task:<taskId>`，且该 taskId 的任务图仍是 `open`）——
 *      子代理写的交接记忆要等主模型 `task_close` 之后才允许归档。
 *
 * @param {object} m 记忆记录
 * @param {Set<string>} openTaskIds 当前**未收尾**的任务 id 集合（见 collectOpenTaskIds）
 * @returns {boolean} true = 受保护，**不许归档**
 */
export function isArchiveProtected(m, openTaskIds = new Set()) {
  if (!m || m.layer !== 'short') return false
  if (m.source === 'validation') return true
  for (const tag of m.tags || []) {
    if (typeof tag !== 'string' || !(tag.startsWith(TASK_TAG_PREFIX) || tag.startsWith('task='))) continue
    if (openTaskIds.has(tag.slice(TASK_TAG_PREFIX.length))) return true
  }
  return false
}

/**
 * 从记忆集合里收集**未收尾**的任务 id（任务图记录 = 带 `task-graph` + `open` + `task:<id>`）。
 * 图本身也是短时记录，所以它同样受保护（否则心跳会把图自己归档掉，闸门就失去了判据）。
 */
export function collectOpenTaskIds(memories) {
  const out = new Set()
  for (const m of memories || []) {
    const tags = m && Array.isArray(m.tags) ? m.tags : null
    if (!tags || !tags.includes(TASK_GRAPH_TAG) || !tags.includes(TASK_OPEN_TAG)) continue
    for (const tag of tags) {
      if (typeof tag === 'string' && /^(?:task)[:=][^\s:=]+$/.test(tag)) out.add(tag.slice(TASK_TAG_PREFIX.length))
    }
  }
  return out
}


// ★ 默认路径不在这里算 —— 唯一实现在 src/paths.js（profile 优先于 home）。
//   这里曾有一份 `DSH_HOME || cwd` 的本地副本，与脚本侧规则不一致 → F-3。

/** 墓碑表是否真的变了（变了才多写一次盘 —— 每次 save 都写会是纯开销）。 */
function tombstoneChanged(a, b) {
  const ka = Object.keys(a || {})
  const kb = Object.keys(b || {})
  if (ka.length !== kb.length) return true
  for (const k of kb) if (a[k] !== b[k]) return true
  return false
}

/**
 * 重读数据文件时**可重试**的错误码（F-16）。
 *
 * Windows 上别人正在 `rename` 覆盖同名文件的那一瞬间，`readFile` 会抛 EPERM/EACCES/EBUSY
 * （而**不是** ENOENT）。旧实现"非 ENOENT 一律抛出"→ 一次瞬时共享冲突就让整次保存失败
 * （`remember` 跟着失败，工具调用直接报错）。这不是"保护"，只是把瞬时冲突当成真损坏。
 * ★ 失败策略**没有放松**：只有这几种瞬时码才重试，重试耗尽照旧抛回调用者；
 *   JSON 解析失败（真损坏）依旧立刻抛。
 */
const RETRYABLE_READ_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const READ_RETRY_MS = [5, 15, 40]
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))

const ATTACHMENT_FIELDS = new Set(['content', 'summary', 'source', 'salience', 'tags', 'taskId'])
const ATTACHMENT_SOURCES = new Set(['internal', 'external', 'validation'])
const ATTACHMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ATTACHMENT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// An ENOENT directory entry is absent; a dangling symlink is not. Include
// inode and change time so a same-sized replacement cannot satisfy the fence.
function attachmentStamp(file) {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!st) return null
  if (!st.isFile()) throw attachmentError('STORE_UNAVAILABLE')
  return { stamp: `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`, sig: `${st.mtimeNs}:${st.size}` }
}

async function readAttachmentText(file, info) {
  if (!info) return null
  for (let attempt = 0; ; attempt++) {
    try { return ATTACHMENT_UTF8.decode(await fs.readFile(file)) } catch (error) {
      if (!RETRYABLE_READ_CODES.has(error?.code) || attempt === READ_RETRY_MS.length) throw error
      await sleepMs(READ_RETRY_MS[attempt])
    }
  }
}

function validateAttachmentRecord(fields, id, sessionId, createdAt) {
  const plain = fields && (Object.getPrototypeOf(fields) === Object.prototype || Object.getPrototypeOf(fields) === null)
  if (!plain || Reflect.ownKeys(fields).some(key => !ATTACHMENT_FIELDS.has(key)) ||
      !Object.hasOwn(fields, 'summary') || typeof fields.summary !== 'string' ||
      !Object.hasOwn(fields, 'content') || typeof fields.content !== 'string' ||
      (fields.source !== undefined && !ATTACHMENT_SOURCES.has(fields.source)) ||
      (fields.salience !== undefined && !SALIENCES.includes(fields.salience)) ||
      (fields.tags !== undefined && (!Array.isArray(fields.tags) || [...fields.tags].some(tag => typeof tag !== 'string'))) ||
      (fields.taskId !== undefined && (typeof fields.taskId !== 'string' || !fields.taskId)) ||
      typeof id !== 'string' || id.length !== 36 || !ATTACHMENT_UUID.test(id) ||
      typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw attachmentError('INVALID_ARGS')
  }
}

function freezeAttachmentRecord(record) {
  // JSON has no cycles, but existing payload depth is not trusted.
  const pending = [record]
  while (pending.length) {
    const current = pending.pop()
    Object.freeze(current)
    for (const value of Object.values(current)) if (value && typeof value === 'object') pending.push(value)
  }
  return record
}

export class MemoryStore {
  /**
   * @param {string} dataFile memory.json 路径
   * @param {object} [opts]
   * @param {(msg:string)=>void} [opts.onWarn] 跨进程锁告警出口（降级/抢锁/超时都走这里）
   * @param {number} [opts.lockStaleMs] 陈旧锁阈值（默认 30s）
   * @param {number} [opts.lockRetries] 抢锁重试次数（默认 5）
   * @param {number[]} [opts.lockBackoffMs] 每次重试前的退避（总时长控制在一秒内）
   * @param {number} [opts.maxTombstones] 墓碑上限（默认 2000）
   */
  constructor(dataFile, {
    onWarn = null,
    lockStaleMs = DEFAULT_STALE_MS,
    lockRetries = DEFAULT_RETRIES,
    lockBackoffMs = DEFAULT_BACKOFF_MS,
    identityConfig = null,
    maxTombstones = MAX_TOMBSTONES,
  } = {}) {
    // Keep the per-profile live getters, not a startup snapshot.
    this.identityConfig = identityConfig
    this.dataFile = dataFile || defaultDataFile()
    this.memories = new Map()
    this.loaded = false   // ★ 是否已成功 load 完成（见 ensureLoaded）
    this.loading = null   // 进行中的 load promise（并发只跑一次）
    this.saveChain = Promise.resolve()  // ★ 写入串行化链（见 save）
    this.editBatch = 0
    // ★ 跨进程写保护（见 store-lock.js）
    this.onWarn = typeof onWarn === 'function' ? onWarn : () => {}
    this.lockStaleMs = lockStaleMs
    this.lockRetries = lockRetries
    this.lockBackoffMs = lockBackoffMs
    this.maxTombstones = maxTombstones
    this.tombstones = new Map()  // id → deletedAt（硬删除的墓碑，合并时过滤）
    // ★ 合并基线（三方合并用）：load 那一刻每条记录的原样快照。
    //   为什么需要它（不能只按 recency 取大者）：recency **存在记录里**，
    //   于是"我读到的旧副本"与"别人刚改的新副本"在合并时无法区分谁更新 ——
    //   典型反例：B 读到 recency=T 的旧副本 → A 作废该条（remember 别条不改它）→
    //   B 一保存，按 recency 取大者反而是 B 的旧副本胜出 → **A 的作废被静默回滚**。
    //   有了基线就能判断"这一侧到底动没动过"，只有两侧都动过才需要靠 recency 裁决。
    this.baseline = new Map()    // id → JSON 串（用于判定"这一侧是否被改过"）
    // ★ V6-01：磁盘新鲜度签名（mtimeNs:size）与刷新计数。见 refreshFromDisk()。
    this.diskSig = null
    this.refreshStats = { checks: 0, reads: 0, skipped: 0, errors: 0 }
    this.lockStats = { acquired: 0, stolen: 0, degraded: 0 }  // 观测用（测试断言用）
  }

  get lockPath() { return lockPathFor(this.dataFile) }
  get tombstonePath() { return tombstonePathFor(this.dataFile) }

  /** 墓碑表的纯对象视图（测试/排查用）。 */
  tombstoneTable() {
    return Object.fromEntries([...this.tombstones.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
  }

  async load() {
    // 墓碑与数据一起读：否则别的进程删掉的记录会被本进程的旧副本重新合并回来。
    // 墓碑读不出来不阻塞 load（readTombstones 内部已兜住）。
    const tombs = await readTombstones(this.dataFile)
    this.tombstones = new Map(Object.entries(tombs))
    // ★ V6-01：用"前后签名一致"的快照读法（文件不存在时返回空数组，不再靠 ENOENT 分支）。
    const snap = await this._readMemorySnapshot()
    for (const m of snap.arr) {
      if (m && typeof m.id === 'string') this.memories.set(m.id, m)
    }
    // ★ 磁盘上的墓碑同样要应用（别的进程删过、但本进程的 memory.json 副本还没跟上时）
    this.applyTombstones()
    this.loaded = true
    this.diskSig = snap.sig
    this.recordBaseline()
  }

  /** 磁盘文件的新鲜度签名（mtimeNs + size）。文件不存在 → 'absent'。 */
  async _statSig() {
    try {
      const st = await fs.stat(this.dataFile, { bigint: true })
      return `${st.mtimeNs}:${st.size}`
    } catch (e) {
      if (e && e.code === 'ENOENT') return 'absent'
      throw e
    }
  }

  /**
   * 读一份"前后签名一致"的磁盘快照。
   *
   * 为什么不是一次 readFile：读的窗口里别的实例可能刚 rename 了新文件 —— 那样读到的内容
   * 与"记下来的签名"会错位，下一次刷新就会拿一个更新的签名去跳过本应发生的读取。
   * 返回 { sig, arr }；文件不存在 → { sig:'absent', arr: [] }。
   */
  async _readMemorySnapshot(signature = () => this._statSig()) {
    let lastErr = null
    for (let round = 0; round < 3; round++) {
      const sig = await signature()
      if (sig === 'absent') return { sig, arr: [] }
      let raw = null
      for (let attempt = 0; attempt <= READ_RETRY_MS.length; attempt++) {
        try {
          raw = await fs.readFile(this.dataFile, 'utf8')
          lastErr = null
          break
        } catch (e) {
          lastErr = e
          if (e && e.code === 'ENOENT') return { sig: 'absent', arr: [] }
          if (!RETRYABLE_READ_CODES.has(e && e.code) || attempt === READ_RETRY_MS.length) break
          await sleepMs(READ_RETRY_MS[attempt])
        }
      }
      if (lastErr) throw lastErr
      const after = await signature()
      if (after !== sig) continue // 读的期间被改过 → 重来一轮
      const arr = JSON.parse(raw)
      if (!Array.isArray(arr)) throw new Error('mnemos: memory file is not an array')
      return { sig, arr }
    }
    throw new Error('mnemos: memory file keeps changing while reading')
  }

  /** 记下"我刚从磁盘读到的原样"，供 writeToDisk 的三方合并判断哪一侧改动过。 */
  recordBaseline() {
    this.baseline = new Map()
    for (const [id, m] of this.memories) this.baseline.set(id, JSON.stringify(m))
  }

  /** 按墓碑过滤内存视图（不删磁盘 —— 磁盘上的过滤在 writeToDisk/合并时做）。 */
  applyTombstones() {
    let removed = 0
    for (const id of this.tombstones.keys()) {
      if (this.memories.delete(id)) removed++
    }
    return removed
  }

  /**
   * ★ 幂等：**所有写入路径**都必须先 await 它。
   *
   * 为什么：`save()` 是**全量重写**。若在 `load()` 完成前就写入，`this.memories` 里只有刚写的那一条，
   * 一存盘就把整个 memory.json 覆盖成一条 —— **静默丢掉全部历史**。
   * （已复现：写入 3 条 → 新建 store 不 load → remember 1 条 → 文件只剩 1 条。）
   * 并发时共用一个 promise，只真正 load 一次。
   */
  async ensureLoaded() {
    if (this.loaded) return
    if (!this.loading) this.loading = this.load()
    try {
      await this.loading
    } finally {
      this.loading = null
    }
  }

  /**
   * ★ V6-01：把磁盘上**别的实例**写入的变化合并进内存（只读，不写盘）。
   *
   * 为什么需要它：`ensureLoaded()` 只加载一次；而 `save()` 只在"本地确实有变化"时才发生。
   * 于是桌面端空闲时，网页端写入的记录既看不到、也不会被归档（归档要先"看到"才会觉得有活干）——
   * 形成一个环：可见性依赖写盘，写盘又依赖"觉得有活干"。
   *
   * 调用点（两处，都是读路径）：
   *   · 心跳开始处：先刷新再跑维护任务（归档就能看到别的实例写的短时记录）；
   *   · `mnemos_recall` / `mnemos_open` 工具入口：让跨端读写不依赖"本端恰好写过一次盘"。
   *
   * 串到 `saveChain` 上：避免与正在落盘的 save 交错（save 自己会 re-read 并三方合并）。
   * 幂等：文件签名没变时只做一次 stat，不读文件。
   */
  async refreshFromDisk() {
    await this.ensureLoaded()
    const run = this.saveChain.then(() => this._refreshFromDiskInner())
    this.saveChain = run.then(() => {}, () => {})
    return run
  }

  async _refreshFromDiskInner() {
    this.refreshStats.checks += 1
    let snap
    try {
      snap = await this._readMemorySnapshot()
    } catch (e) {
      this.refreshStats.errors += 1
      // 读失败**保留内存现状**（不清空、不覆盖），下次再试。
      this.onWarn(`[mnemos-refresh] 读磁盘失败，保留内存现状：${e?.message || e}`)
      return { ok: false, refreshed: false, error: String(e?.message || e) }
    }
    if (snap.sig === this.diskSig) {
      this.refreshStats.skipped += 1
      return { ok: true, refreshed: false }
    }
    this.refreshStats.reads += 1
    const before = new Set(this.memories.keys())
    // 墓碑与数据一起合并：别的实例删掉的记录不许被本进程的旧副本复活。
    const diskTombs = await readTombstones(this.dataFile)
    const union = mergeTombstones(Object.fromEntries(this.tombstones), diskTombs)
    const capped = capTombstones(union, this.maxTombstones)
    this.tombstones = new Map(Object.entries(capped.table))
    const merged = mergeMemories(this.memories, snap.arr, this.baseline)
    let tombstoned = 0
    for (const id of this.tombstones.keys()) if (merged.delete(id)) tombstoned++
    let added = 0
    for (const id of merged.keys()) if (!before.has(id)) added++
    this.memories = merged
    // 基线更新为"刚合并进来的这份"：下一次 save 的三方合并才判断得准。
    this.recordBaseline()
    this.diskSig = snap.sig
    return { ok: true, refreshed: true, added, tombstoned, total: this.memories.size }
  }

  /**
   * ★ 全量重写 + **串行化**（一次只有一个 writeFile 在跑）+ **跨进程锁**。
   *
   * 为什么必须串行（实测竞态，不是理论洁癖）：`JSON.stringify([...this.memories.values()])`
   * 是在**调用那一刻**同步取值的，落盘却是异步的。两个写者并发时：
   *   A 先取值（还没有 B 的记录）→ B 后取值（含 A+B）并落盘 → **A 的落盘更晚**
   *   → 磁盘上只剩 A 的内容，**B 的记录静默丢失**（内存里却还在，直到下次重载才发现）。
   *
   * 做法：所有写入排在一条 promise 链上，**后一次一定在前一次落盘之后才开始取值**，
   * 因此最后落盘的那次必然包含此前全部记录。
   *
   * 错误语义（两条都要）：
   *   · 链上**吞掉**错误 —— 一次失败不许让后续所有保存都 reject；
   *   · 但**本次调用者**要收到该错误 —— 所以 `return` 的是未吞错的 promise。
   *
   * 注：temp+rename（原子替换）只保证文件不被写坏，**不保证不丢记录**
   * （A 的旧内容仍会覆盖 B 的新内容），因此它不能替代串行化。
   *
   * ★ 跨进程（本轮新增）：saveChain 只管得住**本进程**。
   *   两个 DSH 实例共用 DSH_HOME 时各持一份内存副本，链是各跑各的 → 仍然会互相覆盖。
   *   因此每次落盘都在 `store-lock.js` 的跨进程锁内做「re-read + 按 id 合并 + 墓碑过滤」，
   *   详见 writeToDisk 与 store-lock.js 顶部的说明。
   */
  save(reviewCommit) {
    const batch = this.editBatch
    const run = this.saveChain.then(() => {
      if (batch !== this.editBatch) throw memoryBusy()
      return this.writeToDisk(reviewCommit)
    })
    this.saveChain = run.then(() => {}, () => {})
    return run
  }

  /** Internal attachment transaction. Callback must use ctx, not reenter saveChain. */
  withAttachmentWrite(callback) {
    const run = this.saveChain.then(() => this.#attachmentWrite(callback))
    this.saveChain = run.then(() => {}, () => {})
    return run
  }

  async #attachmentWrite(callback) {
    let lock
    try {
      lock = await acquireLock(this.dataFile, {
        staleMs: this.lockStaleMs, retries: this.lockRetries, backoffMs: this.lockBackoffMs, onWarn: this.onWarn,
      })
    } catch { throw attachmentError('STORE_UNAVAILABLE') }
    if (!lock.ok) throw attachmentError(lock.contended || lock.heldBy ? 'BUSY' : 'STORE_UNAVAILABLE')
    this.lockStats.acquired++
    if (lock.stale) this.lockStats.stolen++

    let active = true
    let lockStamp, current, used
    const pending = new Set()
    const checkLease = () => {
      try {
        if (!active || !lockStamp || attachmentStamp(lock.lockPath)?.stamp !== lockStamp.stamp) {
          throw attachmentError('STORE_UNAVAILABLE')
        }
        assertLockHeld(lock)
      } catch { throw attachmentError('STORE_UNAVAILABLE') }
    }
    const check = () => current.view.check()
    const insertOne = async (fields, id, sessionId, createdAt) => {
      check()
      validateAttachmentRecord(fields, id, sessionId, createdAt)
      const occupied = () => this.memories.has(id) || this.tombstones.has(id) ||
        current.store.memories.has(id) || Object.hasOwn(current.table, id)
      if (used || occupied()) throw attachmentError('CONFLICT')
      const rec = current.store.#rememberRecord(fields, { id, createdAt, sessionId })
      used = true
      // Only append the reserved record; even a tombstoned physical row is
      // unchanged. Cache and staged ordinary edits are never inputs here.
      const oldText = current.text ?? '[]'
      const lastBracket = oldText.lastIndexOf(']')
      const separator = current.hasRows ? ',' : ''
      // Indent JSON's structural LF only, never U+2028/U+2029 inside strings.
      const row = '  ' + JSON.stringify(rec, null, 2).replaceAll('\n', '\n  ')
      const text = `${oldText.slice(0, lastBracket).trimEnd()}${separator}\n${row}\n${oldText.slice(lastBracket)}`
      try {
        await atomicWriteFile(this.dataFile, text, () => {
          check()
          if (occupied()) throw attachmentError('CONFLICT')
        })
        const committed = await this.#readAttachmentView(checkLease)
        if (committed.text !== text) throw attachmentError('STORE_UNAVAILABLE')
        // A normal first load may have started during I/O. Finish it before
        // reconciling; otherwise it can overwrite the just-confirmed cache.
        if (this.loading) await this.loading
        const actual = committed.view.lookup(id)
        if (!actual) throw attachmentError('STORE_UNAVAILABLE')
        this.#adoptAttachmentView(committed)
        current = committed
        return structuredClone(actual)
      } catch (error) {
        if (error?.code === 'CONFLICT') throw error
        throw attachmentError('STORE_UNAVAILABLE')
      }
    }
    const insert = (...args) => {
      const run = insertOne(...args)
      pending.add(run)
      const settle = () => pending.delete(run)
      run.then(settle, settle)
      return run
    }
    try {
      try {
        lockStamp = attachmentStamp(lock.lockPath)
        current = await this.#readAttachmentView(checkLease)
      } catch { throw attachmentError('STORE_UNAVAILABLE') }
      const result = await callback(Object.freeze({ get view() { return current.view }, check, insert }))
      if (pending.size) throw attachmentError('STORE_UNAVAILABLE')
      return result
    } finally {
      active = false
      if (pending.size) await Promise.allSettled(pending)
      await releaseLock(this.dataFile, lock)
    }
  }

  async #readAttachmentView(checkLease) {
    checkLease()
    const tombFile = this.tombstonePath
    const mainInfo = attachmentStamp(this.dataFile)
    const tombInfo = attachmentStamp(tombFile)
    const text = await readAttachmentText(this.dataFile, mainInfo)
    const tombText = await readAttachmentText(tombFile, tombInfo)
    const arr = text === null ? [] : JSON.parse(text)
    const table = tombText === null ? {} : JSON.parse(tombText)
    if (!Array.isArray(arr) || !table || typeof table !== 'object' || Array.isArray(table) ||
        Object.entries(table).some(([id, when]) => !id || !Number.isSafeInteger(when) || when < 0)) {
      throw attachmentError('STORE_UNAVAILABLE')
    }
    const store = new MemoryStore(this.dataFile, { identityConfig: this.identityConfig })
    const seen = new Set()
    for (const record of arr) {
      if (!record || typeof record.id !== 'string' || !record.id || seen.has(record.id)) {
        throw attachmentError('STORE_UNAVAILABLE')
      }
      seen.add(record.id)
      if (!Object.hasOwn(table, record.id)) store.memories.set(record.id, freezeAttachmentRecord(record))
    }
    const check = () => {
      try {
        checkLease()
        if (attachmentStamp(this.dataFile)?.stamp !== mainInfo?.stamp ||
            attachmentStamp(tombFile)?.stamp !== tombInfo?.stamp) {
          throw attachmentError('STORE_UNAVAILABLE')
        }
      } catch { throw attachmentError('STORE_UNAVAILABLE') }
    }
    check()
    const view = Object.freeze({
      exists: !!mainInfo,
      hasTombstones: !!tombInfo,
      get records() { check(); return new Map(store.memories) },
      lookup(id) { check(); return store.memories.get(id) },
      tombstoned(id) { check(); return Object.hasOwn(table, id) },
      check,
      project(record) { check(); return store.projectOpenRecord(record) },
    })
    return { view, store, hasRows: arr.length > 0, text, table, sig: mainInfo?.sig || 'absent' }
  }

  #adoptAttachmentView({ store, table, sig }) {
    // Ordinary writers mutate records in place; never share their objects
    // with a committed attachment snapshot or with an insert receipt.
    const committed = structuredClone(store.memories)
    // Keep only real staged local edits, not stale rows already absent on disk.
    // Any ordinary save behind this callback still owns those edits.
    const staged = new Map([...this.memories].filter(([id, rec]) => JSON.stringify(rec) !== this.baseline.get(id)))
    const merged = mergeMemories(staged, [...committed.values()], this.baseline)
    const tombstones = new Map(this.tombstones)
    for (const [id, when] of Object.entries(table)) {
      if (!tombstones.has(id) || when > tombstones.get(id)) tombstones.set(id, when)
    }
    for (const id of tombstones.keys()) merged.delete(id)
    this.memories = merged
    this.tombstones = tombstones
    this.baseline = new Map([...committed].map(([id, rec]) => [id, JSON.stringify(rec)]))
    this.diskSig = sig
    this.loaded = true
  }

  /**
   * 真正落盘的那一步（只被 save 的串行链调用；单独抽出来是为了让"取值→写盘"整段都在链内）。
   *
   * 跨进程临界区（顺序不能变）：
   *   lock() → fresh = 读磁盘 → 按 id **三方合并** → 应用墓碑 → 原子写 → unlock()
   *
   * **re-read 是这一步的核心**：不加它，即使有锁，本进程内存里那份旧副本
   * （等锁期间别的进程刚写进去的记录它根本没有）照样会把别人的新记录覆盖掉 —— 加了锁也白加。
   * 合并规则见 store-lock.js 的 mergeMemories（不是"按 recency 取大者"，
   * 而是用 load 时的基线判断哪一侧真被改过；纯按 recency 会把别人的作废/衰减回滚掉）。
   */
  async writeToDisk(reviewCommit) {
    await fs.mkdir(path.dirname(this.dataFile), { recursive: true })
    const lock = await acquireLock(this.dataFile, {
      staleMs: this.lockStaleMs,
      retries: this.lockRetries,
      backoffMs: this.lockBackoffMs,
      onWarn: this.onWarn,
    })
    // A positive busy signal must never turn into a blind write. Ordinary edits
    // are staged on this instance before save(): drop the rejected batch, invalidate
    // queued saves of that batch, and reload from committed storage on next use.
    if (!lock.ok && lock.contended && !reviewCommit) {
      this.editBatch++
      this.loaded = false
      this.memories = new Map()
      this.tombstones = new Map()
      this.baseline = new Map()
      this.diskSig = null
      this.onWarn('[mnemos-lock] 活动写者仍持有锁，本批未提交，重新读取后再试')
      throw memoryBusy()
    }
    if (lock.ok) {
      this.lockStats.acquired++
      if (lock.stale) this.lockStats.stolen++
    } else {
      if (reviewCommit) return false
      // Legacy degradation is limited to paths without an identifiable active owner.
      this.lockStats.degraded++
      if (lock.reason === 'timeout') {
        const who = lock.heldBy ? `pid ${lock.heldBy.pid}@${lock.heldBy.host}` : '持有者不可读'
        this.onWarn(
          `[mnemos-lock] 抢锁超时（重试 ${this.lockRetries} 次 / 约 ${lock.waitedMs}ms，持有者=${who}），` +
          `降级为无锁写入：可能存在极小概率的覆盖风险，但不会让本次记忆写不进去。`
        )
      }
    }

    try {
      // ── ① re-read 磁盘（可能已被别的进程更新过）──
      // ★ F-16：读也会**瞬时**失败（见 RETRYABLE_READ_CODES）。有界重试，失败策略不变。
      let freshArr = []
      {
        let lastErr = null
        for (let attempt = 0; attempt <= READ_RETRY_MS.length; attempt++) {
          try {
            const raw = await fs.readFile(this.dataFile, 'utf8')
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed)) freshArr = parsed
            lastErr = null
            break
          } catch (e) {
            lastErr = e
            if (e && e.code === 'ENOENT') { freshArr = []; lastErr = null; break } // 文件不存在（首次写）
            if (!RETRYABLE_READ_CODES.has(e && e.code) || attempt === READ_RETRY_MS.length) break
            await sleepMs(READ_RETRY_MS[attempt])
          }
        }
        if (lastErr) throw lastErr
      }

      // ── ② 按 id 合并（三方：用 load 时的基线判断哪一侧真被改过）──
      const beforeArchive = reviewCommit?.sealDiscussion &&
        new Map([...this.memories].map(([id, record]) => [id, JSON.stringify(record)]))
      let local = this.memories
      if (reviewCommit) {
        const { graph, expectedVersion } = reviewCommit
        const disk = freshArr.find(record => record.id === graph.id)
        if (disk?.version !== expectedVersion || this.memories.get(graph.id)?.version !== expectedVersion) return false
        if (JSON.stringify(disk) !== this.baseline.get(graph.id)) return false
        local = new Map(this.memories).set(graph.id, graph)
        for (const record of reviewCommit.records || []) {
          const previous = freshArr.find(entry => entry.id === record.id)
          if (JSON.stringify(previous) !== this.baseline.get(record.id)) return false
          local.set(record.id, record)
        }
      }
      let merged = mergeMemories(local, freshArr, this.baseline)

      // ── ③ 墓碑：磁盘上已有的 + 本进程刚记的，合并后过滤掉这些 id ──
      const diskTombs = await readTombstones(this.dataFile)
      const union = mergeTombstones(Object.fromEntries(this.tombstones), diskTombs)
      const capped = capTombstones(union, this.maxTombstones)
      const hasPendingTombstones = tombstoneChanged(diskTombs, capped.table)
      // A task edge transaction changes one durable file. Never report failure
      // after committing the graph because an unrelated tombstone flush failed.
      if (reviewCommit?.taskWrite && hasPendingTombstones) return false
      if (capped.evicted > 0) {
        this.onWarn(`[mnemos-lock] 墓碑超过上限 ${this.maxTombstones}，已淘汰最旧的 ${capped.evicted} 条`)
      }
      this.tombstones = new Map(Object.entries(capped.table))
      for (const id of this.tombstones.keys()) merged.delete(id)
      if (reviewCommit && !merged.has(reviewCommit.graph.id)) return false
      if (reviewCommit?.records?.some(record => !merged.has(record.id))) return false
      if (reviewCommit?.taskEvidence?.length) {
        try {
          // We already hold the memory lock and are inside saveChain. Reuse
          // the same strict reader as Ref, without waiting on our own save.
          const snapshot = await this._readPointerView()
          if (JSON.stringify(snapshot.lookup(reviewCommit.graph.id)) !== this.baseline.get(reviewCommit.graph.id)) return false
          for (const evidence of reviewCommit.taskEvidence) {
            // Both the committed target and the merged record must match. A
            // stale/locally edited cache must not resurrect or replace it.
            for (const target of [snapshot.lookup(evidence.targetId), merged.get(evidence.targetId)]) {
              if (taskEvidenceState(evidence, target) !== 'TARGET_OK' ||
                  evidenceTargetVersion(target) !== evidence.targetVersion) return false
            }
          }
        } catch { return false }
      }
      // 交接依赖只读：不能用本地旧副本覆盖并发作废或替代。
      for (const dep of reviewCommit?.handoffDependencies || []) {
        const current = merged.get(dep.id)
        if (!current || JSON.stringify(current) !== dep.snapshot ||
            JSON.stringify(freshArr.find(m => m.id === dep.id)) !== this.baseline.get(dep.id)) return false
      }
      if (reviewCommit?.requireReview || reviewCommit?.requireApproval) {
        const evidence = this.reviewEvidence(reviewCommit.graph, merged)
        if (!evidence.approved) return false
        if (reviewCommit.requireReview && reviewCommit.graph.task.review.gates.some(gate => gate.required && !evidence.passed(gate))) return false
        if (reviewCommit.replacingPass && evidence.passed(reviewCommit.replacingPass)) return false
      }
      if (reviewCommit?.event) {
        const { event, reportTaskId } = reviewCommit
        const id = event.reviewEvent.reportId
        if (id && !validReviewReport(merged.get(id), event.sessionId, reportTaskId)) return false
        merged.set(event.id, event)
      }

      if (reviewCommit?.sealDiscussion) {
        const graph = reviewCommit.graph
        try {
          // Main lock -> SQLite only, after CAS, tombstones and review checks.
          // Do not call readPointerView(): its saveChain already includes us.
          const snapshot = await this._readPointerView()
          const current = snapshot.lookup(graph.id)
          if (!current || JSON.stringify(current) !== this.baseline.get(graph.id) ||
              current.task?.id !== graph.task.id || current.sessionId !== graph.sessionId || !current.tags?.includes(TASK_OPEN_TAG) ||
              current.tags.includes(TASK_CLOSED_TAG) || current.tags.includes(TASK_EXPIRED_TAG) ||
              current.task.closedAt != null || current.task.reclaimedAt != null || current.source === 'deprecated' || current.supersededBy) return false
          for (const other of snapshot.records.values()) {
            if (other.id !== current.id && other.task?.id === current.task.id) return discussionFailure()
          }
          const { sealTaskLogs } = await import('./task-log.js')
          const check = () => { assertLockHeld(lock); snapshot.check() }
          check()
          const sealed = await sealTaskLogs(this, current, check)
          if (!sealed.ok) return discussionFailure(sealed.code)
          check()
          if (sealed.log) {
            const { pointerId, rev, throughSeq } = sealed.log
            graph.task.discussion = { id: `ptr:task/${graph.task.id}/discussion`, pointerId, rev, throughSeq, closed: true }
          }
          // Do not expose the closed graph or its result in memory before the
          // rename. A failed rename leaves the Log sealed; retry is idempotent.
          merged.set(graph.id, graph)
          const committed = new Map([...merged].map(([id, record]) => [id, JSON.stringify(record)]))
          await atomicWriteFile(this.dataFile, JSON.stringify([...merged.values()], null, 2), check)
          // Saves queued during the rename still need their staged local edits.
          for (const [id, record] of this.memories) {
            if (id !== graph.id && JSON.stringify(record) !== beforeArchive.get(id)) merged.set(id, record)
          }
          for (const id of beforeArchive.keys()) if (!this.memories.has(id)) merged.delete(id)
          this.memories = merged
          this.baseline = committed
          this.diskSig = await this._statSig().catch(() => null)
          return true
        } catch { return discussionFailure() }
      }

      const taskGraph = reviewCommit?.taskWrite ? reviewCommit.graph : null
      const priorGraph = taskGraph && this.memories.get(taskGraph.id)
      // Keep the proposed graph invisible until the rename has succeeded.
      if (taskGraph) merged.set(taskGraph.id, priorGraph)
      const before = this.memories.size
      this.memories = merged
      if (merged.size < before) {
        // 只可能是墓碑过滤导致的减少（合并不会减条目）
        this.onWarn(`[mnemos-lock] 合并时按墓碑过滤掉 ${before - merged.size} 条已删除记录`)
      }

      // ── ④ 落盘：先 .tmp 再 rename（原子替换，不会留下半个文件）──
      const arr = [...this.memories.values()].map(record => taskGraph && record.id === taskGraph.id ? taskGraph : record)
      await atomicWriteFile(this.dataFile, JSON.stringify(arr, null, 2))
      if (taskGraph && this.memories.get(taskGraph.id) === priorGraph) this.memories.set(taskGraph.id, taskGraph)
      // ★ 在**持锁期间**记签名：别的实例要写也得先拿锁，不会出现"签名其实是别人的"这种错位。
      this.diskSig = await this._statSig().catch(() => null)
      // ★ 基线更新为"刚合并并落盘的这份"：下一次 save 才判断得准
      this.recordBaseline()

      // 墓碑表与数据分开落盘；只有真的变过才写，避免每次 save 都多一次写盘
      if (hasPendingTombstones) {
        await writeTombstones(this.dataFile, capped.table)
      }
      return true
    } finally {
      if (lock.ok) await releaseLock(this.dataFile, lock)
    }
  }

  #rememberRecord({
    content, summary, tags, taskId, salience, source, sessionId, supersedes,
    category, identityStatus, occurredAt,
  }, reserved) {
    // ★ 凭据卡口（写入收口）：记忆是**跨会话共享 + 会被反复召回**的明文文件，
    //   一个 key 进了记忆会在每次相关会话里被注入上下文，比一次性泄露更糟。
    //   策略 = **拒写**（模型可以改写后重试，所以无损）；错误信息里**不含命中内容**。
    const hits = findSecrets(`${summary || ''}\n${content || ''}`)
    if (hits.length) {
      const error = new Error(
        `拒绝写入记忆：内容里疑似含凭据（命中模式：${describeHits(hits)}）。` +
        `记忆体是跨会话明文存储且会被反复召回，因此不落盘。` +
        `请移除该段内容后重试；若它是占位符或示例，请改用明显不可用的形式（如 <YOUR_KEY>）。`
      )
      if (reserved) error.code = 'INVALID_ARGS'
      throw error
    }
    const id = reserved ? reserved.id : randomUUID()
    const now = reserved ? reserved.createdAt : Date.now()
    if (reserved) sessionId = reserved.sessionId
    const recTags = Array.isArray(tags) ? [...new Set(tags.map(tag => String(tag).replace(/^(task|assign)=(?=[^=:\s]+$)/u, '$1:')))] : []
    const wantAuto = source === 'autobiography'
    const autoCategory = wantAuto
      ? (AUTOBIOGRAPHY_CATEGORIES.includes(category) ? category : autobiographyCategoryOf({ tags: recTags }))
      : undefined
    if (wantAuto && autoCategory && autoCategory !== 'other' && !recTags.includes(autoCategory)) {
      // 旧 ability 条目统一归 experience 类目，但保留旧 tag；不要同时加 experience，
      // 否则旧 compact 的 ability/experience 两个类目会把同一条注入两次。
      if (!(autoCategory === 'experience' && recTags.includes('ability'))) recTags.push(autoCategory)
    }
    const wantIdentity = wantAuto && autoCategory === 'identity'
    // 身份两段：core 预算满 → candidate；user-important 必须先走 candidate + 独立验证，
    // 即使预算未满也不能直接写 core。
    let identityStatusFinal
    let identityKindFinal
    if (wantIdentity) {
      const supersededIds = new Set(Array.isArray(supersedes) ? supersedes.map(String) : [])
      const kind = identityKindOf({ tags: recTags })
      const cap = identityBudgetOf(kind, this.identityConfig)
      identityKindFinal = kind
      const currentIdentityChars = [...this.memories.values()]
        .filter((m) => m.source === 'autobiography' &&
          m.identityStatus !== 'candidate' &&
          autobiographyCategoryOf(m) === 'identity' &&
          !isIdentityPointer(m) &&
          identityKindOf(m) === kind &&
          !supersededIds.has(m.id))
        .reduce((sum, m) => sum + String(m.summary || '').length, 0)
      const newChars = String(summary || '').length
      const forceCandidate = identityStatus === 'candidate'
      const forceCore = recTags.includes('identity-pointer')
      identityStatusFinal = forceCandidate
        ? 'candidate'
        : (forceCore || currentIdentityChars + newChars <= cap ? 'core' : 'candidate')
    }
    const occurredAtMs = occurredAt == null
      ? null
      : (Number.isFinite(Number(occurredAt)) ? Number(occurredAt) : (Date.parse(String(occurredAt)) || null))
    // 「暂时无关」是**会话级判断**，不是记忆的来源，因此不写进 source：
    // source 只表示真实来源（internal/external/validation/autobiography）。
    // 若把它写成 source='dormant'，标记会随一次次记录永久累积，
    // 最终几乎所有条目都成了 dormant —— 降权也就等于没有了。
    // 它记在 dormIn（会话 id 列表）里：只在该会话内降权，换个会话自然失效。
    const wantDormant = source === 'dormant'
    // ★ F-5：`source='dormant'` 但**没有 sessionId** 时，dormIn 只能是空数组 ——
    //   即"降权"完全没发生。旧代码此时**回执照样说「已写入」**（最隐蔽的一处谎报）。
    //   选择（见交付说明）：**如实回执 + 按普通内部记忆存储**，不用哨兵值伪造作用域。
    //   理由：dormant 的语义是"只在本会话让位"，它必须以**真实会话 id** 为作用域；
    //   拿 '__unassigned__' 之类的哨兵当作用域，会把所有"无会话"记忆在一次标记里
    //   一起降权（越积越多），且换会话也失效不了 —— 正好是 dormant 当初被修掉的病。
    const dormantUnscoped = wantDormant && !sessionId
    const rec = {
      id,
      taskId: taskId || null,
      tags: recTags,
      summary: summary || '',
      detail: content || '',
      layer: source === 'autobiography' ? 'permanent' : 'short',
      salience: SALIENCES.includes(salience) ? salience : 'normal',
      recency: now,
      createdAt: now,
      version: 1,
      source: SOURCES.includes(source) && source !== 'dormant' ? source : 'internal',
      dormIn: wantDormant && sessionId ? [sessionId] : [],
      sessionId: sessionId || null,
    }
    if (wantAuto) {
      rec.category = autoCategory
      if (autoCategory === 'identity') {
        rec.identityStatus = identityStatusFinal
        rec.identityKind = identityKindFinal || identityKindOf(rec)
      }
      if (occurredAtMs !== null) rec.occurredAt = occurredAtMs
      if (autoCategory === 'event') {
        rec.ref = taskId && this.findTaskGraph(taskId) ? taskId : id
      }
      // 自传体溯源：有真实任务图 → origin.task；没有图先记 session pending，
      // 不伪造任务图；旧数据缺 origin 时由读取侧视为 legacy。
      const graph = taskId ? this.findTaskGraph(taskId) : null
      rec.origin = graph
        ? { kind: 'task', taskId, graphId: graph.id }
        : { kind: 'session', sessionId: rec.sessionId || null, pending: true }
    }
    if (dormantUnscoped) rec.dormantUnscoped = true // 回执要如实说出来（不许静默）
    if (taskId) {
      // ★ V6-21：只有"存在 open 图 + 调用者就是创建者会话"时才自动补 task 标签。
      //   `taskId` 同时是通用分组（生产里 125 条字段-only 并不是图），不能一概打标签。
      const g = this.findOpenTask(taskId)
      if (g && sessionId && g.sessionId === sessionId) {
        const t = `${TASK_TAG_PREFIX}${taskId}`
        if (!rec.tags.includes(t)) rec.tags.push(t)
      }
    }
    return rec
  }

  async remember(input) {
    if (Object.hasOwn(input, 'attach')) throw attachmentError('INVALID_ARGS')
    const {
      content, summary, tags, taskId, salience, source, sessionId, supersedes, category, identityStatus, occurredAt,
    } = input
    await this.ensureLoaded()
    const rec = this.#rememberRecord({
      content, summary, tags, taskId, salience, source, sessionId, supersedes, category, identityStatus, occurredAt,
    })
    const { id, category: autoCategory } = rec
    const wantAuto = rec.source === 'autobiography'
    this.memories.set(id, rec)
    // 「写纠正 + 作废旧条」必须在同一个动作里完成：
    // 否则只新建一条纠正、旧结论仍以原 source 被召回，记忆库会同时存在互相矛盾的结论。
    const superseded = supersedes ? this.applyDeprecation(supersedes, id) : []
    if (superseded.length) rec.superseded = superseded
    // event 写入后刷新派生时间索引（同一个 save 落盘；事件是真相，索引可重建）
    if (wantAuto && autoCategory === 'event') this.rebuildSelfTimeline()
    await this.save()
    // ★ 写入即校验（用户 2026-11-10 要求）：自传体条目必须**当场**知道
    //   "这条到底会不会被注入"。以前只回一句"已写入"：身份预算满被静默降级成
    //   candidate 时，调用方会以为写成功了 —— 实测因此丢掉过一条用户定的交流风格规则
    //   （11-09 写入落成 candidate，同时写了"已写入 core"的决策，直到 11-10 才被发现）。
    if (wantAuto) {
      rec.inject = this.injectStatus(rec, { requestedCandidate: identityStatus === 'candidate' })
    }
    return rec

  }

  /**
   * 写入后校验：**只有身份**需要"会不会被注入"（用户 2026-11-10 定）。
   *
   * 为什么只查身份：身份是 core 条目、每轮固定注入；预算满被降级成 candidate 时
   * 它**不注入也不召回**，等于写丢。其它三类（决策/经验/事件）本来就不靠固定注入，
   * 而是按需召回 + 紧凑版展示 —— 它们只要求"真的落盘了"，不该在这里报注入失败。
   *
   * @param {object} rec 刚写入的记录
   * @param {{requestedCandidate?:boolean}} [o] 调用方是否**显式**要求 candidate
   * @returns {{required:boolean, injected?:boolean, reason?:string|null,
   *            usedChars?:number, budget?:number, incomingChars?:number}}
   */
  injectStatus(rec, { requestedCandidate = false } = {}) {
    if (rec.category !== 'identity') return { required: false }
    // 分层预算（2026-11-16）：只用**同层**的字数去比同层的预算——两层互不侵占，
    // 被挡时也必须报出是哪一层不够。
    const kind = rec.identityKind || identityKindOf(rec)
    const budget = identityBudgetOf(kind, this.identityConfig)
    const used = [...this.memories.values()]
      .filter((m) => m.source === 'autobiography' &&
        m.identityStatus !== 'candidate' &&
        autobiographyCategoryOf(m) === 'identity' &&
        !isIdentityPointer(m) &&
        (m.identityKind || identityKindOf(m)) === kind)
      .reduce((sum, m) => sum + String(m.summary || '').length, 0)
    const injected = rec.identityStatus === 'core' &&
      this.autobiographyCompactV2().entries.some(entry => entry.id === rec.id)
    return {
      required: true,
      injected,
      kind,
      kindLabel: IDENTITY_KIND_LABEL[kind],
      budgetConfigKey: identityBudgetConfigKey(kind),
      reason: injected ? null : (requestedCandidate ? 'requested-candidate' : 'identity-budget-full'),
      usedChars: used,
      budget,
      incomingChars: String(rec.summary || '').length,
    }
  }

  /**
   * 把一组记忆标记为 deprecated（已证伪废弃；recall 会自动过滤，不再召回）。
   * 只改 source，不删除 —— 对应「废弃 = 降权，不是删除」。
   * @param {string[]|string} ids 要作废的记忆 id
   * @param {string|null} supersededBy 取代它们的新记忆 id；可空，表示仅作废无替代
   * @returns {Array<{id:string, ok:boolean, already?:boolean, from?:string, reason?:string, summary?:string}>}
   */
  applyDeprecation(ids, supersededBy = null) {
    const list = Array.isArray(ids) ? ids : [ids]
    const done = []
    for (const raw of list) {
      const tid = String(raw == null ? '' : raw).trim()
      if (!tid) continue
      const target = this.memories.get(tid)
      if (!target) {
        done.push({ id: tid, ok: false, reason: 'not-found' })
        continue
      }
      if (supersededBy && target.id === supersededBy) {
        done.push({ id: tid, ok: false, reason: 'self' })
        continue
      }
      if (target.source === 'deprecated') {
        done.push({ id: tid, ok: true, already: true })
        continue
      }
      const prev = target.source
      target.source = 'deprecated'
      target.supersededBy = supersededBy || null
      target.deprecatedAt = Date.now()
      target.version = (target.version || 1) + 1
      done.push({ id: tid, ok: true, from: prev, summary: target.summary })
    }
    return done
  }

  /**
   * 独立作废入口：用于「没有新结论要写，只想作废某条旧结论」的场景。
   */
  async deprecate(ids, { supersededBy = null, reason = null } = {}) {
    await this.ensureLoaded()
    const done = this.applyDeprecation(ids, supersededBy)
    if (reason) {
      for (const d of done) {
        if (!d.ok) continue
        const m = this.memories.get(d.id)
        if (m) m.deprecatedReason = String(reason)
      }
    }
    if (done.some((d) => d.ok && !d.already) || reason) await this.save()
    return done
  }

  /**
   * 把一组已有记忆标记为「本会话内暂时无关」：降权，不隐藏、不删除。
   * 与 deprecated 的关键区别：这是**会话级判断**，只往 dormIn 追加当前会话 id，
   * source（真实来源）保持不变；换一个会话标记自动失效，因此不会越积越多。
   * @param {string[]|string} ids 要标记的记忆 id
   * @param {string|null} sessionId 当前会话 id；为空则无法作用域化，拒绝写入
   * @param {string|null} reason 可选，仅作记录
   */
  async markDormant(ids, sessionId, reason = null) {
    await this.ensureLoaded()
    const list = Array.isArray(ids) ? ids : [ids]
    const sid = sessionId ? String(sessionId) : null
    const done = []
    for (const raw of list) {
      const tid = String(raw == null ? '' : raw).trim()
      if (!tid) continue
      const target = this.memories.get(tid)
      if (!target) {
        done.push({ id: tid, ok: false, reason: 'not-found' })
        continue
      }
      if (target.source === 'deprecated') {
        done.push({ id: tid, ok: false, reason: 'deprecated' })
        continue
      }
      if (!sid) {
        done.push({ id: tid, ok: false, reason: 'no-session' })
        continue
      }
      if (!Array.isArray(target.dormIn)) target.dormIn = []
      if (target.dormIn.includes(sid)) {
        done.push({ id: tid, ok: true, already: true, summary: target.summary })
        continue
      }
      target.dormIn.push(sid)
      if (reason) target.dormReason = String(reason)
      target.version = (target.version || 1) + 1
      done.push({ id: tid, ok: true, sessionId: sid, summary: target.summary })
    }
    if (done.some((d) => d.ok && !d.already)) await this.save()
    return done
  }

  /**
   * 取消「本会话内暂时无关」标记（撤销误标/判断变了）。
   * 只从 dormIn 移除当前会话，不动 source，也不影响其它会话的标记。
   */
  async unmarkDormant(ids, sessionId) {
    await this.ensureLoaded()
    const list = Array.isArray(ids) ? ids : [ids]
    const sid = sessionId ? String(sessionId) : null
    const done = []
    for (const raw of list) {
      const tid = String(raw == null ? '' : raw).trim()
      if (!tid) continue
      const target = this.memories.get(tid)
      if (!target) {
        done.push({ id: tid, ok: false, reason: 'not-found' })
        continue
      }
      if (!sid || !Array.isArray(target.dormIn) || !target.dormIn.includes(sid)) {
        done.push({ id: tid, ok: false, reason: 'not-marked' })
        continue
      }
      target.dormIn = target.dormIn.filter((s) => s !== sid)
      target.version = (target.version || 1) + 1
      done.push({ id: tid, ok: true, summary: target.summary })
    }
    if (done.some((d) => d.ok)) await this.save()
    return done
  }

  /**
   * 写时冲突提示：找出与「即将写入的这条」可能冲突的现存记忆，供工具回给模型一句提醒。
   * 判定保守（宁可少报也不刷屏）：标签 Jaccard 重叠 >= minOverlap，
   * 且排除已废弃记录与自身；若给了 taskId，则只在本任务内比较。
   */
  findConflicts({ taskId, tags, excludeId, minOverlap = 0.6, limit = 3 } = {}) {
    const newTags = new Set((Array.isArray(tags) ? tags : []).map(String))
    if (newTags.size === 0) return []
    const hits = []
    for (const m of this.memories.values()) {
      if (m.id === excludeId) continue
      if (m.source === 'deprecated') continue
      if (taskId && m.taskId && m.taskId !== taskId) continue
      const old = new Set(m.tags || [])
      if (old.size === 0) continue
      const inter = [...newTags].filter((t) => old.has(t)).length
      const union = new Set([...newTags, ...old]).size
      const overlap = union === 0 ? 0 : inter / union
      if (overlap >= minOverlap) {
        hits.push({
          id: m.id,
          summary: m.summary,
          salience: m.salience,
          overlap: Number(overlap.toFixed(2)),
        })
      }
    }
    hits.sort((a, b) => b.overlap - a.overlap)
    return hits.slice(0, limit)
  }

  tokenize(text) {
    return String(text || '')
      .toLowerCase()
      .split(/[^\w\u4e00-\u9fff]+/)
      .filter(Boolean)
  }

  /**
   * 这条记忆是不是"会话存档型巨物"（归档时把一大堆短时压成一条的产物）。
   *
   * 为什么需要单独认它（2026-10-18，用户提出）：这种记录**有存在价值** ——
   * 它是"整个会话的存档"，需要时应该还在。但它有几个特性会**系统性地抬高它的召回排名**：
   *   ① 全文当检索面：summary 8.7K 字符、detail 86K、tags 440 个 → 关键词命中数天然比小记录多；
   *   ② 它的每个 tag 都同时挂在别的记录上（实测"专属 tag = 0"）→ 不提供任何新入口，只是重复占位；
   *   ③ 召回要把它 8.7K 字符的 summary 整条带进上下文 → 每次命中都白付一次钱。
   * 所以：**不删它、不改它**，默认把它挡在召回之外（`includeArchives:true` 才放回），
   * 需要看时用 `open(id)` 或显式标签查 —— 错召回一次就会吃掉大量上下文。
   *
   * 判定用"体积/标记"这种可机械核对的量，不靠语义：
   *   - 显式标记 `archiveOf` 或 tag `session-archive`（新归档会打）
   *   - 历史存档（标记是后加的，按体积兜底：detail ≥ 20K 字符 或 tags ≥ 200）
   */
  isArchiveLike(m) {
    if (!m) return false
    if (m.archiveOf) return true
    const tags = m.tags || []
    if (tags.includes('session-archive') || tags.includes('compaction-snapshot')) return true
    // 打标前生成的拼接档没有 archiveOf：detail 以成员块 `[<uuid> vN]` 或
    // 任务块 `[任务 <taskId>]` 开头；只匹配开头，避免正文里出现同形文本误伤。
    if (/^\[(?:[0-9a-f-]{36} v\d+|任务 [^\]]+)\]/i.test(String(m.detail || '').trimStart())) return true
    return String(m.detail || '').length >= ARCHIVE_LIKE_DETAIL_CHARS || tags.length >= ARCHIVE_LIKE_TAGS
  }

  recall({ query, tags, taskId, sessionId, mode, limit, includeArchives = false, source, category, offset = 0, includeCandidates = false }) {
    let list = [...this.memories.values()].filter(m => m.kind !== 'task-review-event')
    list = list.filter((m) => m.source !== 'deprecated') // 废弃的错误内容不召回
    // 身份候选默认不可见：只有身份整理入口显式 includeCandidates 才读。
    if (!includeCandidates) list = list.filter((m) => !isIdentityCandidate(m))
    if (source) list = list.filter((m) => m.source === source)
    if (category) list = list.filter((m) => m.source === 'autobiography' && autobiographyCategoryOf(m) === category)
    // ★ V6-21 P2：会话存档默认不进召回（存档是给人回看的快照，不是模型查询入口）。
    if (!includeArchives) list = list.filter((m) => !this.isArchiveLike(m))
    if (taskId) {
      const tag = `${TASK_TAG_PREFIX}${taskId}`
      list = list.filter((m) => m.taskId === taskId || tagMatches(m.tags, tag))
    }
    if (tags && tags.length) {
      list = list.filter((m) => tags.every((t) => tagMatches(m.tags, t)))
    }

    // 每记忆算四个分：关键词 / 会话亲和 / 来源（dormant 降权）/ 分层
    const scored = list.map((m) => {
      let keywordScore = 0
      if (query) {
        const q = String(query).toLowerCase()
        const tokens = this.tokenize(query)
        const hay = `${m.summary} ${(m.detail || '')} ${(m.tags || []).join(' ')}`.toLowerCase()
        if (q && hay.includes(q)) keywordScore += 20
        for (const t of tokens) if (t && hay.includes(t)) keywordScore += 2
      }
      const sessionScore = sessionId && m.sessionId === sessionId ? 2 : 0
      // 「暂时无关」是会话级判断，只降权、绝不过滤：本会话内标记过=0，否则=1。
      // 它排在「关键词」「会话亲和」之后、「分层」「重要性」之前，因此只在同等相关时让位；
      // 若它比别的更相关，仍会排在前面——原始判断无关、执行中却要用到时依然召得回。
      // 换到别的会话时 dormIn 里没有它，降权自然失效，不会永久累积。
      const dormantHere = !!(sessionId && Array.isArray(m.dormIn) && m.dormIn.includes(sessionId))
      const sourceScore = dormantHere ? 0 : 1
      const layerScore = m.layer === 'short' ? 2 : m.layer === 'hot' ? 1 : 0
      // ★ 会话存档型巨物：**降权但不过滤**。关键词分先打 1/4 —— 因为它把 8.7K summary +
      //   86K detail + 440 tags 全当检索面，命中数天然虚高；不打折就会把小记录挤掉。
      const archiveLike = this.isArchiveLike(m)
      const archivePenalty = archiveLike ? 1 : 0
      const effKeyword = archiveLike ? Math.floor(keywordScore / 4) : keywordScore
      const effSession = archiveLike ? 0 : sessionScore
      return { m, keywordScore: effKeyword, sessionScore: effSession, sourceScore, layerScore, archivePenalty }
    })

    const bySession = mode === 'session'
    // mode='keyword'（默认）：有关键词匹配就只返回匹配的；无匹配则保留全部（session 亲和兜底）
    // 注意：dormant 不参与这里的过滤，只是排序靠后——保证它永远还有机会被召回。
    let filtered = scored
    if (!bySession) {
      const hasMatch = scored.some((x) => x.keywordScore > 0)
      if (hasMatch) filtered = scored.filter((x) => x.keywordScore > 0)
    }
    filtered.sort((a, b) => {
      const session = b.sessionScore - a.sessionScore
      const keyword = b.keywordScore - a.keywordScore
      const source = b.sourceScore - a.sourceScore
      const layer = b.layerScore - a.layerScore
      const salience = (SALIENCE_WEIGHT[b.m.salience] || 2) - (SALIENCE_WEIGHT[a.m.salience] || 2)
      const recency = b.m.recency - a.m.recency
      // 前两位是「谁更相关」：默认关键词优先再会话，session 模式反之。
      // 其后全是「同等条件下让位」：dormant 降权 → 分层 → 重要性 → 新旧。
      // archivePenalty：非存档=0、存档=1 → 排序时非存档（0）优先。放在"都更相关"之后，
      // 所以它只在**同等相关**时让位；比别的记录更相关时仍然排前面（降权不是封杀）。
      const archive = a.archivePenalty - b.archivePenalty
      return bySession
        ? session || keyword || source || archive || layer || salience || recency
        : keyword || session || source || archive || layer || salience || recency
    })

    const n = Math.max(1, Math.min(limit || 5, 50))
    const off = Math.max(0, Number(offset) || 0)
    // 召回阶段只返回摘要，不返回 detail（两段式第一段）
    return filtered.slice(off, off + n).map((x) => x.m).map((m) => {
      const out = {
        id: m.id,
        summary: m.summary,
        tags: m.tags,
        taskId: m.taskId,
        salience: m.salience,
        layer: m.layer,
        source: m.source,
        category: m.source === 'autobiography' ? autobiographyCategoryOf(m) : null,
        identityStatus: m.identityStatus || null,
        occurredAt: m.occurredAt || null,
        taskSummary: (m.tags || []).includes(TASK_RESULT_TAG) && (m.tags || []).includes(TASK_SUMMARY_TAG),
        dormantHere: !!(sessionId && Array.isArray(m.dormIn) && m.dormIn.includes(sessionId)),
        sessionId: m.sessionId ?? null,
        createdAt: m.createdAt,
      }
      if (m.graphId) out.graphId = m.graphId
      if (m.origin) out.origin = m.origin
      if (m.source === 'autobiography') out.originKind = m.origin?.kind || 'legacy'
      return out
    })
  }

  /**
   * 范检索：只搜摘要/tags，返回带来源与片段的候选项；不返回 detail。
   * exclude 由会话级 seen ledger 提供。
   */
  fanSearch(query, { exclude = new Set(), limit = 30, top = 3 } = {}) {
    const list = this.fansearchCorpus()
    return searchMemories(list, query, { exclude, limit, top })
  }

  fansearchCorpus() {
    return [...this.memories.values()].filter(m => m.kind !== 'task-review-event' && !this.isArchiveLike(m))
  }

  fansearchSentences() {
    return collectAssociativeSentences(this.fansearchCorpus())
  }

  /** 句子级联想：相关3 + 旁支2；mode=mechanical|embedding。 */
  async fanSearchAssociative(query, opts = {}) {
    return await searchAssociative(this.fansearchCorpus(), query, opts)
  }

  // A merged MemoryStore may retain a record absent from the latest disk image.
  // Ref reads and the integrity CLI must not infer existence from that cache.
  async readPointerView() {
    await this.saveChain
    return this._readPointerView()
  }

  async _readPointerView() {
    const view = new MemoryStore(this.dataFile, { identityConfig: this.identityConfig })
    // Replacing a file may preserve both its size and its modification time.
    // Use the same identity stamp around the read and again inside SQLite.
    function signature(file) {
      const st = statSync(file, { bigint: true, throwIfNoEntry: false })
      return st ? `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}` : 'absent'
    }
    const { arr, sig } = await view._readMemorySnapshot(() => signature(this.dataFile))
    if (sig === 'absent') throw new Error('missing memory snapshot')
    for (const record of arr) {
      if (!record || typeof record.id !== 'string' || !record.id || view.memories.has(record.id)) {
        throw new Error('memory.json 含无效或重复的记录 ID')
      }
      view.memories.set(record.id, record)
    }
    // The ordinary save path intentionally tolerates a broken tombstone table.
    // A Ref must instead fail closed. Check it even if memory.json did not change.
    const tombFile = this.tombstonePath
    const tombSig = signature(tombFile)
    if (tombSig !== 'absent') {
      const table = JSON.parse(await fs.readFile(tombFile, 'utf8'))
      if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('memory-tombstones.json 不是墓碑表')
      for (const id of Object.keys(table)) view.memories.delete(id)
    }
    for (const id of this.tombstones.keys()) view.memories.delete(id)
    // A writer can wait for SQLite while a different process retires the target.
    // Lookup is synchronous inside that transaction; fail instead of using the old view.
    const check = () => {
      if (signature(this.dataFile) !== sig || signature(tombFile) !== tombSig) {
        throw new Error('memory snapshot changed')
      }
    }
    check()
    return {
      records: view.memories,
      check,
      lookup(id) { check(); return view.memories.get(id) },
      project(record) { return view.projectOpenRecord(record) },
    }
  }

  async open(id) {
    const m = this.memories.get(id)
    if (!m) return null
    if (m.tags?.includes(TASK_GRAPH_TAG) && m.task) {
      // A UUID graph open must not let an old process write stale graph
      // contents over newly committed evidence (recency wins the merge).
      let snapshot
      try { snapshot = await this.readPointerView() } catch {
        return this.projectOpenRecord(m, false)
      }
      try {
        const projected = snapshot.project(snapshot.lookup(id))
        snapshot.lookup(id) // Validate again after synchronous evidence projection.
        return projected
      } catch { return this.projectOpenRecord(m, false) }
    }
    m.recency = Date.now()
    await this.save()
    return this.projectOpenRecord(m)
  }

  // Ref reads share the exact UUID projection, but must not write an access time
  // back over a target that another process may just have retired.
  projectOpenRecord(m, evidenceVerified = true) {
    if (!m) return null
    // Project current limits without rewriting the original write receipt.
    if (m.source === 'autobiography' && m.category === 'identity') {
      return { ...m, inject: this.injectStatus(m, { requestedCandidate: m.inject?.reason === 'requested-candidate' }) }
    }
    // ★ V6-21：任务图 open 返回**读时投影**（不写回 detail，避免副本与陈旧）。
    if ((m.tags || []).includes(TASK_GRAPH_TAG) && m.task) {
      const brief = this.renderTaskBrief(m.task.id, evidenceVerified)
      if (brief) return { ...m, detail: brief }
    }
    return m
  }

  async delete(id) {
    await this.ensureLoaded()
    // 真删除：从存储中移除（不可恢复）。
    const m = this.memories.get(id)
    if (!m) return null
    this.memories.delete(id)
    // 删掉 event 后，派生时间索引也要同步；索引本身可重建。
    if (m.source === 'autobiography' && autobiographyCategoryOf(m) === 'event') {
      this.rebuildSelfTimeline()
    }
    // ★ 墓碑（跨进程必需）：delete 是**硬删除**，磁盘上那条记录的消失本身不是"信息" ——
    //   别的进程内存里仍留着它的旧副本，下次保存时会连同它一起全量重写回来（"复活"）。
    //   墓碑就是这次删除的**事实**：合并时按墓碑过滤，旧副本就复活不了。
    //   deprecate 是软删除（改 source）→ 记录仍在，走正常合并即可，不需要墓碑。
    this.tombstones.set(id, Date.now())
    await this.save()
    return [m]
  }

  _cleanupUncited(select, annotate) {
    const run = this.saveChain.then(async () => {
      const lock = await acquireLock(this.dataFile, {
        staleMs: this.lockStaleMs, retries: this.lockRetries, backoffMs: this.lockBackoffMs, onWarn: this.onWarn,
      })
      if (!lock.ok) return null
      try {
        const snapshot = await this._readPointerView()
        const { scanned, candidates } = select(snapshot.records)
        const protectedIds = new Set([...snapshot.records.values()].flatMap(m =>
          m.task && m.tags?.includes(TASK_GRAPH_TAG) ? taskFixedTargetIds(m.task) : []))
        const deleted = candidates.filter(m => !protectedIds.has(m.id) &&
          (!this.memories.has(m.id) || JSON.stringify(this.memories.get(m.id)) === this.baseline.get(m.id)))
        if (!deleted.length) return { scanned, deleted, canceled: candidates.length }
        const prior = Object.fromEntries(this.tombstones)
        const disk = await readTombstones(this.dataFile)
        const table = mergeTombstones(prior, disk)
        for (const m of deleted) table[m.id] = Date.now()
        // Bound batch deletions so every new tombstone survives the cap.
        const capped = capTombstones(table, this.maxTombstones).table
        const actual = deleted.filter(m => Object.hasOwn(capped, m.id))
        if (!actual.length) return { scanned, deleted: [], canceled: candidates.length }
        const records = new Map(snapshot.records)
        for (const m of actual) records.delete(m.id)
        if (annotate) annotate(records, actual, protectedIds)
        const committed = new Map([...records].map(([id, record]) => [id, JSON.stringify(record)]))
        snapshot.check()
        // Tombstones are the logical commit point. If physical compaction
        // fails, restore the previous table while holding the same lock.
        await writeTombstones(this.dataFile, capped)
        try {
          await atomicWriteFile(this.dataFile, JSON.stringify([...records.values()], null, 2))
        } catch (error) {
          try { await writeTombstones(this.dataFile, disk) } catch (rollbackError) {
            this.onWarn(`[mnemos-cleanup] 墓碑恢复未确认：${rollbackError?.code || 'STORE_UNAVAILABLE'}`)
          }
          throw error
        }
        this.tombstones = new Map(Object.entries(capped))
        // A normal remember may have staged local records while cleanup was
        // awaiting I/O. Keep those without adopting absent cached records.
        for (const [id, local] of this.memories) {
          if (!this.tombstones.has(id) && JSON.stringify(local) !== this.baseline.get(id)) records.set(id, local)
        }
        this.memories = records
        this.diskSig = await this._statSig().catch(() => null)
        this.baseline = committed
        return { scanned, deleted: actual, canceled: candidates.length - actual.length }
      } catch (error) {
        this.onWarn(`[mnemos-cleanup] 自动清理未确认：${error?.code || 'STORE_UNAVAILABLE'}`)
        return null
      } finally { await releaseLock(this.dataFile, lock) }
    })
    this.saveChain = run.then(() => {}, () => {})
    return run
  }

  shortBySession() {
    // 短时记忆按会话框（sessionId）分组
    const bySession = new Map()
    for (const m of this.memories.values()) {
      if (m.layer !== 'short') continue
      if (m.source === 'validation') continue // 验证结果不归档（临时交接）
      const sid = m.sessionId || '__unassigned__'
      if (!bySession.has(sid)) bySession.set(sid, [])
      bySession.get(sid).push(m)
    }
    return bySession
  }

  autobiographyEntries() {
    // 自传体完整版（permanent 层，source=autobiography）
    return [...this.memories.values()].filter((m) => m.source === 'autobiography')
  }

  /**
   * V6-29：event 的派生时间索引。source=内部记忆，不自动注入/不自动召回；
   * 模型问“最近”时自己 recall tags:['self-timeline']（必要时 open 看 detail）。
   * 事件是真相，索引可重建；删除/新增 event 后同步刷新。
   */
  selfTimelineRecord() {
    return [...this.memories.values()].find((m) =>
      m.source !== 'deprecated' && Array.isArray(m.tags) && m.tags.includes('self-timeline-index')
    ) || null
  }

  /** 事件索引的指针：优先指向真实任务图 taskId；没有图时退回 event 记忆 id。 */
  eventRef(m) {
    if (m && m.taskId && this.findTaskGraph(m.taskId)) return m.taskId
    return m ? m.id : ''
  }

  rebuildSelfTimeline() {
    const events = this.autobiographyEntries()
      .filter((m) => autobiographyCategoryOf(m) === 'event')
      .sort((a, b) => (Number(b.occurredAt || b.createdAt) || 0) - (Number(a.occurredAt || a.createdAt) || 0))
    const fmt = (ms) => {
      const d = new Date((Number(ms) || 0) + 8 * 3600_000)
      return d.toISOString().replace('T', ' ').slice(0, 16)
    }
    const lines = events.map((m) => {
      const start = fmt(m.occurredAt || m.createdAt)
      const end = m.endedAt ? fmt(m.endedAt) : ''
      const when = end && end !== start ? `${start}→${end}` : start
      return `${when} | ${this.eventRef(m)} | ${String(m.summary || '').replace(/\s+/g, ' ').trim()}`
    })
    const now = Date.now()
    const summary = `自传体时间索引：${events.length} 条事件（${fmt(now)} 更新）`
    const detail = lines.length ? lines.join('\n') : '（暂无事件）'
    let rec = this.selfTimelineRecord()
    if (!rec) {
      rec = {
        id: randomUUID(),
        taskId: null,
        tags: ['self-timeline', 'self-timeline-index'],
        summary,
        detail,
        layer: 'permanent',
        salience: 'normal',
        recency: now,
        createdAt: now,
        version: 1,
        source: 'internal',
        dormIn: [],
        sessionId: null,
      }
      this.memories.set(rec.id, rec)
    } else {
      rec.summary = summary
      rec.detail = detail
      rec.recency = now
      if (!Array.isArray(rec.tags)) rec.tags = []
      if (!rec.tags.includes('self-timeline')) rec.tags.push('self-timeline')
      if (!rec.tags.includes('self-timeline-index')) rec.tags.push('self-timeline-index')
    }
    return rec
  }

  /** 取某个隔离验证会话写过的那条验证结论（最新一条；没有就 null）。
   *
   * 为什么需要它：新宿主（0.2.x）把 subagents 的"一次调用拿结果"改成了异步激活 ——
   * 验证子代理的结论没法再从返回值里拿。于是改成"子代理自己写进记忆 → 父会话按 sessionId 取回"。
   * 只认 `source='validation'`：这样不会误取子代理顺手写的其它记忆。
   */
  validationBySession(sessionId) {
    if (!sessionId) return null
    let best = null
    for (const m of this.memories.values()) {
      if (m.source !== 'validation' || m.sessionId !== sessionId) continue
      if (!best || (m.createdAt || 0) > (best.createdAt || 0)) best = m
    }
    return best
  }

  /** 独立 curation 子会话写回的提案（只读；不应用身份/经验变更）。 */
  curationProposalBySession(sessionId, action = null) {
    if (!sessionId) return null
    let best = null
    for (const m of this.memories.values()) {
      if (m.sessionId !== sessionId) continue
      if (m.source !== 'internal' || m.supersededBy || (m.tags || []).includes('curation-applied')) continue
      if (!(m.tags || []).includes('curation-proposal')) continue
      if (action && !(m.tags || []).includes(`curation:${action}`)) continue
      if ((m.tags || []).includes('curation:identity') && (m.tags || []).includes('curation:experience')) continue
      if (!best || (m.createdAt || 0) > (best.createdAt || 0)) best = m
    }
    return best
  }

  /**
   * 应用独立 curation proposal：身份/经验按提案变更，旧条目保留为历史版本。
   * 只做数据变更；不调用模型。proposal 必须带 curation:identity|experience。
   */
  async applyCurationProposal(proposalId, { taskId = null, childId = null, expectedAction = null, signal, deadline = Infinity } = {}) {
    await this.ensureLoaded()
    if (signal?.aborted || Date.now() >= deadline) return { ok: false, reason: '整理已取消或超时，未应用提案' }
    const proposal = this.memories.get(String(proposalId))
    if (!proposal) return { ok: false, reason: `proposal ${proposalId} 不存在` }
    if (childId !== null && proposal.sessionId !== childId) return { ok: false, reason: '提案不属于本次整理会话' }
    if (proposal.source !== 'internal' || proposal.supersededBy || !(proposal.tags || []).includes('curation-proposal')) {
      return { ok: false, reason: '不是有效的内部整理提案' }
    }
    if ((proposal.tags || []).includes('curation-applied')) {
      return { ok: false, reason: '该 proposal 已应用（idempotent guard）', revisionId: proposal.revisionId || null }
    }
    const tags = proposal.tags || []
    const actions = ['identity', 'experience'].filter(kind => tags.includes(`curation:${kind}`))
    if (actions.length !== 1) return { ok: false, reason: '提案必须指定唯一整理类目' }
    const [action] = actions
    if (expectedAction !== null && action !== expectedAction) return { ok: false, reason: '提案类目与本次整理请求不符' }
    let data
    try { data = JSON.parse(String(proposal.detail || '')) } catch { return { ok: false, reason: 'proposal detail 不是合法 JSON' } }
    if (!data || typeof data !== 'object' || Array.isArray(data) || (data.action != null && data.action !== action)) {
      return { ok: false, reason: '提案正文类目或结构与整理请求不符' }
    }
    const eligible = [...this.memories.values()].filter(m => eligibleForCuration(m, action))
    try { checkCurationOperations(data, eligible, action) } catch (error) {
      return { ok:false, reason: error.message === 'CURATION_SHAPE_INVALID' ? '整理提案操作格式无效' : '整理引用不再有效或操作冲突，未应用' }
    }
    const now = Date.now()
    const originGraph = taskId ? this.findTaskGraph(taskId) : null
    const origin = originGraph
      ? { kind: 'task', taskId, graphId: originGraph.id }
      : { kind: 'curation', proposalId }
    const taskTags = originGraph ? [`${TASK_TAG_PREFIX}${taskId}`, 'task'] : []
    const old = new Map(eligible.filter(m => m.identityStatus !== 'candidate').map(m => [m.id, m]))
    const snapshotOf = (m) => ({
      id: m.id, summary: m.summary, detail: m.detail || '',
      tags: [...(m.tags || [])], category: m.category || null, source: m.source,
      version: m.version || 1, salience: m.salience || 'normal',
      pinned: m.pinned === true, rank: m.rank ?? null,
    })
    const beforeSnapshot = new Map([...old].map(([id, m]) => [id, snapshotOf(m)]))
    const retired = new Set()
    const newRecords = []
    const makeRecord = (summary, why, evidenceIds = [], kind = null) => {
      // 身份两层（2026-11-16）：提案必须指明这条进哪一层（portrait/rule），缺省按 rule 处理。
      const identityKind = action === 'identity'
        ? (kind === IDENTITY_KIND_PORTRAIT ? IDENTITY_KIND_PORTRAIT : IDENTITY_KIND_RULE)
        : null
      const kindTag = identityKind ? [IDENTITY_KIND_TAG[identityKind]] : []
      const rec = {
        id: randomUUID(),
        taskId: originGraph ? taskId : null,
        tags: [action, 'curated', ...taskTags, ...(action === 'experience' ? ['important-experience'] : []), ...kindTag],
        summary: String(summary || '').trim(),
        detail: `由 curation proposal ${proposalId} 生成。\nwhy：${why || '（未注明）'}\n证据：${(evidenceIds || []).join(', ') || '（未注明）'}`,
        layer: 'permanent',
        salience: 'high',
        recency: now,
        createdAt: now,
        version: 1,
        source: 'autobiography',
        category: action,
        identityStatus: action === 'identity' ? 'core' : undefined,
        identityKind: identityKind || undefined,
        pinned: action === 'experience' ? true : undefined,
        rank: action === 'experience' ? 5 : undefined,
        origin,
        dormIn: [],
        sessionId: proposal.sessionId || null,
      }
      this.memories.set(rec.id, rec)
      newRecords.push(rec)
      return rec
    }
    // 先做预算/上限预检（不产生半提交）
    const planned = []
    const affected = new Set()
    const removed = new Set((data.remove || []).map(String))
    for (const x of data.replace || []) {
      if (x && x.id) { affected.add(String(x.id)); planned.push(String(x.summary || '').trim()) }
    }
    for (const x of data.merge || []) {
      for (const id of x.from || []) affected.add(String(id))
      planned.push(String(x.summary || '').trim())
    }
    for (const x of data.add || []) planned.push(String(x.summary || '').trim())
    const unaffected = [...old.values()].filter((m) => !affected.has(m.id) && !removed.has(m.id))
    const finalCount = unaffected.length + planned.length
    if (action === 'identity') {
      // 分层预检（2026-11-16）：两层各自独立预算，互不侵占；
      // 超限时**必须**报出是哪一层不够，并给出该层可单独扩容的配置名。
      const poolOf = (m) => (m && (m.identityKind || identityKindOf(m))) || IDENTITY_KIND_RULE
      const pools = {
        [IDENTITY_KIND_PORTRAIT]: 0,
        [IDENTITY_KIND_RULE]: 0,
      }
      for (const m of unaffected) {
        if (isIdentityPointer(m)) continue
        pools[poolOf(m)] += String(m.summary || '').length
      }
      for (const x of data.replace || []) {
        if (!x || !x.id) continue
        const orig = old.get(String(x.id))
        const kind = x.kind === IDENTITY_KIND_PORTRAIT || x.kind === IDENTITY_KIND_RULE
          ? x.kind
          : poolOf(orig)
        pools[kind] += String(x.summary || '').trim().length
      }
      for (const x of data.merge || []) {
        const first = (x && x.from || [])[0]
        const orig = first ? old.get(String(first)) : null
        const kind = x.kind === IDENTITY_KIND_PORTRAIT || x.kind === IDENTITY_KIND_RULE
          ? x.kind
          : poolOf(orig)
        pools[kind] += String(x && x.summary || '').trim().length
      }
      for (const x of data.add || []) {
        // 提案必须显式带 kind；缺省入约束层（与 identityKindOf 的缺省一致）
        const kind = x && x.kind === IDENTITY_KIND_PORTRAIT ? IDENTITY_KIND_PORTRAIT : IDENTITY_KIND_RULE
        pools[kind] += String(x && x.summary || '').trim().length
      }
      for (const kind of [IDENTITY_KIND_PORTRAIT, IDENTITY_KIND_RULE]) {
        const cap = identityBudgetOf(kind, this.identityConfig)
        const total = pools[kind]
        if (total > cap) {
          return {
            ok: false,
            reason: `${IDENTITY_KIND_LABEL[kind]} 层预算不足：${total} > ${cap}` +
              `（可用 ${identityBudgetConfigKey(kind)} 单独扩容，另一层不受影响）`,
            layer: kind,
            layerLabel: IDENTITY_KIND_LABEL[kind],
            configKey: identityBudgetConfigKey(kind),
            used: total,
            budget: cap,
          }
        }
      }
    }
    // 经验数量上限不再在 apply 强制降级/拒绝；筛选不改变其它经验的身份，
    // 旧经验只在 merge 时降级为普通记忆。上限只用于紧凑注入选择。
    const retire = (m, newId = null, asOrdinary = false) => {
      if (!m) return
      retired.add(m.id)
      m.version = (m.version || 1) + 1
      m.recency = now
      if (asOrdinary) {
        // 只有 merge 会走到这里：旧经验被合并进新经验，降级为普通记忆并保留 supersededBy
        m.source = 'internal'
        if (newId) m.supersededBy = newId
        delete m.category
        delete m.identityStatus
        delete m.pinned
        delete m.rank
        m.tags = (m.tags || []).filter((t) => !['identity', 'experience', 'important-experience', 'important'].includes(t))
        if (!m.tags.includes(`${action}-history`)) m.tags.push(`${action}-history`)
      } else {
        // remove/replace：只做 soft delete，不改 source=internal，避免筛选把重要经验降成普通记忆
        m.source = 'deprecated'
        if (newId) m.supersededBy = newId
        if (!m.tags.includes(`${action}-history`)) m.tags.push(`${action}-history`)
      }
    }
    for (const x of data.replace || []) {
      if (!x || !x.id) continue
      const oldRec = old.get(String(x.id))
      // 没显式给 kind 时继承原条目所在的层，避免"替换一条约束却掉进画像层"
      const kind = x.kind || (oldRec && (oldRec.identityKind || identityKindOf(oldRec)))
      const rec = makeRecord(x.summary, x.why, x.evidenceIds, kind)
      retire(oldRec, rec.id)
    }
    for (const x of data.merge || []) {
      if (!x) continue
      const first = (x.from || [])[0]
      const firstRec = first ? old.get(String(first)) : null
      const kind = x.kind || (firstRec && (firstRec.identityKind || identityKindOf(firstRec)))
      const rec = makeRecord(x.summary, x.why, x.evidenceIds, kind)
      for (const id of x.from || []) retire(old.get(String(id)), rec.id, true)
    }
    for (const x of data.add || []) {
      if (!x) continue
      // 提案必须带 kind；缺省 rule（与 identityKindOf 一致）
      makeRecord(x.summary, x.why, x.evidenceIds, x.kind)
    }
    for (const id of data.remove || []) {
      retire(old.get(String(id)), null, false)
    }
    const revision = {
      id: randomUUID(),
      taskId: null,
      tags: [`${action}-revision`, 'curation-revision', `curation:${action}`],
      summary: `${action} 整理 revision：${String(proposal.summary || '').slice(0, 60)}`,
      detail: JSON.stringify({
        proposalId, at: new Date(now).toISOString(), action,
        before: [...beforeSnapshot.values()],
        after: newRecords.map(snapshotOf),
        retired: [...retired],
        operations: { keep: data.keep || [], replace: data.replace || [], merge: data.merge || [], add: data.add || [], remove: data.remove || [] },
      }, null, 2),
      layer: 'permanent',
      salience: 'high',
      recency: now,
      createdAt: now,
      version: 1,
      source: 'internal',
      sessionId: proposal.sessionId || null,
    }
    this.memories.set(revision.id, revision)
    proposal.tags = [...new Set([...(proposal.tags || []), 'curation-applied'])];
    proposal.appliedAt = now
    proposal.revisionId = revision.id
    proposal.version = (proposal.version || 1) + 1
    proposal.recency = now
    this.rebuildSelfTimeline()
    await this.save()
    return { ok: true, action, proposalId: proposal.id, revisionId: revision.id, before: old.size, after: newRecords.length, retired: [...retired] }
  }

  /**
   * 自传体紧凑版：按类目给出摘要，受**字符预算**约束。
   *
   * 类目与优先级（高→低）：决策 decision > 能力 ability > 事件 event > 其他。
   * 「其他」是 F-4 的**代码兜底**：permanent 层但**没带**这三类标签的条目
   * 以前被**静默丢弃**（无计数无告警；实测现行库 10 条永久层里有 1 条永不注入）。
   * 现在按 recency 排进「其他」，同样受预算约束 —— 不再消失。
   *
   * ★ 三条规则（F-6 / F-7，都是拿真实数据换来的）：
   *   ① 某条放不下时**跳过它继续试下一条**（`continue`，不是 `break`）——
   *      以前一条超长 summary 会让它后面**本可以放得下的小条目**全部被放弃。
   *   ② 每个**出现过的**类目先拿一份**保底配额**（floor），再按优先级分剩余预算 ——
   *      否则决策能 100% 占满预算，能力/事件即使存在也永远拿不到一个字。
   *      「出现过的」是关键：空类目不占额度，预算不会被浪费在没人排队的窗口上。
   *   ③ 装不下就跳过，`used` 永远不会被任何一条撑破预算。
   *
   * ⑨ 「其他」是兜底，**排在最后**（优先级最低）。注意**实际行为**：floor 是对 `CATS` 里
   *     **每个非空类目**发的，`other` 也在其中 —— 所以「其他」非空时**同样**拿到那份保底配额，
   *     只是它的条目永远排在最后竞争剩余预算。这条注释以前写成"没有保底配额"，**与实现不符**
   *     （2026-10-17 千问评审在文档里抓到同一句，回头核对源码才发现注释先错、文档跟着抄）。
   *     若以后真要让它零配额，改这里的同时必须改 CATS/floor 分配并补测试 —— 别只改注释。
   *
   * @param {{budget?:number, floorRatio?:number, floorMin?:number}} [o]
   * @returns {{entries:{category:string,label:string,summary:string}[],
   *            used:number, budget:number, unselected:number,
   *            unselectedByCategory:{ability:number,event:number,other:number}}}
   *   `unselected` 与 `unselectedByCategory` 供调用方统计，不拼入固定提示。
   */
  autobiographyCompact({ budget = 2000, floorRatio = 0.15, floorMin = 200 } = {}) {
    // 类目定义。`other` 是兜底类目：只要带了三类标签里**任意一个**就不算其他。
    const CATS = [
      { key: 'identity', label: '身份', tag: 'identity' },
      { key: 'decision', label: '决策', tag: 'decision' },
      { key: 'ability', label: '能力', tag: 'ability' },
      { key: 'experience', label: '经验', tag: 'experience' },
      { key: 'event', label: '事件', tag: 'event' },
      { key: 'other', label: '其他', tag: null },
    ]
    const TAGGED = ['identity', 'decision', 'ability', 'experience', 'event']
    const cap = Math.max(0, Number(budget) || 0)

    /** 某个类目的条目，按 recency 从新到旧。 */
    const entriesFor = (cat) => {
      const list = [...this.autobiographyEntries()].filter((m) => !isIdentityCandidate(m))
      if (cat.tag) {
        return list
          .filter((m) => (m.tags || []).includes(cat.tag))
          .sort((a, b) => b.recency - a.recency)
      }
      // 其他 = 三类标签一个都没有（不会重复计入前三个类目）
      return list
        .filter((m) => !TAGGED.some((t) => (m.tags || []).includes(t)))
        .sort((a, b) => b.recency - a.recency)
    }

    const pending = new Map() // key → 尚未取用的条目（从新到旧）
    for (const c of CATS) pending.set(c.key, entriesFor(c))

    // ── 保底配额（F-7）：只给**非空**类目 ──
    // 为什么各类**独立**取 floor、而不是约束"总和不超预算"：能力/事件通常只有 1~2 条，
    // 若为了"总和恰好装得下"把它们中的一个挤成 0，就等于又回到"决策吃光预算"。
    // 单类上限 25% 保证 floor 自己不会把预算吃穿（4 类 × 25% = 100%）；
    // 4 类同时取 floor 时和可能 > 预算，那也没关系：装不下的会被预算挡住，
    // 且**下一轮 relaxed 会把额度放开**，剩余预算一定有人能用掉（实测见测试 93）。
    const floor = Math.min(
      Math.max(0, cap * floorRatio),
      Math.max(0, floorMin),
      Math.floor(cap * 0.25)
    )
    const allocated = new Map()
    for (const c of CATS) {
      allocated.set(c.key, floor > 0 && pending.get(c.key).length > 0 ? floor : 0)
    }

    const result = []
    const usedIds = new Set()
    let used = 0
    const remaining = () => cap - used
    // 当前这一类在本轮还能用多少额度：拿到配额的类目受 `used额度+配额` 限制，
    // 没拿到的类目只受总预算。配额一旦用完，多出来的额度自然流回按优先级分配。
    const softCapFor = (key) =>
      allocated.get(key) > 0 ? used + allocated.get(key) : cap

    // 轮转式填充：每一轮按优先级过一遍类目、每类推进一条。
    // 为什么不"先填满决策再轮到能力"：那样决策会一直吃到预算见底，
    // 轮到能力时已经没有空间 —— 配额就形同虚设（测试 92 正是在构造这个场景）。
    //
    // ★ 第二阶段（relaxed）是必须的，否则配额会**帮倒忙**：
    //   若某类目的队首条目比它自己的配额还长（很常见：一条 100 字决策 vs 75 字配额），
    //   严格额度会让它被跳过 —— 若此时**别的类目都取不出东西了**，
    //   那 75 字的额度就白白浪费（预算还剩 400 却只注入了 1 个字）。
    //   所以：本轮如果**所有**类目都取不出（=剩下的额度谁也拿不走），
    //   就放弃额度上限，让最高优先级的类目先把剩余预算用掉 —— 不浪费预算、也不空转。
    let relaxed = false
    while (remaining() > 0) {
      let progressed = false
      // ★ 记「**类目**是否全被挡」，不是「被挡了几条」—— 这里踩过一次：
      //   用条数比 `present`（类目数）时，一个类目里的多条会把它顶到 > present，
      //   于是 relaxed 那一轮**永远进不去**，配额就成了硬墙（预算还剩一大半却停止注入）。
      const blockedCategories = new Set()
      let present = 0
      // 本轮每类的**游标**：放不下就往前挪一条继续试 —— 这才是 F-6 的完整语义。
      // （只在"账本"上挪，真取用时才 `splice` 出队；没取用的条目仍算 unselected。）
      const cursor = new Map()
      for (const c of CATS) {
        const list = pending.get(c.key)
        if (list && list.length) { present++; cursor.set(c.key, 0) }
      }
      for (const c of CATS) {
        if (!cursor.has(c.key)) continue
        const list = pending.get(c.key)
        // 本轮每类**至多推进一条** —— 这样配额才能保证"各类轮流"，而不是被最高优先级一口气吃穿。
        for (let guard = 0; guard < list.length; guard++) {
          const at = cursor.get(c.key)
          if (at >= list.length) break
          const m = list[at]
          const text = m.summary || ''
          // ★ 放不下就**跳过这一条**试下一条（F-6）——
          //   旧实现 `break` 跳出的是**整个类目/整轮**：一条超长 summary 会让它后面的
          //   小条目**全部被放弃**（实测：`[小, 大, 小]` 只剩第一个小）。
          const tooBig = text.length > remaining()
          const overQuota = !relaxed && used + text.length > softCapFor(c.key)
          if (tooBig || overQuota) {
            blockedCategories.add(c.key)
            cursor.set(c.key, at + 1) // 跳过它继续试下一条
            continue // ★F6-KEEP
          }
          list.splice(at, 1)
          result.push({ category: c.key, label: c.label, summary: text, id: m.id })
          usedIds.add(m.id)
          used += text.length
          progressed = true
          break // 本轮这一类到此为止（下一条下一轮再说）
        }
      }
      if (!progressed) {
        // 谁都没取到：若**每个有内容的类目**都被挡，说明是**配额**挡的（不是真装不下）
        // → 放开配额上限再试一轮，让最高优先级把剩余预算用掉（不浪费、也不空转）。
        if (!relaxed && present > 0 && blockedCategories.size === present) { relaxed = true; continue }
        break // 有类目的条目真装不下、且没有别的类目在等 → 到此为止（不空转）
      }
      relaxed = false // 真的取出了东西 → 下一轮恢复配额约束（配额继续起作用）
    }

    // ── 按类目统计未选条目，用**对象身份**判定 ──
    // 不用"比对摘要文本"：两条摘要恰好相同（"无。"这类）时文本比对会数错，身份不会。
    // ★ V6-29：decision 也计入；身份候选不参与（它们本来就不该注入/召回）。
    const unselectedByCategory = { identity: 0, decision: 0, ability: 0, experience: 0, event: 0, other: 0 }
    for (const m of this.autobiographyEntries()) {
      if (usedIds.has(m.id)) continue
      if (isIdentityCandidate(m)) continue
      const tags = m.tags || []
      const key = tags.includes('identity')
        ? 'identity'
        : tags.includes('decision')
          ? 'decision'
          : tags.includes('experience')
            ? 'experience'
            : tags.includes('ability')
              ? 'ability'
              : tags.includes('event') ? 'event' : 'other'
      unselectedByCategory[key]++
    }
    const unselected = Object.values(unselectedByCategory).reduce((a, b) => a + b, 0)
    return { entries: result, used, budget: cap, unselected, unselectedByCategory }
  }

  /**
   * V6-29 影子版：新固定注入算法（尚未接入 buildSelfText）。
   * 目的：先与旧 compact 并存、用测试/影子比较验证，确认后再切换。
   * - identity-core：800 内全部；candidate 不参与
   * - 最近 3 条 decision：按 createdAt
   * - 最多 5 条 important experience：pinned / important-experience tag
   * - event/other 不固定；unselected 计入全部类目
   */
  autobiographyCompactV2({
    portraitBudget = identityBudgetOf(IDENTITY_KIND_PORTRAIT, this.identityConfig),
    ruleBudget = identityBudgetOf(IDENTITY_KIND_RULE, this.identityConfig),
    recentDecisions = DEFAULT_RECENT_DECISION_COUNT,
    maxExperiences = DEFAULT_IMPORTANT_EXPERIENCE_COUNT,
  } = {}) {
    // 两层各自独立预算（2026-11-16）：画像与约束互不侵占，各自按自己的 cap 截断。
    const caps = {
      [IDENTITY_KIND_PORTRAIT]: Math.max(0, Number(portraitBudget) || 0),
      [IDENTITY_KIND_RULE]: Math.max(0, Number(ruleBudget) || 0),
    }
    const usedByKind = { [IDENTITY_KIND_PORTRAIT]: 0, [IDENTITY_KIND_RULE]: 0 }
    const all = this.autobiographyEntries().filter((m) =>
      m.source === 'autobiography' && !isIdentityCandidate(m) && m.source !== 'deprecated'
    )
    const catOf = (m) => autobiographyCategoryOf(m)
    const labelOf = { identity: '身份', decision: '决策', experience: '经验', event: '事件', other: '其他' }
    const entries = []
    const selected = new Set()

    const identity = all.filter((m) => catOf(m) === 'identity')
      .sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || ((a.createdAt || 0) - (b.createdAt || 0)))
    // 指针不占任何池子，但仍进入固定注入。
    for (const m of identity) {
      if (!isIdentityPointer(m)) continue
      entries.push({ category: 'identity', label: labelOf.identity, summary: String(m.summary || ''), id: m.id })
      selected.add(m.id)
    }
    // 内容条目按层入池：各层只跟自己的 cap 比，装不下就跳过（不跨层借额度）。
    for (const m of identity) {
      if (isIdentityPointer(m)) continue
      const kind = m.identityKind || identityKindOf(m)
      const text = String(m.summary || '')
      if (usedByKind[kind] + text.length > caps[kind]) continue
      usedByKind[kind] += text.length
      entries.push({ category: 'identity', label: labelOf.identity, kind, summary: text, id: m.id })
      selected.add(m.id)
    }

    const decisions = all.filter((m) => catOf(m) === 'decision')
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, Math.max(0, Number(recentDecisions) || 0))
    for (const m of decisions) {
      entries.push({ category: 'decision', label: labelOf.decision, summary: String(m.summary || ''), id: m.id })
      selected.add(m.id)
    }

    const experiences = all.filter((m) => catOf(m) === 'experience')
      .filter((m) => m.pinned === true || (m.tags || []).includes('important-experience') || Number(m.rank) > 0)
      .sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) ||
        (Number(b.rank) || 0) - (Number(a.rank) || 0) ||
        (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, Math.max(0, Number(maxExperiences) || 0))
    for (const m of experiences) {
      entries.push({ category: 'experience', label: labelOf.experience, summary: String(m.summary || ''), id: m.id })
      selected.add(m.id)
    }

    const unselectedByCategory = { identity: 0, decision: 0, experience: 0, event: 0, other: 0 }
    // 分层统计：某层装不下时，注入侧要能报出"是哪一层不够"，而不是笼统一句"身份超预算"。
    const unselectedByIdentityKind = { [IDENTITY_KIND_PORTRAIT]: 0, [IDENTITY_KIND_RULE]: 0 }
    for (const m of all) {
      if (!selected.has(m.id)) {
        unselectedByCategory[catOf(m)] += 1
        if (catOf(m) === 'identity') {
          unselectedByIdentityKind[m.identityKind || identityKindOf(m)] += 1
        }
      }
    }
    const unselected = Object.values(unselectedByCategory).reduce((a, b) => a + b, 0)
    return {
      entries,
      used: entries.reduce((n, e) => n + e.summary.length, 0),
      // 兼容旧字段（identityUsed/identityBudget 现在表示两层合计），同时给出分层数
      identityUsed: usedByKind[IDENTITY_KIND_PORTRAIT] + usedByKind[IDENTITY_KIND_RULE],
      identityBudget: caps[IDENTITY_KIND_PORTRAIT] + caps[IDENTITY_KIND_RULE],
      portraitUsed: usedByKind[IDENTITY_KIND_PORTRAIT],
      portraitBudget: caps[IDENTITY_KIND_PORTRAIT],
      ruleUsed: usedByKind[IDENTITY_KIND_RULE],
      ruleBudget: caps[IDENTITY_KIND_RULE],
      unselected,
      unselectedByCategory,
      unselectedByIdentityKind,
      candidates: this.autobiographyEntries().filter((m) => isIdentityCandidate(m)).length,
    }
  }

  /**
   * 归档某会话的短时记忆 → 一条长期。
   *
   * ★ 归档闸门（2026-10-17）：受保护记录（外部信息隔离验证 / 未收尾任务）**不参与归档**，
   *   原样留在短时层；其余照旧归档。闸门放在这里 = `mnemos_consolidate` 与两条心跳归档路径
   *   **一次覆盖**（它们都走这个函数）。
   *
   * @param report 可选：被填入 `{ total, protected, archived }`，供工具如实说明"为什么没归档它"
   * @returns 归档出的长期记录；**没有任何可归档记录时返回 null**
   */
  async archiveSession(sessionId, newSummary, report = null) {
    await this.ensureLoaded()
    // 归档：把某会话框的短时记忆合并为长期。
    // ★ F-5：`null` 会话必须退化为 `'__unassigned__'` 分组 —— 与 shortBySession() 的口径一致。
    //   以前写成 `(m.sessionId || '__unassigned__') === sessionId`，`sessionId=null` 时
    //   永远匹配不上 → 返回 null → 工具回执谎报"没有可归档的短时记忆"，
    //   而记录其实都在 `__unassigned__` 组里（真实可达：现行库 28/197 条 sessionId 为 null）。
    const scope = sessionId || '__unassigned__'
    const openTaskIds = collectOpenTaskIds(this.memories.values())
    const inScope = [...this.memories.values()].filter(
      (m) => m.layer === 'short' && (m.sessionId || '__unassigned__') === scope
    )
    const group = inScope.filter((m) => !isArchiveProtected(m, openTaskIds))
    // ★ V6-21 P2：会话存档要"完整"到任务层面 —— 把该会话**已收尾、尚未入过档**的 task-result
    //   作为"任务"一节收进来。只收任务结论，不复制成员正文（成员在收尾时已经转 cold）。
    // ★ 2026-10-29：绝不能把 archive 自己（archiveOf/session-archive）再当 task-result 收进来；
    //   旧实现会在每次归档时把上一次 archive 递归复制进下一次，造成 detail 越滚越大。
    const taskResults = [...this.memories.values()].filter(
      (m) =>
        (m.layer === 'hot' || m.layer === 'permanent') &&
        (m.tags || []).includes(TASK_RESULT_TAG) &&
        !m.archiveOf &&
        !(m.tags || []).includes('session-archive') &&
        (m.sessionId || '__unassigned__') === scope &&
        m.archivedIn !== scope
    )
    if (report && typeof report === 'object') {
      report.total = inScope.length
      report.protected = inScope.length - group.length
      report.archived = group.length
      report.tasks = taskResults.length
    }
    if (group.length === 0 && taskResults.length === 0) return null

    const summary =
      newSummary ||
      [...group, ...taskResults].map((m) => m.summary).filter(Boolean).join('；')
    const groupDetail = group.map((m) => `[${m.id} v${m.version}] ${m.detail || ''}`).join('\n\n')
    const taskDetail = taskResults
      .map((m) => `[任务 ${m.taskId || '?'}] ${m.summary}\n${m.detail || ''}`)
      .join('\n\n')
    const detail = [groupDetail, taskDetail].filter(Boolean).join('\n\n')
    const tags = [...new Set([...group, ...taskResults].flatMap((m) => m.tags || []))]
    const maxWeight = [...group, ...taskResults].reduce(
      (a, m) => Math.max(a, SALIENCE_WEIGHT[m.salience] || 2),
      0
    )
    const salience =
      Object.keys(SALIENCE_WEIGHT).find((k) => SALIENCE_WEIGHT[k] === maxWeight) || 'normal'
    const now = Date.now()

    // 每个 scope 只保留一份会话存档：重复归档只追加到同一份，不再新建。
    const existing = [...this.memories.values()].find(
      (m) => m.archiveOf === scope && (m.tags || []).includes('session-archive') && m.source !== 'deprecated'
    )

    let consolidated
    if (existing) {
      existing.summary = String(existing.summary || '').includes(summary)
        ? existing.summary
        : [existing.summary, summary].filter(Boolean).join('；')
      existing.detail = [existing.detail, detail].filter(Boolean).join('\n\n')
      existing.tags = [...new Set([...(existing.tags || []), ...tags, 'session-archive'])]
      existing.salience = existing.salience === 'high' || salience === 'high' ? 'high' : salience
      existing.sessionId = sessionId || existing.sessionId || null
      existing.archivedIn = scope
      existing.layer = 'cold'
      existing.recency = now
      existing.version = (existing.version || 1) + 1
      consolidated = existing
    } else {
      consolidated = {
        id: randomUUID(),
        taskId: null,
        // ★ 显式标记"这条是会话存档"（2026-10-18，用户要求：这种巨物是整会话存档、有价值，只降召回优先级）。
        //   召回排序用 isArchiveLike() 认它：**新存档认标记、历史存档认体积**，两条路都在。
        archiveOf: scope,
        tags: [...new Set([...tags, 'session-archive'])],
        summary,
        detail,
        // 存档本身是冷存；不再以 hot 身份进入 recall/下一轮归档。
        layer: 'cold',
        salience,
        recency: now,
        createdAt: now,
        version: 1,
        source: 'internal',
        sessionId: sessionId || null,
        archivedIn: scope,
        scope, // 供回执如实说明"归到哪个作用域"（null 会话 → '__unassigned__'）
      }
      this.memories.set(consolidated.id, consolidated)
    }

    // 原始记录降为冷存储、版本递增（保留，不删除）
    for (const m of group) {
      m.layer = 'cold'
      m.version += 1
    }
    // 任务结论只记"已入过档"（保持原层：图/召回仍可指向它），避免下次归档重复收。
    for (const m of taskResults) m.archivedIn = scope
    await this.save()
    return consolidated
  }

  async decay({ thresholdMs = 7 * 24 * 3600 * 1000 } = {}) {
    await this.ensureLoaded()
    // 衰减 = 降权：hot 记忆闲置超过阈值 → 降为 cold（保留，不删除）
    const now = Date.now()
    let demoted = 0
    for (const m of this.memories.values()) {
      if (m.layer === 'hot' && now - (m.recency || m.createdAt) > thresholdMs) {
        m.layer = 'cold'
        m.version += 1
        demoted++
      }
    }
    if (demoted > 0) await this.save()
    return { demoted }
  }

  /**
   * ★ 外部信息隔离验证记录的**有界化**（2026-10-17 用户提出）：这类记录受归档闸门保护、
   *   **永远不进长期**，所以如果不销毁就会无限堆积（现在只有 7 条、约 1 条/天，但那是机制缺陷，
   *   不是"刚好没长"）。
   *
   * 规则：**同时满足"不在最近 keepRecent 条内"且"超过 keepMs"** 才销毁（双条件 = 双保险）；
   *   其余保留。自动销毁还需在写锁内确认没有固定证据引用，并保留墓碑。
   *
   * 为什么不"归档为长期"：那正好违反"只存短期、不转长期"，而且 cold 记录照样会被召回（噪音）。
   * 为什么销毁要留台账：销毁不可逆，至少要让"删过什么"可查 —— 往 `validation-prune.jsonl`
   *   （与 memory.json 同级）追加一行 id / 时间 / 摘要首段 / 字符数。
   *
   * @param opts.keepRecent 保留最近多少条（默认 50）
   * @param opts.keepMs     保留多少毫秒内的（默认 7 天）
   * @param opts.now        可注入的"当前时间"（测试用）
   * @returns {{scanned:number, deleted:number, kept:number, auditFile:string|null}}
   */
  async pruneValidation({
    keepRecent = DEFAULT_VALIDATION_KEEP_RECENT,
    keepMs = DEFAULT_VALIDATION_KEEP_MS,
    now = Date.now(),
    audit = true,
  } = {}) {
    await this.ensureLoaded()
    const result = await this._cleanupUncited(records => {
      const list = [...records.values()].filter(m => m.source === 'validation')
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return { scanned: list.length, candidates: list.filter((m, i) =>
        !(i < keepRecent) && !(now - (m.createdAt || m.recency || 0) < keepMs)) }
    })
    const scanned = result?.scanned ?? [...this.memories.values()].filter(m => m.source === 'validation').length
    const doomed = result?.deleted || []

    let auditFile = null
    if (doomed.length && audit && typeof this.dataFile === 'string' && this.dataFile) {
      auditFile = path.join(path.dirname(this.dataFile), 'validation-prune.jsonl')
      const lines = doomed
        .map((m) =>
          JSON.stringify({
            t: Date.now(),
            id: m.id,
            createdAt: m.createdAt ?? null,
            summary: String(m.summary || '').slice(0, 120),
            detailChars: String(m.detail || '').length,
            reason: 'validation-record-beyond-window',
          })
        )
        .join('\n')
      try {
        await fs.appendFile(auditFile, lines + '\n', 'utf8')
      } catch {
        auditFile = null // 台账写不了不阻塞销毁本身（但回执里如实为 null）
      }
    }
    return { scanned, deleted: doomed.length, kept: scanned - doomed.length, auditFile }
  }

  /* ───────────────── 任务图（多 agent 协作的协调中枢，2026-10-17 定稿）─────────────────
   *
   * 形状（用户拍板）：
   *   主模型派活前 `openTask` 写一张图（taskId + 各分工 id/内容）→ 派活只把**图的记忆 id** 交给子代理
   *   → 子代理把交接结论写成**短时记忆**（tags 必含 `task:<id>` 与 `assign:<分工id>`）并把
   *   `{handoffId, status}` 回执给主模型 → 主模型 `updateTask` 把回执填进图（**唯一写者** → 无并发冲突）
   *   → `closeTask` 按 taskId 汇成一条长期结论，未完成的如实标，**scratch 默认丢弃**。
   *
   * 为什么图和状态只允许主模型写：并发更新同一条记录会丢更新（store 的合并是**按整条记录**的），
   * 单写者是这里唯一能保证"回执不丢"的简单做法。
   */

  /** 找到一张任务图（open 或 closed 都算）。 */
  findTaskGraph(taskId, records = this.memories) {
    const tag = `${TASK_TAG_PREFIX}${taskId}`
    for (const m of records.values()) {
      const tags = m.tags || []
      if (tags.includes(TASK_GRAPH_TAG) && tagMatches(tags, tag) && m.task) return m
    }
    return null
  }

  /** 找到一张**未收尾**的任务图（按 taskId）。 */
  findOpenTask(taskId) {
    const g = this.findTaskGraph(taskId)
    return g && (g.tags || []).includes(TASK_OPEN_TAG) ? g : null
  }

  /** 当前会话的未收尾任务图（用于 curation 自动绑 origin）。 */
  findOpenTaskBySession(sessionId) {
    if (!sessionId) return null
    for (const m of this.memories.values()) {
      const tags = m.tags || []
      if (!tags.includes(TASK_GRAPH_TAG) || !tags.includes(TASK_OPEN_TAG) || !m.task) continue
      if (m.sessionId === sessionId) return m
    }
    return null
  }

  /** 任务图的展示文本（每次更新后重渲染，让 recall 一眼看到进度）。 */
  renderTaskGraph(task) {
    const lines = [`目标：${task.goal}`, '分工：']
    if (task.checkpointOf) lines.splice(1, 0, `父任务：${task.checkpointOf.taskId} · 分工 ${task.checkpointOf.assign}`)
    for (const a of task.assignments || []) {
      lines.push(
        `- ${a.id}［${a.status}］${a.task}` + taskCheckpointLabel(a) +
          (a.handoffId ? ` → handoff ${a.handoffId}` : '') +
          (a.note ? `（${a.note}）` : '')
      )
    }
    if (task.review?.gates?.length) {
      lines.push(`评审计划：${task.review.planStatus}`)
      for (const gate of task.review.gates) lines.push(reviewGateLine(task.review, gate))
    }
    if (task.links?.length) lines.push(`前序：${task.links.map((l) => `${l.taskId}（${l.relation}）`).join('、')}`)
    if (task.done?.length) lines.push(`已完成：${task.done.length} 条`)
    if (task.uses?.length) lines.push(`依赖：${task.uses.length} 条`)
    if (task.notes) lines.push(`备注：${task.notes}`)
    lines.push(`任务 id：${task.id}（${task.reclaimedAt != null ? '未收尾，已归档' : '未收尾'}）`)
    return lines.join('\n')
  }

  /**
   * 开一张任务图。**只该由主模型调用。**
   * @returns `{ok:true, taskId, graphId, assignments}` 或 `{ok:false, reason}`
   */
  async openTask({ goal, assignments = [], reviewGates = [], notes = '', links = [], checkpointOf, sessionId = null } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    await this.ensureLoaded()
    let checkpoint = null
    if (checkpointOf !== undefined) {
      const { taskId, assign } = checkpointOf ?? {}
      const parent = typeof taskId === 'string' ? this.findOpenTask(taskId) : null
      if (!sessionId || !parent?.sessionId || parent.sessionId === sessionId ||
          !parent.task.assignments.some(a => a.id === assign && a.checkpointRequired === true &&
            (!a.workerSessionId || a.workerSessionId === sessionId))) {
        return { ok: false, reason: '子图需要独立会话及有效的父图分工' }
      }
      const existing = [...this.memories.values()].find(m => m.sessionId === sessionId &&
        m.source !== 'deprecated' && !m.supersededBy && m.tags?.includes(TASK_GRAPH_TAG) && m.tags.includes(TASK_OPEN_TAG) &&
        m.task?.checkpointOf?.taskId === taskId && m.task.checkpointOf.assign === assign && !m.task.closedAt && !m.task.reclaimedAt)
      if (existing) return { ok: true, taskId: existing.task.id, graphId: existing.id, ownerSession: sessionId }
      checkpoint = { taskId, assign }
    }
    const g = String(goal || '').trim()
    if (!g) return { ok: false, reason: 'goal 不能为空' }
    const normalizedReview = normalizeReviewGates(reviewGates)
    if (!normalizedReview.ok) return normalizedReview
    const cleaned = []
    for (const a of Array.isArray(assignments) ? assignments : []) {
      const id = String(a?.id || '').trim()
      const taskText = String(a?.task || '').trim()
      if (!id || !taskText) return { ok: false, reason: '每个分工都要有 id 与 task' }
      if (cleaned.some((x) => x.id === id)) return { ok: false, reason: `分工 id 重复：${id}` }
      if (a.checkpointRequired !== undefined && typeof a.checkpointRequired !== 'boolean') return { ok: false, reason: 'checkpointRequired 必须是布尔值' }
      cleaned.push({ id, task: taskText, status: 'pending', handoffId: null, note: '', ...(a.checkpointRequired === true ? { checkpointRequired: true } : {}) })
    }
    const newId = `t-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
    const now = Date.now()
    const tag = `${TASK_TAG_PREFIX}${newId}`

    // ★ V6-21：前序图链接（单向；不改旧图）。`why` 必填 —— 链接要写"为什么接上它"，
    //   不是旧图的内容摘要（旧图本身就是结论）。
    const cleanedLinks = []
    let linkTruncated = false
    for (const l of Array.isArray(links) ? links : []) {
      const targetId = String(l?.taskId || '').trim()
      if (!targetId) return { ok: false, reason: 'links 每项都要有 taskId' }
      if (targetId === newId) return { ok: false, reason: '不能链接自己' }
      if (cleanedLinks.some((x) => x.taskId === targetId)) {
        return { ok: false, reason: `links 里重复链接 ${targetId}` }
      }
      const target = this.findTaskGraph(targetId)
      if (!target) {
        return { ok: false, reason: `links 指向的 ${targetId} 不是任务图` }
      }
      const relation = String(l?.relation || 'related').trim()
      if (!TASK_LINK_RELATIONS.includes(relation)) {
        return { ok: false, reason: `links 的 relation 只能是 ${TASK_LINK_RELATIONS.join(' / ')}` }
      }
      const why = clipText(l?.why, TASK_LINK_WHY_MAX)
      if (!why.text) return { ok: false, reason: 'links 的 why 必填（为什么链接这张图）' }
      if (why.truncated) linkTruncated = true
      cleanedLinks.push({ taskId: targetId, relation, why: why.text })
    }
    if (cleanedLinks.length > TASK_LINKS_MAX) {
      return { ok: false, reason: `links 最多 ${TASK_LINKS_MAX} 条` }
    }

    const task = {
      id: newId,
      goal: g,
      notes: String(notes || ''),
      assignments: cleaned,
      done: [],
      uses: [],
      links: cleanedLinks,
      ...(checkpoint ? { checkpointOf: checkpoint } : {}),
      review: normalizedReview.review,
      openedAt: now,
      lastActivityAt: now,
    }
    const rec = {
      id: randomUUID(),
      taskId: null,
      tags: [TASK_GRAPH_TAG, TASK_OPEN_TAG, tag, 'task'],
      summary: `任务图 ${newId}：${g.slice(0, 60)}`,
      detail: this.renderTaskGraph(task),
      layer: 'short',
      salience: 'normal',
      recency: now,
      createdAt: now,
      version: 1,
      source: 'internal',
      sessionId: sessionId || null,
      task,
    }
    this.memories.set(rec.id, rec)
    await this.save()
    return {
      ok: true,
      taskId: newId,
      graphId: rec.id,
      assignments: cleaned.map((a) => a.id),
      links: cleanedLinks.map((x) => x.taskId),
      linkTruncated,
      review: normalizedReview.review
        ? { planStatus: normalizedReview.review.planStatus, gates: normalizedReview.review.gates.map((x) => x.id) }
        : null,
      ownerSession: rec.sessionId,
    }
  }

  async submitHandoff({ taskId, assign, summary, content, childGraphId, sessionId } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    await this.ensureLoaded()
    const graph = this.findOpenTask(taskId)
    const slot = graph?.task.assignments.find(a => a.id === assign)
    if (!sessionId || !graph?.sessionId || graph.sessionId === sessionId || slot?.workerSessionId !== sessionId) {
      return { ok: false, reason: '仅创建者指定的执行会话可提交交接' }
    }
    if (slot.status === 'done' || typeof summary !== 'string' || !summary.trim() || summary.length > 500 ||
        typeof content !== 'string' || !content.trim() || content.length > 24000) return { ok: false, reason: '分工已完成或交接内容无效' }
    if (slot.checkpointRequired || childGraphId !== undefined) {
      const child = this.memories.get(childGraphId)
      if (!child?.tags?.includes(TASK_GRAPH_TAG) || child.sessionId !== sessionId || child.supersededBy || child.source !== 'internal' ||
          child.task?.checkpointOf?.taskId !== taskId || child.task.checkpointOf.assign !== assign) {
        return { ok: false, reason: '请先补齐本人在本分工下的子图' }
      }
    }
    const now = Date.now()
    const record = { id: randomUUID(), version: 1, layer: 'short', source: 'internal', salience: 'normal',
      kind: 'task-handoff', graphId: graph.id, sessionId, taskId, assign, createdAt: now, recency: now,
      tags: [`task:${taskId}`, `assign:${assign}`], summary: summary.trim(), detail: content.trim(),
      ...(childGraphId ? { childGraphId } : {}) }
    const handoffDependencies = childGraphId ? [{ id: childGraphId, snapshot: JSON.stringify(this.memories.get(childGraphId)) }] : []
    if (!(await this.save({ graph, expectedVersion: graph.version, records: [record], handoffDependencies }))) {
      return { ok: false, reason: '父图已变化或存储忙，请重新打开任务图' }
    }
    return { ok: true, taskId, assign, handoffId: record.id, ...(childGraphId ? { childGraphId } : {}) }
  }

  /**
   * 把某个分工的回执填进任务图。**只该由图的创建者会话调用**（单写者）。
   * @returns `{ok:true,...}` 或 `{ok:false, reason}`
   */
  async updateTask({ taskId, assign, status, handoffId = null, childGraphId = null, note = '', workerSessionId, sessionId = null } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    await this.ensureLoaded()
    const graph = this.findOpenTask(taskId)
    if (!graph) return { ok: false, reason: `找不到未收尾的任务 ${taskId}（可能已收尾或不存在）` }
    if (!graph.sessionId || graph.sessionId !== sessionId) {
      return { ok: false, reason: '只有创建这张任务图的会话能更新它；指定执行会话请用 mnemos_task_handoff' }
    }
    const nextGraph = structuredClone(graph)
    const a = (nextGraph.task.assignments || []).find((x) => x.id === assign)
    if (!a) return { ok: false, reason: `任务 ${taskId} 里没有分工 ${assign}` }
    const st = String(status || '').trim()
    if (!TASK_STATUSES.includes(st)) return { ok: false, reason: `status 只能是 ${TASK_STATUSES.join(' / ')}` }
    if (workerSessionId !== undefined) {
      if (typeof workerSessionId !== 'string' || !workerSessionId.trim() || workerSessionId.trim() !== workerSessionId ||
          workerSessionId.length > 200 || workerSessionId === sessionId || a.status !== 'pending' || st !== 'pending' ||
          handoffId || childGraphId || a.handoffId || a.workerSessionId) return { ok: false, reason: '仅可为未绑定的待办分工指定独立执行会话' }
      const next = structuredClone(graph)
      next.task.assignments.find(item => item.id === assign).workerSessionId = workerSessionId
      next.version++
      next.recency = next.task.lastActivityAt = Date.now()
      next.detail = this.renderTaskGraph(next.task)
      if (!(await this.save({ graph: next, expectedVersion: graph.version }))) return { ok: false, reason: '分工绑定冲突' }
      return { ok: true, taskId, assign, status: st, graphVersion: next.version }
    }
    if (handoffId) {
      const h = this.memories.get(String(handoffId))
      if (!h) return { ok: false, reason: `handoffId ${handoffId} 不存在` }
      if (!tagMatches(h.tags, `${TASK_TAG_PREFIX}${taskId}`)) {
        return { ok: false, reason: `handoffId ${handoffId} 不属于任务 ${taskId}` }
      }
      // ★ V6-07（2026-10-21）：交接记录必须**标明属于哪个分工**。
      //   只校验"属于本图"时，同一个 handoff 能同时交给 p1/p2/p3 ——
      //   "谁交付了什么"就只剩正文里的手写说明，机械层面无法核对。
      const assignTag = `assign:${a.id}`
      if (!tagMatches(h.tags, assignTag)) {
        return {
          ok: false,
          reason:
            `handoffId ${handoffId} 缺 ${assignTag} 标签（交接记录必须标明属于哪个分工；` +
            `同一 handoff 不能交给多个分工）`,
        }
      }
      if (nextGraph.task.assignments.some(other => other !== a && other.handoffId === String(handoffId))) {
        return { ok: false, reason: '同一 handoff 不能交给多个分工' }
      }
    }
    const acceptedHandoffId = handoffId || a.handoffId
    const acceptedChildId = childGraphId || a.childGraphId
    if (handoffId || childGraphId || st === 'done') {
      const receipt = this.memories.get(acceptedHandoffId)
      if (a.workerSessionId && (receipt?.kind !== 'task-handoff' || receipt.graphId !== graph.id ||
          receipt.sessionId !== a.workerSessionId || receipt.assign !== assign || receipt.taskId !== taskId ||
          (receipt.childGraphId || null) !== (acceptedChildId || null))) return { ok: false, reason: '请采用指定执行会话的专用交接回执及对应子图' }
      if (!receipt || receipt.source === 'deprecated' || receipt.supersededBy ||
          !tagMatches(receipt.tags, `${TASK_TAG_PREFIX}${taskId}`) || !tagMatches(receipt.tags, `assign:${a.id}`)) {
        return { ok: false, reason: '交接已失效、缺失或不属于此分工；请补交有效回执，分工状态未修改' }
      }
    }
    if (childGraphId || (handoffId && a.childGraphId) || (st === 'done' && (a.checkpointRequired || a.childGraphId))) {
      const child = this.memories.get(acceptedChildId)
      const receipt = this.memories.get(acceptedHandoffId)
      if (!child?.tags?.includes(TASK_GRAPH_TAG) || child.source === 'deprecated' || child.supersededBy ||
          child.task?.checkpointOf?.taskId !== taskId || child.task.checkpointOf.assign !== a.id ||
          !child.sessionId || child.sessionId === sessionId || child.sessionId !== receipt?.sessionId) {
        return { ok: false, reason: '需要同一执行会话的交接和对应的子图；分工状态未修改' }
      }
      a.childGraphId = acceptedChildId
    }
    if (handoffId) a.handoffId = String(handoffId)
    a.status = st
    if (note) a.note = String(note)
    nextGraph.version += 1
    nextGraph.recency = nextGraph.task.lastActivityAt = Date.now()
    nextGraph.detail = this.renderTaskGraph(nextGraph.task)
    const handoffDependencies = handoffId || childGraphId || st === 'done'
      ? [acceptedHandoffId, acceptedChildId].filter(Boolean).map(id => ({ id, snapshot: JSON.stringify(this.memories.get(id)) }))
      : []
    if (!(await this.save({ graph: nextGraph, expectedVersion: graph.version, handoffDependencies }))) {
      return { ok: false, reason: '分工、交接或子图已变化，或存储忙；请重新打开任务图' }
    }
    return { ok: true, taskId, assign: a.id, status: a.status, handoffId: a.handoffId, graphVersion: nextGraph.version }
  }

  /**
   * 评审闸门：主模型 submit 证据，评审 approve-plan / verdict，主模型可 revise-plan。
   * 评审动作必须来自非创建者会话；submit/revise 必须来自创建者会话。
   */
  async taskGate({
    taskId, gateId = null, action, claims = '', evidenceIds = [], knownGaps = [],
    verdict = null, failedCriteria = [], missingEvidence = [], note = '', reportId = null,
    submissionId = null,
    planVersion = null,
    reviewerSessionId = null,
    reviewerGateIds = undefined,
    reviewGates = undefined, sessionId = null,
  } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    await this.ensureLoaded()
    const currentGraph = this.findOpenTask(taskId)
    if (!currentGraph) return { ok: false, reason: `找不到未收尾的任务 ${taskId}（可能已收尾或不存在）` }
    const expectedVersion = currentGraph.version
    const graph = structuredClone(currentGraph)
    const act = String(action || '').trim()
    const reviewerAction = ['approve-plan', 'reject-plan', 'verdict'].includes(act)
    const makeReviewEvent = payload => ({
      id: randomUUID(), version: 1, layer: 'cold', source: 'internal',
      kind: 'task-review-event', graphId: graph.id, createdAt: Date.now(),
      sessionId, reviewEvent: { action: act, reviewerSessionId: sessionId, ...payload },
    })
    let event
    const ownerAction = ['submit', 'revise-plan', 'assign-reviewer'].includes(act)
    if (!reviewerAction && !ownerAction) {
      return { ok: false, reason: '未知评审动作' }
    }
    const owner = graph.sessionId || null
    if (!owner || !sessionId) {
      return { ok: false, reason: '缺少任务图所有者或当前会话身份，不能改写评审状态' }
    }
    if (ownerAction && owner !== sessionId) {
      return { ok: false, reason: '只有任务图创建者能提交、修订或指定评审' }
    }
    if (reviewerAction && sessionId === owner) {
      return { ok: false, reason: '评审动作必须来自创建者会话之外（不能自己批准自己）' }
    }
    const now = Date.now()
    if (act === 'revise-plan') {
      if (!Array.isArray(reviewGates) || reviewGates.length === 0) {
        return { ok: false, reason: 'revise-plan 必须提供非空 reviewGates；要放弃任务用 task_close abandoned' }
      }
      const normalized = normalizeReviewGates(reviewGates)
      if (!normalized.ok) return normalized
      graph.task.review = normalized.review
      graph.task.lastActivityAt = now
      graph.version += 1
      graph.recency = now
      graph.detail = this.renderTaskGraph(graph.task)
      if (!(await this.save({ graph, expectedVersion }))) return { ok: false, reason: '评审提交冲突或存储忙，请重新打开任务图' }
      return {
        ok: true, taskId, action: act,
        planStatus: graph.task.review?.planStatus || null,
        gates: graph.task.review?.gates?.map((g) => ({ id: g.id, status: g.status })) || [],
      }
    }
    const review = graph.task.review
    if (!review || !Array.isArray(review.gates) || review.gates.length === 0) {
      return { ok: false, reason: '这张任务图没有评审计划（reviewGates）；先 revise-plan 或重开图' }
    }
    if (act === 'approve-plan' || act === 'reject-plan') {
      if (review.reviewerSessionId !== sessionId) return { ok: false, reason: '仅指定评审会话可修改评审状态' }
      if (!review.planVersion || review.planVersion !== planVersion) {
        return { ok: false, reason: '请重新打开任务图并提交当前计划版本' }
      }
      if (review.planStatus === 'approved' && act === 'approve-plan') {
        return { ok: true, taskId, action: act, planStatus: 'approved', already: true }
      }
      if (review.planStatus === 'rejected' && act === 'reject-plan') {
        return { ok: true, taskId, action: act, planStatus: 'rejected', already: true }
      }
      if (review.planStatus === 'rejected' && act === 'approve-plan') {
        return { ok: false, reason: '评审计划已被拒绝；主模型先 revise-plan 再重新批准' }
      }
      review.planStatus = act === 'approve-plan' ? 'approved' : 'rejected'
      review.approvedAt = act === 'approve-plan' ? now : review.approvedAt
      review.rejectedAt = act === 'reject-plan' ? now : review.rejectedAt
      review.note = clipText(note, REVIEW_GATE_TEXT_MAX).text
      event = makeReviewEvent({ planVersion, at: now, note: review.note })
      graph.task.lastActivityAt = now
      graph.version += 1
      graph.recency = now
      graph.detail = this.renderTaskGraph(graph.task)
      if (!(await this.save({ graph, expectedVersion, event }))) return { ok: false, reason: '评审提交冲突或存储忙，请重新打开任务图' }
      return { ok: true, taskId, action: act, planStatus: review.planStatus }
    }
    if (act === 'assign-reviewer') {
      if (review.planStatus !== 'proposed') return { ok: false, reason: '计划已裁决；请先修订计划再换评审' }
      const reviewer = typeof reviewerSessionId === 'string' ? reviewerSessionId.trim() : ''
      if (!reviewer || reviewer === owner || reviewer.length > 200) return { ok: false, reason: '请指定非创建者的评审会话 ID' }
      const allIds = review.gates.map(g => g.id)
      const scope = reviewerGateIds === undefined ? allIds : reviewerGateIds
      if (!Array.isArray(scope) || !scope.length || new Set(scope).size !== scope.length ||
          scope.some(id => !allIds.includes(id)) || review.gates.some(g => g.required && !scope.includes(g.id))) {
        return { ok: false, reason: '授权范围须为计划内不重复的关卡 ID，且覆盖所有必审关卡' }
      }
      review.reviewerGateIds = [...scope]
      review.reviewerSessionId = reviewer
      review.planVersion = randomUUID()
      graph.task.lastActivityAt = now
      graph.version += 1
      graph.recency = now
      graph.detail = this.renderTaskGraph(graph.task)
      if (!(await this.save({ graph, expectedVersion }))) return { ok: false, reason: '评审提交冲突或存储忙，请重新打开任务图' }
      return { ok: true, taskId, action: act, planStatus: review.planStatus }
    }
    if (reviewerAction && review.reviewerSessionId !== sessionId) return { ok: false, reason: '仅指定评审会话可写裁决' }
    const gate = review.gates.find((g) => g.id === String(gateId || '').trim())
    if (!gate) return { ok: false, reason: `评审计划里没有 gate ${gateId}` }
    const currentEvidence = this.reviewEvidence(graph)
    if (review.planStatus === 'approved' && !currentEvidence.approved) {
      return { ok: false, reason: '当前计划缺少有效批准记录，请修订计划并重审' }
    }
    let replacingPass
    if (act === 'verdict' && !gateAuthorized(review, gate.id)) return { ok: false, reason: '此关卡不在指定评审的授权范围内' }
    if (act === 'submit') {
      if (review.planStatus !== 'approved') {
        return { ok: false, reason: `评审计划尚未批准（当前 ${review.planStatus}）` }
      }
      if (hasCurrentPass(review, gate)) {
        if (currentEvidence.passed(gate)) return { ok: false, reason: `gate ${gate.id} 已通过，不能重复提交` }
        replacingPass = { id: gate.id, submissionId: gate.submissionId }
      }
      const evidence = [...new Set((Array.isArray(evidenceIds) ? evidenceIds : [])
        .map((x) => clipText(x, REVIEW_EVIDENCE_TEXT_MAX).text).filter(Boolean))]
      if (evidence.length > REVIEW_EVIDENCE_MAX) return { ok: false, reason: `evidenceIds 最多 ${REVIEW_EVIDENCE_MAX} 条` }
      const gaps = (Array.isArray(knownGaps) ? knownGaps : [])
        .map((x) => clipText(x, REVIEW_GATE_TEXT_MAX).text).filter(Boolean).slice(0, 10)
      const c = clipText(claims, 2000)
      if (!c.text && !evidence.length) return { ok: false, reason: 'submit 至少要给 claims 或 evidenceIds' }
      if (gate.verdict === 'rework') {
        gate.previousRework = {
          failedCriteria: gate.failedCriteria, missingEvidence: gate.missingEvidence, note: gate.note,
          submissionId: gate.submissionId, reviewedAt: gate.reviewedAt,
          ...(gate.reviewedBySession ? { reviewedBySession: gate.reviewedBySession } : {}),
          ...(gate.reviewedPlanVersion ? { reviewedPlanVersion: gate.reviewedPlanVersion } : {}),
        }
      }
      gate.status = 'submitted'
      gate.submissionId = randomUUID()
      gate.claims = c.text
      gate.knownGaps = gaps
      gate.evidenceIds = evidence
      gate.verdict = null
      gate.failedCriteria = []
      gate.missingEvidence = []
      gate.note = ''
      gate.submittedAt = now
      gate.reviewedAt = null
      delete gate.reviewedBySession
      delete gate.reviewedPlanVersion
      delete gate.reviewedSubmissionId
    } else {
      if (review.planStatus !== 'approved') {
        return { ok: false, reason: '评审计划不再有效；请修订计划并重新提交证据' }
      }
      if (gate.status !== 'submitted') {
        return { ok: false, reason: `gate ${gate.id} 当前是 ${gate.status}，只有 submitted 才能 verdict` }
      }
      const v = String(verdict || '').trim()
      if (!gate.submissionId || submissionId !== gate.submissionId) {
        return { ok: false, reason: '提交版本已变更，请重新打开任务图' }
      }
      if (!REVIEW_VERDICTS.includes(v)) return { ok: false, reason: `verdict 只能是 ${REVIEW_VERDICTS.join(' / ')}` }
      if (reportId !== null) {
        const report = typeof reportId === 'string' ? this.memories.get(reportId) : null
        if (!validReviewReport(report, sessionId, taskId)) {
          if (report?.tags?.includes(TASK_SCRATCH_TAG) && !report.tags.includes(TASK_KEEP_TAG)) {
            return { ok: false, reason: '临时报告须带 keep 标签才能引用' }
          }
          return { ok: false, reason: '报告必须是当前评审会话在本任务下写入的有效内部记忆' }
        }
      }
      const failed = (Array.isArray(failedCriteria) ? failedCriteria : [])
        .map((x) => clipText(x, REVIEW_GATE_TEXT_MAX).text).filter(Boolean).slice(0, 10)
      const missing = (Array.isArray(missingEvidence) ? missingEvidence : [])
        .map((x) => clipText(x, REVIEW_GATE_TEXT_MAX).text).filter(Boolean).slice(0, 10)
      if (v === 'rework' && !failed.length && !missing.length) {
        return { ok: false, reason: 'rework 必须说明 failedCriteria 或 missingEvidence' }
      }
      gate.verdict = v
      gate.failedCriteria = failed
      gate.missingEvidence = missing
      gate.note = clipText(note, REVIEW_GATE_TEXT_MAX).text
      gate.reviewedAt = now
      gate.reviewedBySession = sessionId
      gate.reviewedPlanVersion = review.planVersion
      gate.reviewedSubmissionId = submissionId
      event = makeReviewEvent({ planVersion: review.planVersion, submissionId, gateId: gate.id, at: now, verdict: v,
        failedCriteria: failed, missingEvidence: missing, note: gate.note, ...(reportId ? { reportId } : {}) })
      if (v === 'pass') gate.status = 'passed'
      else if (v === 'rework') { gate.status = 'rework'; gate.reworkCount += 1 }
      else gate.status = 'escalated'
    }
    graph.task.lastActivityAt = now
    graph.version += 1
    graph.recency = now
    graph.detail = this.renderTaskGraph(graph.task)
    if (!(await this.save({ graph, expectedVersion, event, reportTaskId: taskId, requireApproval: true, replacingPass }))) {
      return { ok: false, reason: '评审提交冲突或存储忙，请重新打开任务图' }
    }
    return {
      ok: true, taskId, action: act, gateId: gate.id,
      gateStatus: gate.status, planStatus: review.planStatus,
      reworkCount: gate.reworkCount,
      blockedGates: reviewBlockedGates(graph.task, this.reviewEvidence(graph)),
    }
  }

  async _resolveTaskEvidence(ref, sessionId, getView) {
    if (!ref.ok) return evidenceFailure(ref.code)
    try {
      const view = await getView()
      const id = ref.id + (ref.rev === undefined ? '' : `@${ref.rev}`) + (ref.key === undefined ? '' : `#${ref.key}`)
      let resolved
      if (ref.seq !== undefined) {
        const { TaskLogStore } = await import('./task-log.js')
        // This only resolves immutable Log sequence mappings. The main-store
        // commit separately compares the graph CAS and target digest/version.
        resolved = await new TaskLogStore(this).resolve(id, sessionId)
      } else {
        resolved = await new PointerStore(this.dataFile).resolve(id, { sessionId, maintainer: false }, view.lookup)
      }
      if (!resolved.ok) return evidenceFailure(resolved.code)
      if (resolved.kind === 'collection') return evidenceFailure('TYPE_MISMATCH')
      const record = view.lookup(resolved.targetId)
      if (!record) return evidenceFailure('TARGET_MISSING')
      if (record.source === 'deprecated' || record.supersededBy) return evidenceFailure('TARGET_DEPRECATED')
      if (record.tags?.includes(TASK_GRAPH_TAG)) return { ok: false, reason: '固定证据不能引用任务图；请用 links' }
      const evidence = makeTaskEvidence(ref, resolved, record)
      return evidence ? { ok: true, record, evidence } : evidenceFailure('STORE_UNAVAILABLE')
    } catch { return evidenceFailure('STORE_UNAVAILABLE') }
  }

  async _saveTaskEvidenceEdges(graph, expectedVersion, taskEvidence) {
    try {
      return await this.save({ graph, expectedVersion, taskEvidence, taskWrite: true })
    } catch { return false }
  }

  /**
   * ★ V6-21：追加一条**已完成里程碑**（只追加，不整表替换）。
   * `memoryId` 可选：有产物/证据时指向那条记忆（它必须带本任务的 tag）。
   */
  async appendTaskDone({ taskId, text, memoryId = null, sessionId = null } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    if (hasEvidenceInput(arguments[0])) return evidenceFailure('INVALID_ARGS')
    await this.ensureLoaded()
    const currentGraph = this.findOpenTask(taskId)
    if (!currentGraph) return { ok: false, reason: `找不到未收尾的任务 ${taskId}` }
    if (!currentGraph.sessionId || currentGraph.sessionId !== sessionId) {
      return { ok: false, reason: '只有创建这张任务图的会话能更新它（单写者）' }
    }
    const clipped = clipText(text, TASK_DONE_TEXT_MAX)
    if (!clipped.text) return { ok: false, reason: 'text 不能为空' }
    const expectedVersion = currentGraph.version
    const graph = structuredClone(currentGraph)
    let id = null
    let evidence, evidenceSource
    if (memoryId) {
      const ref = taskEvidenceRef(String(memoryId), taskId)
      const fixed = ref && await this._resolveTaskEvidence(ref, sessionId, () => this.readPointerView())
      if (fixed && !fixed.ok) return fixed
      const m = fixed ? fixed.record : this.memories.get(String(memoryId))
      if (!m) return { ok: false, reason: `memoryId ${memoryId} 不存在` }
      if (!tagMatches(m.tags, `${TASK_TAG_PREFIX}${taskId}`)) {
        return { ok: false, reason: `memoryId 不属于任务 ${taskId}` }
      }
      id = m.id
      evidence = fixed?.evidence
      if (evidence && m.source === 'external') evidenceSource = 'external'
    }
    const now = Date.now()
    graph.task.done = Array.isArray(graph.task.done) ? graph.task.done : []
    graph.task.done.push({ text: clipped.text, at: now, ...(id ? { id } : {}),
      ...(evidence ? { evidence } : {}), ...(evidenceSource ? { evidenceSource } : {}) })
    graph.version += 1
    graph.recency = now
    graph.task.lastActivityAt = now
    graph.detail = this.renderTaskGraph(graph.task)
    if (!(await this._saveTaskEvidenceEdges(graph, expectedVersion, evidence ? [evidence] : []))) {
      return { ok: false, reason: '里程碑冲突、证据已变化或存储忙；请重新核对任务图' }
    }
    return { ok: true, taskId, doneCount: graph.task.done.length, truncated: clipped.truncated }
  }

  /**
   * ★ V6-21：登记"本任务依赖的既有记忆"（调取已有结论/外部输入）。
   * 普通 UUID/技能保留旧形状；指针另存固定证据元数据，**不复制正文**。
   */
  async citeTaskMemories({ taskId, ids = [], why = '', sessionId = null } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    if (hasEvidenceInput(arguments[0]) || (Array.isArray(ids) && ids.some(id => typeof id !== 'string'))) return evidenceFailure('INVALID_ARGS')
    await this.ensureLoaded()
    const currentGraph = this.findOpenTask(taskId)
    if (!currentGraph) return { ok: false, reason: `找不到未收尾的任务 ${taskId}` }
    if (!currentGraph.sessionId || currentGraph.sessionId !== sessionId) {
      return { ok: false, reason: '只有创建这张任务图的会话能更新它（单写者）' }
    }
    const expectedVersion = currentGraph.version
    const graph = structuredClone(currentGraph)
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(x => x.trim()).filter(Boolean))]
    if (!list.length) return { ok: false, reason: 'ids 不能为空' }
    let snapshot
    const getView = () => (snapshot ??= this.readPointerView())
    const entries = []
    for (const id of list) {
      if (id.startsWith('skill:')) {
        entries.push({ id, kind: 'skill' })
        continue
      }
      const ref = taskEvidenceRef(id, taskId)
      const fixed = ref && await this._resolveTaskEvidence(ref, sessionId, getView)
      if (fixed && !fixed.ok) return fixed
      const m = fixed ? fixed.record : this.memories.get(id)
      if (!m) return { ok: false, reason: `记忆 ${id} 不存在` }
      if ((m.tags || []).includes(TASK_GRAPH_TAG)) {
        return { ok: false, reason: `${id} 是任务图；任务图请用 links 链接，不要放进 uses` }
      }
      entries.push({ id: m.id, kind: fixed && m.source === 'external' ? 'memory:external' : taskUseKindOf({ id }, m),
        ...(fixed ? { evidence: fixed.evidence } : {}) })
    }
    const clipped = clipText(why, TASK_USE_WHY_MAX)
    graph.task.uses = Array.isArray(graph.task.uses) ? graph.task.uses : []
    const existing = new Set(graph.task.uses.map(taskEvidenceKey))
    const fresh = entries.filter(entry => {
      const key = taskEvidenceKey(entry)
      if (existing.has(key)) return false
      existing.add(key)
      return true
    })
    const skipped = list.length - fresh.length
    if (graph.task.uses.length + fresh.length > TASK_USES_MAX) {
      return { ok: false, reason: `uses 最多 ${TASK_USES_MAX} 条（已有 ${graph.task.uses.length}）` }
    }
    for (const entry of fresh) {
      graph.task.uses.push({ ...entry, ...(clipped.text ? { why: clipped.text } : {}) })
    }
    if (fresh.length) {
      const now = Date.now()
      graph.version += 1
      graph.recency = now
      graph.task.lastActivityAt = now
      graph.detail = this.renderTaskGraph(graph.task)
      if (!(await this._saveTaskEvidenceEdges(graph, expectedVersion, entries.map(entry => entry.evidence).filter(Boolean)))) {
        return { ok: false, reason: '登记依赖冲突、证据已变化或存储忙；请重新核对任务图' }
      }
    }
    return { ok: true, taskId, added: fresh.length, skipped, usesCount: graph.task.uses.length, truncated: clipped.truncated }
  }

  /**
   * ★ V6-21：`open(图)` 的**读时投影**：目标/前序/已完成/依赖/重要结论/其他引用/分工。
   * 不复制结论正文 —— 结论就是带 `task:<id>` 标签的记忆，这里只列 id + summary。
   */
  reviewEvidence(graph, records = this.memories) {
    const review = graph.task.review
    const decisions = [...records.values()]
      .filter(m => m.kind === 'task-review-event' && m.graphId === graph.id && m.source !== 'deprecated' && !m.supersededBy &&
        m.sessionId && m.sessionId === m.reviewEvent?.reviewerSessionId)
      .map(m => m.reviewEvent).filter(e => e && e.planVersion === review.planVersion && e.reviewerSessionId === review.reviewerSessionId)
    const approved = decisions.some(e => e.action === 'approve-plan') && !decisions.some(e => e.action === 'reject-plan')
    const passed = gate => approved && gateAuthorized(review, gate.id) && decisions.some(e => e.action === 'verdict' && e.verdict === 'pass' &&
      e.gateId === gate.id && e.submissionId === gate.submissionId &&
      (!Object.hasOwn(e, 'reportId') || validReviewReport(records.get(e.reportId), e.reviewerSessionId, graph.task.id)))
    return { approved, passed }
  }

  renderTaskBrief(taskId, evidenceVerified = true) {
    const graph = this.findTaskGraph(taskId)
    if (!graph) return null
    const task = graph.task || {}
    const isOpen = (graph.tags || []).includes(TASK_OPEN_TAG)
    const status = task.reclaimedAt || (graph.tags || []).includes(TASK_EXPIRED_TAG) ? '未收尾（已归档）' : isOpen ? 'open' : 'closed'
    const lines = [`任务 ${taskId}［${status}］`, `目标：${task.goal || ''}`]
    if (task.discussion) {
      const { id, rev, throughSeq } = task.discussion
      lines.push(`讨论已封写：${id}@${rev}；截至 #${throughSeq}`)
    }
    const formatEvidence = entry => {
      const e = entry.evidence
      if (!e) return ''
      const status = evidenceVerified ? taskEvidenceState(e, this.memories.get(e.targetId)) : 'STORE_UNAVAILABLE'
      const key = e.seq !== undefined ? `#${e.seq}` : e.key === undefined ? '' : `#${e.key} (keyRev=${e.keyRev})`
      return ` · 固定证据 ${e.pointerId} @${e.rev}${key}；目标 ${e.targetId} v${e.targetVersion}［${status}］`
    }
    if (task.checkpointOf) lines.push(`父任务：${task.checkpointOf.taskId} · 分工 ${task.checkpointOf.assign}`)

    if (Array.isArray(task.links) && task.links.length) {
      lines.push('', `前序（${task.links.length}）：`)
      for (const l of task.links) {
        const old = this.findTaskGraph(l.taskId)
        const state = old ? ((old.tags || []).includes(TASK_OPEN_TAG) ? 'open' : 'closed') : '已删除'
        const isOldOpen = old && (old.tags || []).includes(TASK_OPEN_TAG)
        const whenMs = !old ? 0 : isOldOpen ? old.createdAt : (old.task?.closedAt || old.task?.completedAt || old.createdAt)
        const when = old ? new Date(whenMs).toISOString().slice(0, 10) : '?'
        lines.push(`- ${l.taskId}［${state} ${when}］— ${l.relation} — 为什么：${l.why}`)
      }
    }

    if (Array.isArray(task.done) && task.done.length) {
      const shown = task.done.slice(-TASK_DONE_RENDER_MAX)
      lines.push('', `已完成（${task.done.length}）：`)
      for (const d of shown) {
        const when = new Date(d.at).toISOString().slice(0, 10)
        lines.push(`- ${when} ${d.text}` + (d.evidence ?
          (d.evidenceSource === 'external' ? '［外部］' : '') + formatEvidence(d) : d.id ? `（${d.id}）` : ''))
      }
      if (task.done.length > shown.length) lines.push(`- …另有 ${task.done.length - shown.length} 条`)
    }

    if (Array.isArray(task.uses) && task.uses.length) {
      lines.push('', `依赖（${task.uses.length}）：`)
      for (const u of task.uses) {
        const m = this.memories.get(u.id)
        const kind = taskUseKindOf(u, m)
        if (u.evidence) {
          const label = kind === 'memory:external' ? '外部' : taskUseLabel(kind)
          lines.push(`- ［${label}］${u.why || '（未注明）'}${formatEvidence(u)}`)
          continue
        }
        const baseLabel = taskUseLabel(kind)
        const label = kind === 'memory' && m?.source === 'external' ? '外部' : baseLabel
        const src = !m || label === '外部' ? '' : (m.source === 'external' ? '·外部' : '·内部')
        const dead = !m ? (kind === 'skill' ? '' : '（已删除）') : m.source === 'deprecated' ? '（已作废）' : ''
        const cross = m && m.taskId && m.taskId !== taskId ? `［来自任务 ${m.taskId}］` : ''
        lines.push(`- ［${label}${src}］${u.why || '（未注明）'}（${u.id}）${cross}${dead}`)
      }
    }

    const unverifiedTargets = !evidenceVerified && new Set(taskFixedTargetIds(task))
    const members = [...this.memories.values()].filter(
     (m) => m.id !== graph.id && tagMatches(m.tags, `${TASK_TAG_PREFIX}${taskId}`)
        && (!unverifiedTargets || !unverifiedTargets.has(m.id))
    )
    const isArchive = (m) => Boolean(m.archiveOf) || (m.tags || []).includes('session-archive')
    const archives = members.filter(isArchive)
    const live = members.filter((m) => !isArchive(m))
    const doneIds = new Set((task.done || []).map((d) => d.id).filter(Boolean))
    const handoffIds = new Set((task.assignments || []).map((a) => a.handoffId).filter(Boolean))
    const conclusions = live
      .filter((m) => (m.tags || []).includes(TASK_CONCLUSION_TAG))
      .sort((a, b) => a.createdAt - b.createdAt)
    const results = live.filter((m) => (m.tags || []).includes(TASK_RESULT_TAG))
    const others = live.filter(
      (m) =>
        !(m.tags || []).includes(TASK_CONCLUSION_TAG) &&
        !(m.tags || []).includes(TASK_RESULT_TAG) &&
        !handoffIds.has(m.id) &&
        !doneIds.has(m.id)
    )

    if (conclusions.length) {
      lines.push('', `重要结论（${conclusions.length}）：`)
      for (const m of conclusions) {
        const dead = m.source === 'deprecated' ? '（已作废）' : m.supersededBy ? '（已被取代）' : ''
        lines.push(`- [${new Date(m.createdAt).toISOString().slice(0, 10)}] ${m.summary}（${m.id}）${dead}`)
      }
    }
    if (results.length) {
      lines.push('', `收尾结论（${results.length}）：`)
      for (const m of results) lines.push(`- ${m.summary}（${m.id}）`)
    }
    if (others.length) {
      const shown = others.slice(0, 8)
      lines.push('', `其他引用（${others.length}）：`)
      for (const m of shown) {
        const dead = m.source === 'deprecated' ? '（已作废）' : ''
        lines.push(`- ${m.summary}（${m.id}）${dead}`)
      }
      if (others.length > shown.length) {
        lines.push(`- …另有 ${others.length - shown.length} 条（用 recall taskId 取全）`)
      }
    }
    if (archives.length) {
      lines.push('', `会话存档（${archives.length}）：${archives.map((a) => a.id).join('、')}`)
    }

    if (Array.isArray(task.assignments) && task.assignments.length) {
      lines.push('', '分工：')
      for (const a of task.assignments) {
        lines.push(
          `- ${a.id}［${a.status}］${a.task}` + taskCheckpointLabel(a) +
            (a.handoffId ? ` → handoff ${a.handoffId}` : '') +
            (a.note ? `（${a.note}）` : '')
        )
      }
    }
    if (task.review?.gates?.length) {
      const evidence = this.reviewEvidence(graph)
      const planLabel = task.review.planStatus === 'approved' && !evidence.approved ? '待重审（缺有效批准记录）' : task.review.planStatus
      lines.push('', `评审计划：${planLabel}`)
      if (task.review.reviewerSessionId) lines.push(`指定评审：${task.review.reviewerSessionId}`)
      if (Array.isArray(task.review.reviewerGateIds)) lines.push(`授权关卡：${task.review.reviewerGateIds.join('、')}`)
      if (task.review.planVersion) lines.push(`计划版本：${task.review.planVersion}`)
      for (const g of task.review.gates) {
        lines.push(reviewGateLine(task.review, g, evidence.passed(g)) + (g.criteria ? ` — ${g.criteria}` : ''))
        if (g.requiredEvidence?.length) lines.push(`  必需证据：${g.requiredEvidence.join('、')}`)
        if (g.claims) lines.push(`  本次提交：${g.claims}`)
        if (g.submissionId) lines.push(`  提交版本：${g.submissionId}`)
        if (g.evidenceIds?.length) lines.push(`  证据引用：${g.evidenceIds.join('、')}`)
        if (g.knownGaps?.length) lines.push(`  已知缺口：${g.knownGaps.join('、')}`)
        if (g.failedCriteria?.length) lines.push(`  未达判据：${g.failedCriteria.join('、')}`)
        if (g.missingEvidence?.length) lines.push(`  缺失证据：${g.missingEvidence.join('、')}`)
        if (g.note) lines.push(`  裁决备注：${g.note}`)
        const prior = g.previousRework
        if (prior?.failedCriteria?.length) lines.push(`  上轮未达判据：${prior.failedCriteria.join('、')}`)
        if (prior?.missingEvidence?.length) lines.push(`  上轮缺失证据：${prior.missingEvidence.join('、')}`)
        if (prior?.note) lines.push(`  上轮返工备注：${prior.note}`)
      }
      if (task.review.note) lines.push(`评审备注：${task.review.note}`)
    }
   if (task.notes) lines.push('', `备注：${task.notes}`)
    const history = [...(task.reviewHistory || []), ...[...this.memories.values()]
      .filter(m => m.kind === 'task-review-event' && m.graphId === graph.id).map(m => m.reviewEvent)]
    if (history.length) {
      lines.push('', `评审历史（${history.length}）：`)
      for (const entry of history.slice(-10)) lines.push(`- ${entry.action} ${entry.verdict || ''} · ${entry.reviewerSessionId || '未署名'} · ${entry.submissionId || entry.planVersion || '未标版本'}` +
        (entry.reportId ? ` · 报告 ${entry.reportId}` : ''))
    }
    return lines.join('\n')
  }

  /**
   * 收尾一张任务图：按 taskId 汇成**一条**长期结论，未完成的如实标注，
   * `scratch` 临时中间结果**默认丢弃**（打了 `keep` 标签的才保留并进结论）。
   * 收尾后图标签 open→closed → 归档闸门不再保护这批记录。
   * @returns `{ok:true, longTermId, rolled, missing, discarded, keptScratch}` 或 `{ok:false, reason}`
   */
  /**
   * 收尾一张任务图（唯一入口的内部实现，`closeTask` / `expireTask` 都走这里）。
   *
   * `mode`：
   *   · `close`  —— 主模型正常收尾：**只接受图的创建者会话**（单写者）；
   *   · `expire` —— 超时强制归档：**跳过所有者校验**（它不是"谁在收尾"，而是机制在回收孤儿图），
   *     并在长期结论里明确写清"超时未收尾"，绝不假装它完成了。
   */
  async _archiveTask({ taskId, conclusion = '', newSummary = '', sessionId = null, mode = 'close', eventId = null, abandoned = false } = {}) {
    if (taskInputHasSecrets(arguments[0])) return { ok: false, reason: '任务输入疑似含凭据，请脱敏后重试' }
    await this.ensureLoaded()
    const currentGraph = this.findOpenTask(taskId)
    if (!currentGraph) return { ok: false, reason: `找不到未收尾的任务 ${taskId}（可能已收尾或不存在）` }
    const expectedVersion = currentGraph.version
    const graph = structuredClone(currentGraph)
    if (!graph.sessionId || graph.sessionId !== sessionId) {
      return { ok: false, reason: '只有创建这张任务图的会话能收尾它（单写者）' }
    }
    const task = graph.task
    const review = task?.review
    if (mode !== 'expire' && !abandoned && review) {
      const evidence = this.reviewEvidence(graph)
      if (review.planStatus !== 'approved') {
        return {
          ok: false,
          reason: `评审计划尚未批准（当前 ${review.planStatus}）；先 approve-plan，或用 abandoned 明确放弃`,
          reviewPlanStatus: review.planStatus,
          blockedGates: reviewBlockedGates(task, evidence),
        }
      }
      if (!evidence.approved) {
        return { ok: false, reason: '当前计划缺少有效的独立批准记录；请修订并重新评审',
          blockedGates: reviewBlockedGates(task, evidence) }
      }
      const blocked = reviewBlockedGates(task, evidence)
      if (blocked.length) {
        return {
          ok: false,
          reason: `评审 gate 未通过：${blocked.map((g) => `${g.id}［${g.status}］`).join('、')}；先返工或用 abandoned 明确放弃`,
          reviewPlanStatus: review.planStatus,
          blockedGates: blocked,
        }
      }
    }
    const expired = mode === 'expire'
    const now = Date.now()
    const tag = `${TASK_TAG_PREFIX}${taskId}`
    // 任务收尾优先挂在任务已有的事件下；没有事件才新建。
    const isTaskEvent = (m) =>
      m && m.source === 'autobiography' && autobiographyCategoryOf(m) === 'event' &&
      (m.taskId === taskId || tagMatches(m.tags, tag) || m.origin?.taskId === taskId)
    const taskEvents = [...this.memories.values()].filter(isTaskEvent)
      .sort((a, b) => (Number(b.occurredAt || b.createdAt) || 0) - (Number(a.occurredAt || a.createdAt) || 0))
    let targetEvent = null
    if (eventId) {
      const candidate = this.memories.get(String(eventId))
      if (!candidate || !isTaskEvent(candidate)) {
        return { ok: false, reason: `eventId=${eventId} 不属于任务 ${taskId} 或不是自传体事件` }
      }
      targetEvent = candidate
    } else {
      targetEvent = taskEvents[0] || null
    }
    const idleHours = Math.round((now - (task?.lastActivityAt || graph.createdAt || now)) / 3600000)
    const members = [...this.memories.values()].filter((m) => m.id !== graph.id && tagMatches(m.tags, tag))
    const handoffIds = new Set((task.assignments || []).map((a) => a.handoffId).filter(Boolean))
    const handoffs = members.filter(
      (m) =>
        handoffIds.has(m.id) ||
        (m.tags || []).some((t) => typeof t === 'string' && /^(assign)[:=][^\s:=]+$/.test(t))
    )
    for (const h of handoffs) handoffIds.add(h.id)
    const scratch = members.filter((m) => (m.tags || []).includes(TASK_SCRATCH_TAG) && !handoffIds.has(m.id))
    const discardCandidates = scratch.filter(m => !(m.tags || []).includes(TASK_KEEP_TAG))
    const missing = (task.assignments || [])
      .filter((a) => a.status === 'pending' || !a.handoffId)
      .map((a) => ({ id: a.id, task: a.task, status: a.status }))

    // ★ V6-07：有 handoff 但缺 assign 标签的分工 —— 历史用法会在这里现形。
    //   不阻断收尾（否则那 5 张旧图永远收不了），列为警告写进结论。
    const unlabeledHandoffs = (task.assignments || [])
      .filter((a) => {
        if (!a.handoffId) return false
        const h = this.memories.get(a.handoffId)
        return !h || !tagMatches(h.tags, `assign:${a.id}`)
      })
      .map((a) => ({ id: a.id, handoffId: a.handoffId }))

    const rolled = (task.assignments || []).map((a) => ({
      assign: a.id,
      status: a.status,
      handoffId: a.handoffId,
      note: a.note,
    }))
    // ★ 过期强制归档：结论位不能留空，也不能假装完成 —— 写清"超时未收尾"
    const effConclusion = expired
      ? (String(conclusion || '').trim() ||
         `（超时未收尾：超过保留窗口，闲置 ${idleHours} 小时没有任何进展，被机制强制归档）`)
      : (String(conclusion || '').trim() || '（未填）')
    const fmtClose = (ms) => new Date((Number(ms) || 0) + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 16)
    const pendingCleanup = discardCandidates.length
      ? `待核验的临时清扫候选（${discardCandidates.length}）：${discardCandidates.slice(0, 10).map(m => m.id).join(', ')}`
      : '无丢弃的临时中间结果'
    const closureLines = [
      `--- 任务收尾（${fmtClose(now)}）---`,
      `结论：${effConclusion}`,
      ...(expired ? [`■ 归档方式：过期强制归档（图仍 open 且闲置 ${idleHours} 小时）`] : []),
      `任务 id：${taskId}`,
      `目标：${task.goal}`,
      `任务图：${graph.id}`,
      `已完成 ${(task.done || []).length} 条 / 依赖 ${(task.uses || []).length} 条 / 链接 ${(task.links || []).length} 条`,
      ...(review ? [`评审：${review.planStatus}；${review.gates.map((g) => `${g.id}［${g.status}］`).join('、')}`] : []),
      ...(abandoned ? ['■ 收尾方式：abandoned（主模型明确放弃，不代表评审通过）'] : []),
      ...(missing.length ? [`未完成（${missing.length}）：${missing.map((m) => m.id).join(', ')}`] : ['每个分工都有回执']),
      ...(unlabeledHandoffs.length
        ? [`交接缺 assign 标签（${unlabeledHandoffs.length}）：${unlabeledHandoffs.map((x) => x.id).join(', ')}`]
        : []),
      pendingCleanup,
    ]
    const closureText = closureLines.join('\n')
    const closureSummary = newSummary || `${expired ? '超时强制归档' : '收尾'}：${effConclusion.slice(0, 60)}`
    const resultTags = [
      tag, TASK_RESULT_TAG, TASK_SUMMARY_TAG, 'task', 'event', 'event:task-summary',
      ...(expired ? [TASK_EXPIRED_TAG] : []),
    ]
    let resultRecord
    if (targetEvent) {
      targetEvent = structuredClone(targetEvent)
      // 有事件：追加收尾段，不另造 task-result；longTermId 指向这条事件。
      targetEvent.detail = String(targetEvent.detail || '').trim()
        ? `${String(targetEvent.detail).trim()}\n\n${closureText}`
        : closureText
      targetEvent.summary = `${String(targetEvent.summary || '').trim()}；${closureSummary}`
      targetEvent.category = 'event'
      targetEvent.source = 'autobiography'
      targetEvent.layer = 'permanent'
      targetEvent.taskId = taskId
      targetEvent.graphId = graph.id
      targetEvent.origin = { kind: 'task', taskId, graphId: graph.id }
      targetEvent.ref = taskId
      targetEvent.endedAt = now
      targetEvent.closedAt = now
      targetEvent.salience = missing.length ? 'normal' : 'high'
      targetEvent.version = (targetEvent.version || 1) + 1
      targetEvent.recency = now
      targetEvent.tags = [...new Set([...(targetEvent.tags || []), ...resultTags])]
      resultRecord = targetEvent
    } else {
      // 没有任何事件：新建一条自传体 event 作为任务收尾。
      resultRecord = {
        id: randomUUID(),
        taskId,
        graphId: graph.id,
        tags: [...new Set(['event', ...resultTags])],
        summary: newSummary || `任务 ${taskId} ${expired ? '超时强制归档' : '收尾'}：${effConclusion.slice(0, 60)}`,
        detail: closureText,
        category: 'event',
        occurredAt: now,
        endedAt: now,
        closedAt: now,
        ref: taskId,
        origin: { kind: 'task', taskId, graphId: graph.id },
        layer: 'permanent',
        salience: missing.length ? 'normal' : 'high',
        recency: now,
        createdAt: now,
        version: 1,
        source: 'autobiography',
        dormIn: [],
        sessionId: graph.sessionId || null,
      }
    }
    // 图收尾：open→closed；成员转冷（permanent 除外）；closedAt 记录真实关闭时间。
    graph.tags = (graph.tags || []).map((t) => (t === TASK_OPEN_TAG ? TASK_CLOSED_TAG : t))
    if (expired && !graph.tags.includes(TASK_EXPIRED_TAG)) graph.tags.push(TASK_EXPIRED_TAG)
    if (abandoned) graph.task.abandoned = true
    graph.task.review = review
    graph.version += 1
    graph.recency = now
    if (graph.task) graph.task.closedAt = now
    const archivedMembers = members.filter(m => m.id !== resultRecord.id && m.layer !== 'permanent').map(m => structuredClone(m))
    for (const m of [graph, ...archivedMembers]) {
      if (m.layer === 'permanent') continue
      m.layer = 'cold'
      m.version += 1
    }
    const requireReview = Boolean(!expired && !abandoned && review)
    const saved = await this.save({ graph, expectedVersion, records: [resultRecord, ...archivedMembers],
      requireReview, taskWrite: true, sealDiscussion: true })
    if (saved !== true) {
      if (saved?.ok === false) return saved
      return { ok: false, reason: '任务收尾冲突或存储忙，请重新打开任务图' }
    }
    this.rebuildSelfTimeline()
    const cleanup = discardCandidates.length ? await this._cleanupUncited(records => {
      const current = records.get(graph.id)
      if (!current || current.task?.closedAt !== now) return { scanned: 0, candidates: [] }
      const currentHandoffs = new Set((current.task.assignments || []).map(a => a.handoffId))
      const candidates = discardCandidates.map(m => records.get(m.id)).filter(m =>
        m && m.id !== resultRecord.id && !currentHandoffs.has(m.id) && tagMatches(m.tags, tag) && m.tags?.includes(TASK_SCRATCH_TAG) &&
        !m.tags.includes(TASK_KEEP_TAG) && !m.tags.some(t => typeof t === 'string' && /^assign[:=][^\s:=]+$/.test(t)))
      return { scanned: scratch.length, candidates }
    }, (records, deleted, protectedIds) => {
      if (protectedIds.has(resultRecord.id)) return
      const record = records.get(resultRecord.id)
      const detail = record?.detail
      if (typeof detail !== 'string' || !detail.endsWith(pendingCleanup)) return
      const removed = `已丢弃的临时中间结果（${deleted.length}）：${deleted.slice(0, 10).map(m => m.id).join(', ')}`
      const kept = discardCandidates.length - deleted.length
      records.set(record.id, { ...record, detail: detail.slice(0, -pendingCleanup.length) + removed +
        (kept ? `\n清扫候选中保留或未找到（${kept}）` : ''),
        version: record.version + 1 })
    }) : null
    const discarded = cleanup?.deleted || []
    const finalEvidence = review && this.reviewEvidence(graph)
    return {
      ok: true,
      taskId,
      graphId: graph.id,
      longTermId: resultRecord.id,
      rolled,
      missing,
      unlabeledHandoffs,
      discarded: {
        count: discarded.length,
        items: discarded.slice(0, 5).map((m) => ({ id: m.id, summary: String(m.summary || '').slice(0, 60) })),
      },
      keptScratch: scratch.length - discarded.length,
      doneCount: (task.done || []).length,
      usesCount: (task.uses || []).length,
      linksCount: (task.links || []).length,
      review: review ? { planStatus: review.planStatus, gates: review.gates.map(g => {
        const status = effectiveGateStatus(review, g, finalEvidence.passed(g))
        return { id: g.id, status, verdict: status === '待重审' ? null : g.verdict, reworkCount: g.reworkCount }
      }) } : null,
      abandoned: abandoned === true,
      ...(task.discussion ? { discussion: { ...task.discussion } } : {}),
      ...(expired ? { expired: true, idleHours } : {}),
    }
  }

  /** 正常收尾（主模型调用）：只接受创建图的会话。 */
  async closeTask(opts = {}) {
    const refreshed = await this.refreshFromDisk()
    if (!refreshed.ok) return { ok: false, reason: '无法核对最新任务图，未执行收尾' }
    return this._archiveTask({ ...opts, mode: 'close' })
  }

 /** 超时强制归档（机制调用）：跳过所有者校验，结论里写清"超时未收尾"。 */
  async expireTask({ taskId, now = Date.now(), maxOpenMs = 0 } = {}) {
    await this.ensureLoaded()
    const currentGraph = this.findOpenTask(taskId)
    if (!currentGraph || now - (currentGraph.task.lastActivityAt || currentGraph.createdAt || 0) < maxOpenMs) return { ok: false }
    const expectedVersion = currentGraph.version
    const graph = structuredClone(currentGraph)
    const tag = `${TASK_TAG_PREFIX}${taskId}`
    const missing = (graph.task.assignments || []).filter(a => a.status === 'pending' || !a.handoffId)
      .map(({ id, task, status }) => ({ id, task, status }))
    graph.tags = [...new Set([...graph.tags.filter(t => t !== TASK_OPEN_TAG), TASK_CLOSED_TAG, TASK_EXPIRED_TAG])]
    graph.task.reclaimedAt = now
    graph.version += 1
    graph.detail = this.renderTaskGraph(graph.task)
    const records = []
    for (const record of this.memories.values()) {
      if (record.id === graph.id || !tagMatches(record.tags, tag) || record.layer === 'permanent') continue
      records.push({ ...record, layer: 'cold', version: record.version + 1 })
    }
    const saved = await this.save({ graph, expectedVersion, records, taskWrite: true, sealDiscussion: true })
    if (saved !== true) return saved?.ok === false ? saved : { ok: false }
    return { ok: true, taskId, graphId: graph.id, expired: true, reclaimedAt: now, missing,
      ...(graph.task.discussion ? { discussion: { ...graph.task.discussion } } : {}) }
  }

  /**
   * ★ 孤儿任务图回收（2026-10-17）：把**闲置超过 maxOpenMs** 的未收尾任务强制归档。
   *
   * 为什么需要：图在收尾前受归档闸门保护 —— 会话崩了/忘了收尾，那批记录就永远不被归档，
   * 成了"孤儿"。这是闸门带来的新风险，必须有出口。
   * 判据用 `task.lastActivityAt`（open 与每次 update 都会刷新）：**只要还在推进就不会被误收**。
   *
   * @returns `{scanned, archived:[{taskId, idleHours, longTermId, missing}]}`
   */
  async reclaimStaleTasks({ maxOpenMs = DEFAULT_TASK_OPEN_MAX_MS, now = Date.now() } = {}) {
    await this.ensureLoaded()
    const stale = []
    for (const m of this.memories.values()) {
      const tags = m.tags || []
      if (!tags.includes(TASK_GRAPH_TAG) || !tags.includes(TASK_OPEN_TAG) || !m.task) continue
      const last = m.task.lastActivityAt || m.createdAt || 0
      if (now - last >= maxOpenMs) {
        stale.push({ taskId: m.task.id, idleHours: Math.round((now - last) / 3600000) })
      }
    }
    const archived = []
    for (const s of stale) {
      const r = await this.expireTask({ taskId: s.taskId, now, maxOpenMs })
      if (r && r.ok) {
        archived.push({ taskId: s.taskId, idleHours: s.idleHours, graphId: r.graphId, reclaimedAt: r.reclaimedAt, missing: r.missing })
      }
    }
    return { scanned: stale.length, archived }
  }
}
