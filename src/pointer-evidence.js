import { createHash } from 'node:crypto'
import { parsePointerRef } from './pointer-ref.js'

// Include content, classification and provenance; omit access time, storage
// tier, derived injection receipts, local dormancy, and the record counter.
// A cold-tier move advances version but does not change the cited material.
const BUSINESS_FIELDS = [
  'summary', 'detail', 'source', 'tags', 'salience', 'category', 'kind', 'identityStatus', 'identityKind',
  'sessionId', 'taskId', 'graphId', 'origin', 'ref', 'archiveOf', 'createdAt', 'occurredAt', 'endedAt', 'closedAt',
  'superseded', 'reviewEvent', 'task',
]
const positive = v => Number.isSafeInteger(v) && v > 0
const canonicalSeq = key => /^[1-9][0-9]*$/.test(key) && positive(Number(key))
const uuid = v => typeof v === 'string' && v.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v)

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

function digestOf(record) {
  const material = BUSINESS_FIELDS.map(field => field === 'tags' && Array.isArray(record.tags)
    ? [...record.tags].sort()
    : canonical(record[field]))
  return createHash('sha256').update(JSON.stringify(material)).digest('hex')
}

// Unversioned legacy records had the same logical initial version as v1.
export const evidenceTargetVersion = record => record?.version ?? 1

export function taskEvidenceRef(id, taskId) {
  if (!id.startsWith('ptr:')) return null
  const parsed = id.length > 4096 ? { ok: false } : parsePointerRef(id)
  if (parsed === null) return null
  if (!parsed.ok) return { ok: false, code: 'INVALID_REF' }
  if (parsed.scope === 'task') {
    const [scopeTaskId, path, ...tail] = parsed.path.split('/')
    if (scopeTaskId !== taskId || path !== 'discussion' || tail.length) return { ok: false, code: 'UNAVAILABLE' }
    if (parsed.key === undefined) return { ok: false, code: 'TYPE_MISMATCH' }
    if (!canonicalSeq(parsed.key)) return { ok: false, code: 'INVALID_REF' }
    return { ...parsed, seq: Number(parsed.key), taskId }
  }
  if (parsed.scope !== 'global') return { ok: false, code: 'UNAVAILABLE' }
  if (parsed.rev === undefined && parsed.key === undefined) return { ok: false, code: 'PRECONDITION_REQUIRED' }
  return parsed
}

export function makeTaskEvidence(ref, resolved, record) {
  if (!record || record.id !== resolved.targetId || !uuid(record.id) || !uuid(resolved.pointerId) ||
      !positive(resolved.rev) || (ref.rev !== undefined && ref.rev !== resolved.rev)) return null
  const targetVersion = evidenceTargetVersion(record)
  if (!positive(targetVersion)) return null
  if (ref.seq !== undefined) {
    if (ref.seq !== resolved.seq || record.taskId !== ref.taskId || !record.tags?.includes(`task:${ref.taskId}`)) return null
    return {
      pointerId: resolved.pointerId, rev: resolved.rev, seq: resolved.seq,
      targetId: record.id, targetVersion, digest: digestOf(record),
    }
  }
  if (ref.key === undefined ? (resolved.key !== undefined || resolved.keyRev !== undefined) :
    (ref.key !== resolved.key || !positive(resolved.keyRev) || resolved.keyRev > resolved.rev)) return null
  return {
    pointerId: resolved.pointerId, rev: resolved.rev,
    ...(ref.key === undefined ? {} : { key: resolved.key, keyRev: resolved.keyRev }),
    targetId: record.id, targetVersion, digest: digestOf(record),
  }
}

export function taskEvidenceState(evidence, record) {
  if (!record || record.id !== evidence.targetId) return 'TARGET_MISSING'
  if (record.source === 'deprecated' || record.supersededBy) return 'TARGET_DEPRECATED'
  return digestOf(record) === evidence.digest ? 'TARGET_OK' : 'TARGET_CHANGED'
}

export function taskEvidenceKey({ id, evidence }) {
  if (!evidence) return id
  const { pointerId, rev, key, keyRev, seq, targetId, targetVersion, digest } = evidence
  return JSON.stringify([pointerId, rev, key, keyRev, seq, targetId, targetVersion, digest])
}

export function taskFixedTargetIds(task) {
  const entries = [task.done, task.uses].flatMap(list => Array.isArray(list) ? list : [])
  return entries.filter(entry => uuid(entry?.id) && entry.evidence?.targetId === entry.id).map(entry => entry.id)
}
