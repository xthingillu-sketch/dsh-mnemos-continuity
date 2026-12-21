import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { lstatSync } from 'node:fs'
import { taskLogFileFor } from './task-log-db.js'
import { hasSecret } from './secret-patterns.js'
import { parsePointerRef } from './pointer-ref.js'
import { mapKey } from './pointer-map.js'
import { PointerStore, pointerFileFor, validateAttachmentAccess } from './pointer-store.js'
import { attachTaskLog, validateLogAttachmentAccess } from './task-log.js'
import { AttachmentJournal } from './attachment-journal.js'

// A compound write is not a cross-database transaction. Recovery always needs
// the original caller and request; the journal contains no summary or body.
const FIELDS = ['content','summary','tags','salience','source','taskId','attach']
const ACTIONS = new Map([
  ['create', ['type','reason']], ['set', ['expectedRev','reason']],
  ['put', ['key','expectedKeyRev','reason']], ['append', ['replyTo']],
])
const RESERVED_TAGS = new Set(['task-graph','task-review-event','task-handoff','task-result','task-summary','identity-pointer'])
const fail = code => ({ ok: false, code, attachmentPending: false })
const unavailable = () => fail('UNAVAILABLE')
const invalid = () => fail('INVALID_ARGS')
const token = (s, n) => typeof s === 'string' && s.length > 0 && s.length <= n && !/[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u.test(s)
const plain = v => v !== null && typeof v === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(v))

function dataFields(value, keys) {
  return plain(value) && Reflect.ownKeys(value).every(k => {
    const d = Object.getOwnPropertyDescriptor(value,k)
    return keys.includes(k) && d.enumerable && Object.hasOwn(d,'value')
  })
}

function prepare(input, actor) {
  if (!plain(actor) || !Object.hasOwn(actor,'sessionId') || !Object.hasOwn(actor,'maintainer') ||
      !token(actor.sessionId,256) || typeof actor.maintainer !== 'boolean') return unavailable()
  if (!dataFields(input,FIELDS) || !Object.hasOwn(input,'attach') || !plain(input.attach)) return invalid()
  const { content, summary, taskId, attach } = input
  const { source = 'internal', salience = 'normal', tags = [] } = input
  const extra = ACTIONS.get(attach.action)
  if (!extra || !dataFields(attach,['id','action','opId',...extra]) || !token(attach.opId,128) ||
      typeof content !== 'string' || typeof summary !== 'string' || !content.trim() || !summary.trim() ||
      !['internal','external','validation'].includes(source) || !['high','normal','low'].includes(salience) ||
      !Array.isArray(tags) || [...tags].some(s => typeof s !== 'string' || !s.trim()) ||
      (taskId !== undefined && !token(taskId,128))) return invalid()
  const ref = typeof attach.id === 'string' && attach.id.length <= 4096 && parsePointerRef(attach.id)
  if (!ref?.ok || ref.rev !== undefined || ref.key !== undefined) return fail('INVALID_REF')
  const log = attach.action === 'append'
  if (log !== (ref.scope === 'task') || (log && (ref.path.split('/').length !== 2 || !ref.path.endsWith('/discussion')))) return fail('INVALID_REF')
  const forbidden = tags.some(s => RESERVED_TAGS.has(s.trim()) || /(?:^|\s)assign[:=]/iu.test(s))
  if (log && tags.some(s => /^task[:=]/iu.test(s) && s !== `task:${taskId}`)) return fail('INVALID_TARGET')
  if (log && (forbidden || taskId !== ref.path.split('/')[0] || !tags.includes(`task:${taskId}`))) return fail('INVALID_TARGET')
  if (forbidden) return invalid()
  if (ref.scope === 'session-id') return unavailable()
  const write = { id: ref.id, action: attach.action, opId: attach.opId }
  for (const k of extra) if (Object.hasOwn(attach,k)) write[k] = attach[k]
  if (write.action === 'put') {
    write.key = mapKey(ref.id,write.key)
    if (write.key === null) return fail('INVALID_REF')
  }
  if (hasSecret(`${summary}\n${content}`)) return invalid()
  if ([actor.sessionId, content, summary, taskId, ...tags, ...Object.values(write)].some(v => typeof v === 'string' && hasSecret(v))) return invalid()
  const unique = [...new Set(tags.map(t => t.replace(/^task=(?=[^=:\s]+$)/u,'task:')))]
  const fields = { content, summary, tags: unique, source, salience, ...(taskId ? { taskId } : {}) }
  const key = { scope: log ? `task:${taskId}` : ref.scope, sessionId: actor.sessionId, opId: write.opId }
  return { ok: true, key, fields, write, log }
}

// Compare the durable business fields, not access times or archival tier.
// A graph creator can acquire an automatic task label at the original save.
function targetError(m, row, fields) {
  if (!m) return 'TARGET_MISSING'
  if (m.source === 'deprecated' || m.supersededBy) return 'TARGET_DEPRECATED'
  if (m.id !== row.memoryId || m.createdAt !== row.createdAt || m.sessionId !== row.sessionId ||
      m.summary !== fields.summary || m.detail !== fields.content || m.source !== fields.source ||
      m.salience !== fields.salience || (m.taskId ?? null) !== (fields.taskId ?? null) ||
      m.task || m.kind || m.reviewEvent) return 'TARGET_CHANGED'
  if (isDeepStrictEqual(m.tags,fields.tags)) return null
  const tag = `task:${fields.taskId}`
  return fields.taskId && !fields.tags.includes(tag) && isDeepStrictEqual(m.tags,[...fields.tags,tag])
    ? null : 'TARGET_CHANGED'
}

function failureCode(e) {
  return ['BUSY','UNAVAILABLE','INVALID_ARGS','CONFLICT'].includes(e?.code) ? e.code : 'STORE_UNAVAILABLE'
}

export class AttachmentStore {
  #memory
  #pointers
  #journal

  constructor(memoryStore, pointerStore = new PointerStore(memoryStore.dataFile)) {
    this.#memory = memoryStore
    this.#pointers = pointerStore
    this.#journal = new AttachmentJournal(memoryStore.dataFile)
  }

  async remember(input, actor) {
    let plan
    try { plan = prepare(input,actor) } catch { return invalid() }
    if (!plan.ok) return plan
    try {
      return await this.#memory.withAttachmentWrite(ctx => this.#apply(ctx,plan,actor))
    } catch (error) { return fail(failureCode(error)) }
  }

  async #apply(ctx, {key, fields, write, log}, actor) {
    let row, memorySaved = false
    let legacyPrivate = false
    const request = { ...write, target: randomUUID() }
    const authorize = () => {
      if (actor.sessionId !== key.sessionId) return unavailable()
      return log ? validateLogAttachmentAccess(request,actor,ctx.view)
                 : validateAttachmentAccess(request,actor,ctx.view)
    }
    const check = () => {
      ctx.check()
      if (!authorize().ok) throw Object.assign(new Error('UNAVAILABLE'), {code:'UNAVAILABLE'})
    }
    const preparePublication = receipt => {
      check()
      row = this.#journal.preparePublication(row, receipt, check)
    }
    const execute = mode => log
      ? attachTaskLog(this.#memory, request, actor, ctx.view, mode, row?.pointerId, preparePublication)
      : this.#pointers.attach(request, actor, ctx.view, mode, row?.pointerId, preparePublication, legacyPrivate)
    const reject = code => {
      if (code === 'UNAVAILABLE' || !authorize().ok) return unavailable()
      if (!row) return fail(code)
      return { ok: false, code, memoryId: row.memoryId, memorySaved, attachmentPending: true }
    }
    try {
      const access = authorize()
      if (!access.ok) return fail(access.code)
      // Both objects use fixed key order. Preserve literal text; normalize only
      // the same name, key, defaults and tags that the stores normalize.
      // Bind visibility to the original reservation. An old session create may
      // have saved its memory before upgrading, but not yet published the Ref.
      const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex')
      const sessionCreate = key.scope === 'session' && write.action === 'create'
      const requestHash = digest(sessionCreate ? [fields,write,'shared-session-v1'] : [fields,write])
      const prior = await this.#journal.get(key,check,{missingMain: !ctx.view.exists})
      check()
      if (prior && prior.requestHash !== requestHash) {
        if (!sessionCreate || prior.requestHash !== digest([fields,write])) return fail('OP_REUSED')
        legacyPrivate = true
      }
      row = prior
      if (row) request.target = row.memoryId
      if (!row || row.stage === 'reserved') {
        if (!ctx.view.exists) {
          const main = this.#memory.dataFile
          if (ctx.view.hasTombstones || [pointerFileFor(main),taskLogFileFor(main)].some(
            file => lstatSync(file, {throwIfNoEntry:false}))) return reject('STORE_UNAVAILABLE')
        }
        const probe = await execute('probe')
        check()
        if (!probe.ok) return reject(probe.code)
        if (probe.replay) return reject('OP_REUSED')
        if (!row) {
          const wanted = { ...key, requestHash, memoryId: request.target, createdAt: Date.now(),
            pointerId: probe.pointerId, stage: 'reserved', receipt: null }
          const actual = await this.#journal.reserve(wanted,check)
          if (isDeepStrictEqual(actual,wanted)) row = actual
          check()
          if (actual.requestHash !== requestHash) return fail('OP_REUSED')
          if (!row) return fail('CONFLICT')
        }
        if (ctx.view.tombstoned(row.memoryId)) return reject('TARGET_MISSING')
        if (ctx.view.lookup(row.memoryId)) return reject('CONFLICT')
        row = await this.#journal.advance(row,'writing',null,check)
        check()
        await ctx.insert(fields,row.memoryId,key.sessionId,row.createdAt)
      }
      // Never recreate a missing target after writing was armed: even after
      // tombstone retention expires a real hard deletion must win.
      check()
      const record = ctx.view.lookup(row.memoryId)
      memorySaved = !!record
      const problem = targetError(record,row,fields)
      if (problem) return reject(problem)
      if (row.stage === 'writing') row = await this.#journal.advance(row,'saved',null,check)
      check()
      if (row.stage === 'saved') {
        // A successful native transaction must first write a durable candidate.
        // Ambiguous publication is never treated as a new operation.
        const applied = await execute('commit')
        check()
        if (!applied.ok) return reject(applied.code)
        if (row.stage !== 'publishing' || !isDeepStrictEqual(applied,row.receipt)) return reject('CONFLICT')
      }
      // Re-read before confirming even the first response. A candidate alone
      // is not proof of publication. Neither publishing nor done may recreate
      // a missing object or issue a second native transaction on retry.
      const confirmed = await execute('probe')
      check()
      if (!confirmed.ok) return reject(confirmed.code)
      if (!isDeepStrictEqual(confirmed.replay,row.receipt)) return reject('CONFLICT')
      if (row.stage === 'publishing') row = await this.#journal.advance(row,'done',confirmed.replay,check)
      check()
      return { ok: true, id: row.memoryId, summary: fields.summary, memoryId: row.memoryId,
        attachmentPending: false, attachment: row.receipt }
    } catch (error) { return reject(failureCode(error)) }
  }
}
