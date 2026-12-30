// Skills are a versioned collection, not a mutable 'current' document.
import { createHash, randomUUID } from 'node:crypto'
import { findRuleBreaches } from './skill-maintainer.js'
import { hasSecret } from './secret-patterns.js'
import { readRegistry, changeRegistry } from './skill-registry.js'

const bad = (code, reason = code) => ({ ok: false, code, reason })
const invalid = () => bad('INVALID_ARGS')
const address = (name, version) => 'skill:' + name + (version ? '@' + version : '')
const number = n => Number.isSafeInteger(n) && n > 0
const text = (s, size) => typeof s === 'string' && s.length <= size && s.trim() !== '' && !s.includes(String.fromCharCode(0))
const token = (s, size = 128) => text(s, size) && !/[\s\p{C}]/u.test(s)
export const skillName = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s) && !Object.hasOwn(Object.prototype, s)
export const catalogName = name => skillName(name) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
class Refused extends Error { constructor(receipt) { super(receipt.code); this.receipt = receipt } }
const actions = {
  save: 'name parent description body why evidence origin delivery opId',
  list: 'query limit offset', open: 'name version id purpose taskId',
  feedback: 'usageId text opId', retire: 'name version reason opId',
  delivery: 'name delivery opId', diff: 'name version otherVersion',
}
function identify(a) {
  if (a.id === undefined) return { name: a.name, version: a.version }
  if (typeof a.id !== 'string' || a.name !== undefined || a.version !== undefined) return {}
  const m = /^skill:([a-zA-Z0-9._-]+)(?:@([1-9][0-9]*))?$/.exec(a.id)
  return m ? { name: m[1], version: m[2] ? Number(m[2]) : undefined } : {}
}
function summary(v) {
  const { version, parent, description, status, reason, origin, createdAt } = v
  return { version, ...(parent ? { parent } : {}), description, status, reason: reason || '', origin, createdAt }
}
const overview = s => ({ name: s.name, delivery: s.delivery, versions: s.versions.map(summary) })
const get = (s, n) => s?.versions.find(v => v.version === n)
function inspectState(db, a) {
  if (a.action === 'list') {
    const { query = '', limit = 20, offset = 0 } = a
    if (typeof query !== 'string' || query.length > 200 || !number(limit) || limit > 50 || !Number.isSafeInteger(offset) || offset < 0) return invalid()
    const matches = Object.values(db.skills).filter(s => [s.name, ...s.versions.map(v => v.description)].some(x => x.toLowerCase().includes(query.trim().toLowerCase())))
      .sort((x, y) => x.name.localeCompare(y.name))
    return { ok: true, items: matches.slice(offset, offset + limit).map(overview), total: matches.length,
      ...(offset + limit < matches.length ? { nextOffset: offset + limit } : {}) }
  }
  const {name, version} = identify(a)
  if (!skillName(name) || (version !== undefined && !number(version))) return invalid()
  const s = db.skills[name]
  if (!s) return bad('SKILL_NOT_FOUND')
  const id = address(name, version)
  if (a.action === 'open' && !version) return a.purpose === 'use' ? bad('VERSION_REQUIRED') : { ok: true, id, ...overview(s) }
  const v = get(s, version)
  if (!v) return bad('VERSION_NOT_FOUND')
  if (a.action === 'diff') {
    if (!number(a.otherVersion)) return invalid()
    const other = get(s, a.otherVersion)
    if (!other) return bad('VERSION_NOT_FOUND')
    const changes = {}
    for (const field of ['description', 'body', 'status', 'reason']) {
      if (v[field] !== other[field]) changes[field] = { before: v[field] ?? '', after: other[field] ?? '' }
    }
    return { ok: true, name, version, otherVersion: other.version, changes }
  }
  const info = { id, name, ...summary(v), delivery: s.delivery }
  if (a.purpose === 'use' && !['formal', 'pending'].includes(v.status)) return { ...bad('VERSION_UNAVAILABLE'), ...info }
  return { ok: true, ...info, ...(v.status === 'retired' ? {} : { body: v.body, evidence: v.evidence, why: v.why }) }
}

// A usage is an explicit request for one version, not proof of successful execution.
function use(db, a, ctx) {
  const data = inspectState(db, a)
  if (!data.ok) return data
  if (ctx.catalogBody !== undefined && (data.status !== 'formal' || data.delivery !== 'catalog' || data.body !== ctx.catalogBody || db.skills[data.name].versions.length !== 1)) return bad('STALE_CATALOG')
  const usageId = randomUUID()
  db.uses[usageId] = { id: usageId, sessionId: ctx.sessionId, workId: ctx.workId, taskId: a.taskId || ctx.taskId,
    name: data.name, version: data.version, createdAt: Date.now() }
  return { ...data, usageId }
}
function mutate(db, a, ctx) {
  const key = createHash('sha256').update(JSON.stringify([ctx.sessionId, a.opId])).digest('hex')
  const digest = createHash('sha256').update(JSON.stringify(Object.entries(a).sort(([x], [y]) => x.localeCompare(y)))).digest('hex')
  const prior = db.ops[key]
  if (prior) return prior.digest === digest ? prior.receipt : bad('OP_CONFLICT')
  const receipt = commit(db, a, ctx)
  if (receipt.ok) db.ops[key] = { digest, receipt }
  return receipt
}
function commit(db, a, ctx) {
  const createdAt = Date.now()
  const {name, action, delivery} = a
  if (action === 'feedback') {
    if (!token(a.usageId) || !text(a.text, 8000)) return invalid()
    const usage = Object.hasOwn(db.uses, a.usageId) && db.uses[a.usageId]
    if (!usage || usage.sessionId !== ctx.sessionId) return bad('USAGE_NOT_FOUND')
    const feedbackId = randomUUID()
    const {name: target, version} = usage
    db.feedback[feedbackId] = { id: feedbackId, name: target, version, usageId: usage.id, text: a.text, createdAt, status: 'pending' }
    return { ok: true, id: address(target, version), name: target, version, feedbackId }
  }
  if (!skillName(name) || (delivery !== undefined && !['reference','catalog'].includes(delivery))) return invalid()
  if (delivery === 'catalog' && !catalogName(name)) return bad('INVALID_CATALOG_NAME')
  const s = db.skills[name]
  if (action === 'save') {
    if (ctx.createWriteBack === false) return bad('CREATION_DISABLED')
    if (a.origin !== undefined && a.origin !== 'single-event') return bad('EXTERNAL_REQUIRES_CONSENT', '外部来源请走原提案与用户确认流程')
    if (!text(a.description, 1200) || /[\r\n]/.test(a.description) || !text(a.body, 32000) || !text(a.evidence, 8000) || (a.why !== undefined && !text(a.why, 2000))) return invalid()
    if (findRuleBreaches(a.description + '\n' + a.body).length) return bad('BOUNDARY_VIOLATION')
    if (s && !number(a.parent)) return bad('PARENT_REQUIRED')
    if (a.parent !== undefined && (!number(a.parent) || !get(s, a.parent))) return bad('INVALID_PARENT')
    if (s && delivery !== undefined && s.delivery !== delivery) return bad('USE_DELIVERY_ACTION')
    const entry = s || { name, delivery: delivery || 'reference', versions: [] }
    const version = entry.versions.reduce((n, v) => Math.max(n, v.version), 0) + 1
    if (!number(version)) return bad('VERSION_OVERFLOW')
    entry.versions.push({ version, parent: a.parent ?? null, description: a.description.trim(), body: a.body,
      status: 'pending', origin: ctx.compatOrigin || 'single-event', evidence: a.evidence, why: a.why || '', createdAt,
      sessionId: ctx.sessionId, workId: ctx.workId })
    db.skills[name] = entry
    return { ok: true, id: address(name, version), name, version, delivery: entry.delivery, status: 'pending' }
  }
  if (!s) return bad('SKILL_NOT_FOUND')
  if (action === 'delivery') {
    if (!delivery) return invalid()
    s.delivery = delivery
    return { ok: true, name, delivery }
  }
  if (!number(a.version) || !text(a.reason, 2000)) return invalid()
  const v = get(s, a.version)
  if (!v) return bad('VERSION_NOT_FOUND')
  if (v.status === 'retired') return bad('ALREADY_RETIRED')
  v.retirement = { at: createdAt, previousStatus: v.status, previousReason: v.reason, sessionId: ctx.sessionId }
  v.status = 'retired'
  v.reason = a.reason
  return { ok: true, id: address(name, v.version), name, version: v.version, status: v.status }
}

export async function skillAction(a, ctx) {
  if (!a || Object.getPrototypeOf(a) !== Object.prototype || !Object.hasOwn(a,'action') || typeof a.action !== 'string' || !Object.hasOwn(actions,a.action)) return invalid()
  const allowed = actions[a.action].split(' ')
  if (Object.keys(a).some(k => k !== 'action' && !allowed.includes(k))) return invalid()
  if (!ctx?.dataFile) return bad('NO_STORE')
  if (a.action === 'open' && a.purpose !== undefined && !['use','inspect'].includes(a.purpose)) return invalid()
  const using = a.action === 'open' && a.purpose === 'use'
  const readOnly = !using && ['open','list','diff'].includes(a.action)
  if (a.taskId !== undefined && (!using || !token(a.taskId))) return invalid()
  if (!readOnly && !token(ctx.sessionId,256)) return bad('NO_SESSION')
  if (!using && !readOnly && !token(a.opId)) return bad('OP_ID_REQUIRED')
  if (!readOnly && ctx.canWrite === false) return bad('READ_ONLY')
  if (Object.values(a).some(v => typeof v === 'string' && hasSecret(v))) return bad('SECRET_BLOCKED')
  try {
    if (readOnly) return inspectState(await readRegistry(ctx.dataFile), a)
    if (a.taskId && ctx.store) {
      await ctx.store.ensureLoaded()
      const g = ctx.store.findOpenTask(a.taskId)
      if (!g || (g.sessionId !== ctx.sessionId && !g.task?.assignments?.some(x => x.workerSessionId === ctx.sessionId))) return bad('TASK_SCOPE')
    }
    let recheck
    if (ctx.authorizeSkill) {
      try { recheck = await ctx.authorizeSkill(a) } catch { return bad('SKILL_POLICY_DENIED') }
    }
    return await changeRegistry(ctx.dataFile, db => {
      try { recheck?.() } catch { throw new Refused(bad('SKILL_POLICY_DENIED')) }
      const receipt = using ? use(db, a, ctx) : mutate(db, a, ctx)
      if (!receipt.ok) throw new Refused(receipt) // abort without materializing legacy entries
      return receipt
    })
  } catch (error) {
    if (error instanceof Refused) return error.receipt
    // Unknown commit: the same session may repeat the original operation id.
    return bad('REGISTRY_ERROR', '技能库暂不可用。写入结果不明时用同一会话、原参数和原 opId 核对。')
  }
}

export async function openSkillRef(id, ctx) {
  const r = await skillAction({action: 'open', id}, ctx)
  if (!r.ok) return r.code === 'SKILL_NOT_FOUND' ? {found:false} : {found:false, kind:'skill', code:r.code}
  const detail = r.versions ? r.versions.map(v => `@${v.version} [${v.status}] ${v.description} ${v.reason}`).join('\n')
    : [`@${r.version} [${r.status}] ${r.reason}`, r.status === 'rejected' ? '未通过评审，需修订重提或作废。' : '',
       r.status === 'retired' ? '已作废，仅供追溯。' : r.body].filter(Boolean).join('\n')
  return { found:true, kind:'skill', id:r.id, summary:r.description || r.name, detail,
    ...(r.version ? {version:r.version, status:r.status} : {}) }
}
