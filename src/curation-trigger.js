/**
 * 自动 curation 触发判据（纯逻辑，便于测试）。
 *
 * 只回答“现在该不该整理”，不启动模型、不写记忆。
 * 身份：同层装不下的新候选达阈值或超龄；成功整理后旧候选不再重复触发。
 * 经验：按时间，距上次整理/首条经验 >= 7 天；不再按条数触发。
 */

import { readFile } from 'node:fs/promises'
import { acquireLock, assertLockHeld, releaseLock, atomicWriteFile } from './store-lock.js'
import {
  identityKindOf, identityBudgetOf, isIdentityPointer,
  autobiographyCategoryOf,
  IDENTITY_KIND_PORTRAIT, IDENTITY_KIND_RULE,
} from './store.js'

const DAY = 24 * 3600 * 1000

function activeAuto(store) {
  return [...(store?.memories?.values?.() || [])].filter((m) => {
    if (!m || m.supersededBy || m.source === 'deprecated') return false
    if (m.source !== 'autobiography') return false
    if (m.identityStatus === 'candidate' || m.identityStatus === 'archived') return false
    return true
  })
}

function latestRevision(store, action) {
  let best = null
  for (const m of store?.memories?.values?.() || []) {
    if (!(m.tags || []).includes(`${action}-revision`)) continue
    if (!best || (m.createdAt || 0) > (best.createdAt || 0)) best = m
  }
  return best
}

export function evaluateCurationDue(store, {
  now = Date.now(),
  identityCandidateTrigger = 5,
  identityFallbackDays = 30,
  experienceIntervalDays = 7,
  identityCooldownHours = 24,
  identityBudget,
} = {}) {
  const auto = activeAuto(store)
  const core = auto.filter(m => autobiographyCategoryOf(m) === 'identity' && !isIdentityPointer(m))
  const chars = m => String(m.summary || '').length
  const coreChars = core.reduce((n,m) => n + chars(m), 0)
  const used = new Map()
  for (const m of core) {
    const kind = identityKindOf(m)
    used.set(kind, (used.get(kind) || 0) + chars(m))
  }
  const last = latestRevision(store, 'identity')?.createdAt || 0
  const candidates = [...(store?.memories?.values?.() || [])].filter(m => {
    if (!m || m.supersededBy || m.source !== 'autobiography' || m.identityStatus !== 'candidate' ||
        autobiographyCategoryOf(m) !== 'identity' || isIdentityPointer(m)) return false
    const kind = identityKindOf(m)
    return identityBudget != null ? coreChars >= identityBudget : (used.get(kind) || 0) + chars(m) > identityBudgetOf(kind, store.identityConfig)
  })
  // A revision already considered the previous pressure. It did not promote or remove candidates.
  const pending = candidates.filter(m => !last || m.createdAt > last)
  const oldest = pending.reduce((min,m) => Math.min(min, m.createdAt || now), now)
  const candidateAgeDays = Math.floor((now - oldest) / DAY)
  const cooled = !last || now - last >= Math.max(1, identityCooldownHours) * 3600000
  const budget = identityBudget ?? (identityBudgetOf(IDENTITY_KIND_PORTRAIT, store.identityConfig) +
    identityBudgetOf(IDENTITY_KIND_RULE, store.identityConfig))
  const metrics = { coreChars, identityBudget:budget, candidates:candidates.length, pending:pending.length, oldestCandidateAgeDays:candidateAgeDays }
  if (cooled && pending.length && (pending.length >= identityCandidateTrigger || candidateAgeDays > identityFallbackDays)) {
    return { due:true, action:'identity', reason:`同层容量不足，未处理候选 ${pending.length} 条，最老 ${candidateAgeDays} 天`, metrics }
  }

  const experiences = auto.filter((m) => autobiographyCategoryOf(m) === 'experience')
  const lastRevision = latestRevision(store, 'experience')
  const oldestExperience = experiences.reduce((min, m) => Math.min(min, m.createdAt || now), now)
  const baseline = lastRevision?.createdAt || (experiences.length ? oldestExperience : 0)
  const baselineAgeDays = baseline ? Math.floor((now - baseline) / DAY) : null
  if (baseline && baselineAgeDays >= Number(experienceIntervalDays || 7)) {
    return {
      due: true,
      action: 'experience',
      reason: `距上次经验整理/首条经验 ${baselineAgeDays} 天 ≥ ${experienceIntervalDays}`,
      metrics: { experiences: experiences.length, lastRevisionAgeDays: baselineAgeDays },
    }
  }

  return {
    due: false,
    action: null,
    reason: '无到期条件',
    metrics: {
      ...metrics,
      experiences: experiences.length, lastRevisionAgeDays: baselineAgeDays,
    },
  }
}

// Reserve before dispatch. A crash after reservation delays retry rather than duplicating the task.
export function reserveIdentityAttempt(dataFile, hours = 24, now = Date.now()) {
  return reserveAttempt(dataFile + '.identity-dispatch.json', Math.max(1, Number(hours)) * 3600000, now)
}

export function reserveExperienceAttempt(dataFile, days = 7, now = Date.now()) {
  return reserveAttempt(dataFile + '.experience-dispatch.json', Math.max(1, Number(days)) * DAY, now)
}

async function reserveAttempt(file, cooldown, now) {
  if (!Number.isFinite(cooldown) || !Number.isSafeInteger(now) || now < 1) throw Error('INVALID_DISPATCH_TIME')
  const lock = await acquireLock(file)
  if (!lock.ok) throw Error('DISPATCH_LOCK_UNAVAILABLE')
  try {
    let last = 0
    try { last = JSON.parse(await readFile(file, 'utf8')).at }
    catch (e) { if (e.code !== 'ENOENT') throw e }
    if (!Number.isSafeInteger(last) || last < 0) throw Error('INVALID_DISPATCH_TIME')
    if (last && now - last < cooldown) return false
    await atomicWriteFile(file, JSON.stringify({at:now}), () => assertLockHeld(lock))
    return true
  } finally { await releaseLock(file, lock) }
}
