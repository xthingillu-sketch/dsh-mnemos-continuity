// Independent black-box acceptance for the skill-body update (verify assignment).
// Contract source: task graph e64a5c40-43cb-470b-a452-ce440e33dad8, docs/技能体.md.
// Covers: two entries, explicit version choice, legacy import, rejected/retired,
// idempotent retry/conflict, unique usage attribution, secret/external guards.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { skillAction, openSkillRef } from '../src/skill-body.js'
import { readRegistry, changeRegistry } from '../src/skill-registry.js'
import { listSkills } from '../src/skill-provider.js'
import { MemoryStore } from '../src/store.js'

const SESSION = 'verify-skill-session'
const WORK = 'verify-skill-work'
const BODY1 = 'BODY-ALPHA-ONE'
const BODY2 = 'BODY-ALPHA-TWO'

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-skill-accept-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
  const dataFile = path.join(root, 'memory.json')
  return { root, dataFile, ctx: { dataFile, sessionId: SESSION, workId: WORK } }
}

function save(over = {}) {
  return {
    action: 'save', name: 'alpha-skill', description: '当需要验收技能体时使用',
    body: BODY1, evidence: '独立验收会话内实测', opId: 'save-1', ...over,
  }
}

const versionsOf = (state, name) => (state.skills[name] ? state.skills[name].versions : [])
const feedbackOf = (state, usageId) => Object.values(state.feedback).filter(row => row.usageId === usageId)

test('two entries: save is immediately readable; bare address is summary, exact address has body/status', async t => {
  const { ctx, dataFile } = await fixture(t)
  const saved = await skillAction(save(), ctx)
  assert.equal(saved.ok, true)
  assert.equal(saved.id, 'skill:alpha-skill@1')
  assert.equal(saved.name, 'alpha-skill')
  assert.equal(saved.version, 1)
  assert.equal(saved.status, 'pending')

  const exact = await openSkillRef('skill:alpha-skill@1', ctx)
  assert.equal(exact.found, true)
  assert.equal(exact.kind, 'skill')
  assert.equal(exact.version, 1)
  assert.equal(exact.status, 'pending')
  assert.ok(exact.detail.includes(BODY1))

  const bare = await openSkillRef('skill:alpha-skill', ctx)
  assert.equal(bare.found, true)
  assert.equal(bare.kind, 'skill')
  assert.equal(bare.version, undefined, 'bare address must not pick a version')
  assert.equal(bare.status, undefined)
  assert.equal(bare.detail.includes(BODY1), false, 'bare address must not return the body')
  assert.ok(bare.detail.includes('alpha-skill') || String(bare.summary).includes('alpha-skill'))

  const missing = await openSkillRef('skill:no-such-skill', ctx)
  assert.equal(missing.found, false)

  const inspected = await skillAction({ action: 'open', name: 'alpha-skill', version: 1 }, ctx)
  assert.equal(inspected.ok, true)
  assert.equal(inspected.body, BODY1)
  assert.equal(inspected.status, 'pending')
  assert.equal(inspected.usageId, undefined)
  const inspectedById = await skillAction({ action: 'open', id: 'skill:alpha-skill@1' }, ctx)
  assert.equal(inspectedById.ok, true)
  assert.equal(inspectedById.usageId, undefined)

  const bareAction = await skillAction({ action: 'open', name: 'alpha-skill' }, ctx)
  assert.equal(bareAction.ok, true)
  assert.ok(Array.isArray(bareAction.versions))
  assert.equal(bareAction.versions.length, 1)
  assert.equal(bareAction.versions[0].version, 1)
  assert.equal(bareAction.versions[0].status, 'pending')
  assert.equal(bareAction.body, undefined)
  const bareUse = await skillAction({ action: 'open', name: 'alpha-skill', purpose: 'use' }, ctx)
  assert.equal(bareUse.ok, false, 'use must name an exact version')
  assert.equal(bareUse.usageId, undefined)

  const beforeUse = await readRegistry(dataFile)
  assert.equal(Object.keys(beforeUse.uses).length, 0, 'inspect/viewing must not create usage')

  const used = await skillAction({ action: 'open', name: 'alpha-skill', version: 1, purpose: 'use' }, ctx)
  assert.equal(used.ok, true)
  assert.equal(used.body, BODY1)
  assert.equal(used.status, 'pending')
  assert.equal(typeof used.usageId, 'string')
  assert.ok(used.usageId.length > 0)
  const usedAgain = await skillAction({ action: 'open', id: 'skill:alpha-skill@1', purpose: 'use' }, ctx)
  assert.equal(usedAgain.ok, true)
  assert.ok(usedAgain.usageId && usedAgain.usageId !== used.usageId, 'each use has a unique usageId')
  const afterUse = await readRegistry(dataFile)
  assert.equal(Object.keys(afterUse.uses).length, 2)

  const listed = await skillAction({ action: 'list' }, ctx)
  assert.equal(listed.ok, true)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].name, 'alpha-skill')
  assert.equal(listed.items[0].delivery, 'reference')
})

test('versions: arbitrary parent, no auto-selection, list hides bodies, delivery is skill-level', async t => {
  const { ctx, dataFile } = await fixture(t)
  assert.ok((await skillAction(save({ opId: 'v1' }), ctx)).ok)
  assert.ok((await skillAction(save({ body: BODY2, description: '第二版触发条件', evidence: '第二次实测', parent: 1, opId: 'v2' }), ctx)).ok)
  const v3 = await skillAction(save({ body: 'BODY-ALPHA-THREE', description: '第三版触发条件', evidence: '第三次实测', parent: 1, opId: 'v3' }), ctx)
  assert.equal(v3.ok, true)
  assert.equal(v3.version, 3)

  const state = await readRegistry(dataFile)
  const versions = versionsOf(state, 'alpha-skill')
  assert.deepEqual(versions.map(v => v.version), [1, 2, 3])
  assert.equal(versions[0].parent, null)
  assert.equal(versions[1].parent, 1)
  assert.equal(versions[2].parent, 1, 'a new version may branch from any existing parent')
  assert.equal(versions[0].body, BODY1)
  assert.equal(versions[1].body, BODY2)

  const listed = await skillAction({ action: 'list', query: '验收' }, ctx)
  assert.equal(listed.ok, true)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].versions.length, 3)
  assert.equal(listed.items[0].delivery, 'reference')
  const listedText = JSON.stringify(listed.items)
  assert.equal(listedText.includes(BODY1), false, 'list must not return bodies')
  assert.equal(listedText.includes(BODY2), false, 'list must not return bodies')
  const filteredOut = await skillAction({ action: 'list', query: '不存在的查询词-xyz' }, ctx)
  assert.equal(filteredOut.ok, true)
  assert.equal(filteredOut.items.length, 0)

  const bare = await skillAction({ action: 'open', name: 'alpha-skill' }, ctx)
  assert.equal(bare.ok, true)
  assert.equal(bare.versions.length, 3)
  assert.equal(bare.body, undefined)
  assert.equal(bare.version, undefined)

  const one = await skillAction({ action: 'open', name: 'alpha-skill', version: 1 }, ctx)
  assert.equal(one.ok, true)
  assert.equal(one.version, 1)
  assert.equal(one.body, BODY1, 'v1 stays v1 after newer versions exist')
  const two = await openSkillRef('skill:alpha-skill@2', ctx)
  assert.equal(two.found, true)
  assert.equal(two.version, 2)
  assert.equal(two.status, 'pending')
  assert.ok(two.detail.includes(BODY2))
  assert.equal(two.detail.includes(BODY1), false, 'exact read returns only the chosen version body')

  const absentVersion = await skillAction({ action: 'open', name: 'alpha-skill', version: 99 }, ctx)
  assert.equal(absentVersion.ok, false, 'unknown version must not fall back to latest')
  assert.equal(absentVersion.body, undefined)
  assert.equal((await openSkillRef('skill:alpha-skill@99', ctx)).found, false)

  const delivered = await skillAction({ action: 'delivery', name: 'alpha-skill', delivery: 'catalog', opId: 'deliver-1' }, ctx)
  assert.equal(delivered.ok, true)
  assert.equal(delivered.delivery, 'catalog')
  const listed2 = await skillAction({ action: 'list' }, ctx)
  assert.equal(listed2.items[0].delivery, 'catalog')
  const retry = await skillAction({ action: 'delivery', name: 'alpha-skill', delivery: 'catalog', opId: 'deliver-1' }, ctx)
  assert.equal(retry.ok, true)
  assert.equal(retry.delivery, 'catalog')
  const conflict = await skillAction({ action: 'delivery', name: 'alpha-skill', delivery: 'reference', opId: 'deliver-1' }, ctx)
  assert.equal(conflict.ok, false)
  assert.equal((await readRegistry(dataFile)).skills['alpha-skill'].delivery, 'catalog')
  const invalidDelivery = await skillAction({ action: 'delivery', name: 'alpha-skill', delivery: 'always', opId: 'deliver-2' }, ctx)
  assert.equal(invalidDelivery.ok, false)

  // catalog discovery still never picks a version for the caller
  const bareUse = await skillAction({ action: 'open', name: 'alpha-skill', purpose: 'use' }, ctx)
  assert.equal(bareUse.ok, false)
  assert.equal((await readRegistry(dataFile)).skills['alpha-skill'].versions.length, 3)
})

test('legacy: old SKILL.md is lazily imported read-only, marked legacy, never overwritten', async t => {
  const { root, dataFile, ctx } = await fixture(t)
  const store = new MemoryStore(dataFile)
  await store.remember({ summary: '旧库记忆', content: '旧库正文，不得被技能体改动' })
  const memoryBefore = await readFile(dataFile, 'utf8')

  const legacyDir = path.join(root, 'skills', 'legacy-helper')
  await mkdir(legacyDir, { recursive: true })
  const legacyRaw = ['---', 'name: legacy-helper', 'description: 旧目录技能', '---', '旧正文第一行。', '旧正文第二行。', ''].join('\n')
  const legacyFile = path.join(legacyDir, 'SKILL.md')
  await writeFile(legacyFile, legacyRaw, 'utf8')

  const bare = await openSkillRef('skill:legacy-helper', ctx)
  assert.equal(bare.found, true)
  assert.equal(bare.kind, 'skill')
  assert.equal(bare.version, undefined)
  assert.equal(bare.detail.includes('旧正文第一行'), false, 'bare address only lists version summaries')
  const exact = await openSkillRef('skill:legacy-helper@1', ctx)
  assert.equal(exact.found, true)
  assert.equal(exact.version, 1)
  assert.equal(exact.status, 'formal')
  assert.ok(exact.detail.includes('旧正文第一行。'))
  assert.ok(exact.detail.includes('旧正文第二行。'))
  assert.equal(await readFile(legacyFile, 'utf8'), legacyRaw, 'reading must not rewrite the old file')

  const imported = await readRegistry(dataFile)
  const legacy = imported.skills['legacy-helper']
  assert.ok(legacy, 'legacy skill must be imported lazily')
  assert.equal(legacy.legacy, true)
  assert.equal(legacy.delivery, 'catalog')
  assert.equal(legacy.versions.length, 1)
  const lv = legacy.versions[0]
  assert.equal(lv.version, 1)
  assert.equal(lv.parent, null)
  assert.equal(lv.status, 'formal')
  assert.equal(lv.origin, 'legacy')
  assert.equal(lv.legacy, true)
  assert.equal(lv.reason, 'legacy-directory')
  assert.equal(lv.legacySnapshot.raw, legacyRaw)
  assert.equal(lv.legacySnapshot.file, 'skills/legacy-helper/SKILL.md')
  assert.equal(lv.legacySnapshot.sha256, createHash('sha256').update(legacyRaw).digest('hex'))
  assert.equal(lv.reviewedAt, undefined, 'no invented review for a legacy skill')
  await assert.rejects(stat(dataFile + '.skills.json'), { code: 'ENOENT' }, 'lazy import/read must not write the sidecar')

  const used = await skillAction({ action: 'open', name: 'legacy-helper', version: 1, purpose: 'use' }, ctx)
  assert.equal(used.ok, true)
  assert.equal(typeof used.usageId, 'string')
  assert.ok(used.usageId)
  assert.equal(await readFile(legacyFile, 'utf8'), legacyRaw, 'using must not rewrite the old file')

  const noParent = await skillAction(save({ name: 'legacy-helper', body: 'REPLACEMENT', opId: 'legacy-overwrite' }), ctx)
  assert.equal(noParent.ok, false, 'a root save cannot overwrite an existing/legacy skill name')
  assert.equal(await readFile(legacyFile, 'utf8'), legacyRaw)

  const revision = await skillAction(save({ name: 'legacy-helper', body: 'LEGACY-V2-BODY', description: '旧技能的新版本', evidence: '新证据', parent: 1, opId: 'legacy-v2' }), ctx)
  assert.equal(revision.ok, true)
  assert.equal(revision.version, 2)
  assert.equal(revision.status, 'pending')
  const after = await readRegistry(dataFile)
  const afterVersions = versionsOf(after, 'legacy-helper')
  assert.equal(afterVersions.length, 2)
  assert.ok(afterVersions[0].body.includes('旧正文第一行。'))
  assert.equal(afterVersions[0].legacy, true)
  assert.equal(afterVersions[0].status, 'formal')
  assert.equal(afterVersions[1].body, 'LEGACY-V2-BODY')
  assert.equal(await readFile(legacyFile, 'utf8'), legacyRaw, 'a new version never overwrites the old file')

  const listedLegacy = await listSkills(path.join(root, 'skills'))
  assert.ok(listedLegacy.some(skill => skill.name === 'legacy-helper'), 'old provider still sees the original skill')

  assert.equal(await readFile(dataFile, 'utf8'), memoryBefore, 'skill sidecar operations must not touch memory.json')
  const reopened = new MemoryStore(dataFile)
  await reopened.load()
  assert.ok([...reopened.memories.values()].some(m => m.summary === '旧库记忆'), 'old memory library still loads')
})

test('rejected and retired: explicit state, no use, no auto-substitute, address stays reachable', async t => {
  const { ctx, dataFile } = await fixture(t)
  assert.ok((await skillAction(save({ opId: 's1' }), ctx)).ok)
  const v2 = await skillAction(save({ body: BODY2, description: '第二版', evidence: 'E2', parent: 1, opId: 's2' }), ctx)
  assert.equal(v2.version, 2)

  const reason = '缺少可核对的真实反例'
  await changeRegistry(dataFile, draft => {
    const version = draft.skills['alpha-skill'].versions.find(v => v.version === 2)
    version.status = 'rejected'
    version.reason = reason
  })

  const rejectedRef = await openSkillRef('skill:alpha-skill@2', ctx)
  assert.equal(rejectedRef.found, true)
  assert.equal(rejectedRef.version, 2)
  assert.equal(rejectedRef.status, 'rejected')
  assert.ok(rejectedRef.detail.includes('未通过评审'))
  assert.ok(rejectedRef.detail.includes('修订重提'))
  assert.ok(rejectedRef.detail.includes('作废'))
  assert.ok(rejectedRef.detail.includes(reason))
  const inspectedRejected = await skillAction({ action: 'open', name: 'alpha-skill', version: 2 }, ctx)
  assert.equal(inspectedRejected.ok, true)
  assert.equal(inspectedRejected.status, 'rejected')
  assert.ok(JSON.stringify(inspectedRejected).includes(reason))
  const rejectedUse = await skillAction({ action: 'open', name: 'alpha-skill', version: 2, purpose: 'use' }, ctx)
  assert.equal(rejectedUse.ok, false)
  assert.equal(rejectedUse.usageId, undefined)
  assert.equal(Object.keys((await readRegistry(dataFile)).uses).length, 0)

  // a rejected version can be superseded by a revised version from that parent; old one stays rejected
  const revised = await skillAction(save({ body: 'BODY-ALPHA-REVISED', description: '修订版触发条件', evidence: '修订证据', parent: 2, opId: 's3' }), ctx)
  assert.equal(revised.ok, true)
  assert.equal(revised.version, 3)
  assert.equal(revised.status, 'pending')
  const afterRevision = await readRegistry(dataFile)
  const stillRejected = versionsOf(afterRevision, 'alpha-skill').find(v => v.version === 2)
  assert.equal(stillRejected.status, 'rejected')
  assert.equal(stillRejected.body, BODY2)

  const retired = await skillAction({ action: 'retire', name: 'alpha-skill', version: 1, reason: '被新证据推翻', opId: 'retire-1' }, ctx)
  assert.equal(retired.ok, true)
  assert.equal(retired.version, 1)
  assert.equal(retired.status, 'retired')
  const retiredRef = await openSkillRef('skill:alpha-skill@1', ctx)
  assert.equal(retiredRef.found, true, 'retired address must stay reachable')
  assert.equal(retiredRef.version, 1)
  assert.equal(retiredRef.status, 'retired')
  assert.ok(retiredRef.detail.includes('被新证据推翻'))
  assert.match(retiredRef.detail, /作废|retired/)
  const inspectedRetired = await skillAction({ action: 'open', name: 'alpha-skill', version: 1 }, ctx)
  assert.equal(inspectedRetired.ok, true)
  assert.equal(inspectedRetired.status, 'retired')
  const retiredUse = await skillAction({ action: 'open', name: 'alpha-skill', version: 1, purpose: 'use' }, ctx)
  assert.equal(retiredUse.ok, false)
  assert.equal(retiredUse.usageId, undefined)

  const retireRetry = await skillAction({ action: 'retire', name: 'alpha-skill', version: 1, reason: '被新证据推翻', opId: 'retire-1' }, ctx)
  assert.equal(retireRetry.ok, true)
  assert.equal(retireRetry.status, 'retired')
  const missingOp = await skillAction({ action: 'retire', name: 'alpha-skill', version: 3, reason: '缺 opId' }, ctx)
  assert.equal(missingOp.ok, false)
  const missingReason = await skillAction({ action: 'retire', name: 'alpha-skill', version: 3, opId: 'retire-bad' }, ctx)
  assert.equal(missingReason.ok, false)

  const listed = await skillAction({ action: 'list' }, ctx)
  const item = listed.items.find(x => x.name === 'alpha-skill')
  assert.equal(item.versions.find(v => v.version === 1).status, 'retired')
  assert.equal(item.versions.find(v => v.version === 2).status, 'rejected')
  assert.equal(item.versions.find(v => v.version === 3).status, 'pending')
  const used3 = await skillAction({ action: 'open', name: 'alpha-skill', version: 3, purpose: 'use' }, ctx)
  assert.equal(used3.ok, true, 'other versions stay usable; retirement is per version')
  assert.equal(typeof used3.usageId, 'string')
  assert.equal((await readRegistry(dataFile)).skills['alpha-skill'].versions.length, 3, 'retire never deletes')
})

test('retry: same opId and args replays the receipt; different args conflict; missing opId writes nothing', async t => {
  const { ctx, dataFile } = await fixture(t)
  const first = await skillAction(save({ opId: 'op-a' }), ctx)
  assert.equal(first.ok, true)
  assert.equal(first.version, 1)
  const earlyRetry = await skillAction(save({ opId: 'op-a' }), ctx)
  assert.equal(earlyRetry.ok, true)
  assert.equal(earlyRetry.id, first.id)
  assert.equal(earlyRetry.version, 1)
  assert.equal(versionsOf(await readRegistry(dataFile), 'alpha-skill').length, 1)

  assert.ok((await skillAction(save({ body: BODY2, parent: 1, description: '第二版', evidence: 'E2', opId: 'op-b' }), ctx)).ok)
  const lateRetry = await skillAction(save({ opId: 'op-a' }), ctx)
  assert.equal(lateRetry.ok, true)
  assert.equal(lateRetry.id, first.id, 'replay after later operations returns the original receipt')
  assert.equal(lateRetry.version, 1)
  let state = await readRegistry(dataFile)
  assert.equal(versionsOf(state, 'alpha-skill').length, 2)
  assert.equal(versionsOf(state, 'alpha-skill')[0].body, BODY1)

  const conflict = await skillAction(save({ body: 'BODY-CONFLICT', opId: 'op-a' }), ctx)
  assert.equal(conflict.ok, false)
  state = await readRegistry(dataFile)
  assert.equal(versionsOf(state, 'alpha-skill').length, 2)
  assert.equal(versionsOf(state, 'alpha-skill')[0].body, BODY1, 'conflicting retry must not modify v1')

  const noOpId = await skillAction({ action: 'save', name: 'no-op', description: 'd', body: 'b', evidence: 'e' }, ctx)
  assert.equal(noOpId.ok, false)
  assert.equal((await skillAction(save({ name: 'no-evidence', evidence: undefined, opId: 'op-c' }), ctx)).ok, false)
  assert.equal((await skillAction(save({ name: 'no-evidence', evidence: '   ', opId: 'op-d' }), ctx)).ok, false)
  assert.equal((await skillAction(save({ name: 'no-body', body: '', opId: 'op-e' }), ctx)).ok, false)
  state = await readRegistry(dataFile)
  assert.equal(Object.keys(state.skills).length, 1)
})

test('unique attribution: usageId binds feedback to the actually used name/version', async t => {
  const { ctx, dataFile } = await fixture(t)
  assert.ok((await skillAction(save({ name: 'alpha', opId: 'a1' }), ctx)).ok)
  const useA1 = await skillAction({ action: 'open', name: 'alpha', version: 1, purpose: 'use' }, ctx)
  assert.equal(useA1.ok, true)
  assert.equal(typeof useA1.usageId, 'string')
  assert.ok((await skillAction(save({ name: 'alpha', body: BODY2, description: 'alpha v2', evidence: 'E2', parent: 1, opId: 'a2' }), ctx)).ok)
  const useA2 = await skillAction({ action: 'open', name: 'alpha', version: 2, purpose: 'use' }, ctx)
  assert.equal(useA2.ok, true)
  assert.ok((await skillAction(save({ name: 'beta', description: 'beta skill', body: 'BETA-BODY', evidence: 'E', opId: 'b1' }), ctx)).ok)
  const useB1 = await skillAction({ action: 'open', id: 'skill:beta@1', purpose: 'use' }, ctx)
  assert.equal(useB1.ok, true)
  const usageIds = [useA1.usageId, useA2.usageId, useB1.usageId]
  assert.equal(new Set(usageIds).size, 3, 'each usage gets a distinct id')

  await openSkillRef('skill:alpha@1', ctx)
  const beforeFeedback = await readRegistry(dataFile)
  assert.equal(Object.keys(beforeFeedback.uses).length, 3, 'viewing after use creates no usage')

  const fbA1 = await skillAction({ action: 'feedback', usageId: useA1.usageId, text: '第1版评价：需要补充前置条件', opId: 'fb-a1' }, ctx)
  assert.equal(fbA1.ok, true)
  const fbA2 = await skillAction({ action: 'feedback', usageId: useA2.usageId, text: '第2版评价', opId: 'fb-a2' }, ctx)
  assert.equal(fbA2.ok, true)
  const fbB1 = await skillAction({ action: 'feedback', usageId: useB1.usageId, text: 'beta 评价', opId: 'fb-b1' }, ctx)
  assert.equal(fbB1.ok, true)

  let state = await readRegistry(dataFile)
  const check = (usageId, name, version, text) => {
    const rows = feedbackOf(state, usageId)
    assert.equal(rows.length, 1, `one feedback for ${usageId}`)
    assert.equal(rows[0].name, name)
    assert.equal(rows[0].version, version)
    assert.equal(rows[0].text, text)
    assert.equal(rows[0].status, 'pending')
    assert.ok(rows[0].id)
    assert.ok(rows[0].createdAt)
  }
  check(useA1.usageId, 'alpha', 1, '第1版评价：需要补充前置条件')
  check(useA2.usageId, 'alpha', 2, '第2版评价')
  check(useB1.usageId, 'beta', 1, 'beta 评价')
  assert.equal(Object.values(state.feedback).length, 3)
  assert.equal(versionsOf(state, 'alpha').length, 2, 'feedback alone never edits or adds a version')
  assert.equal(versionsOf(state, 'alpha')[0].body, BODY1)
  assert.equal(versionsOf(state, 'alpha')[1].body, BODY2)

  const fbRetry = await skillAction({ action: 'feedback', usageId: useA1.usageId, text: '第1版评价：需要补充前置条件', opId: 'fb-a1' }, ctx)
  assert.equal(fbRetry.ok, true)
  assert.equal(fbRetry.feedbackId, fbA1.feedbackId)
  state = await readRegistry(dataFile)
  assert.equal(Object.values(state.feedback).length, 3, 'feedback retry does not duplicate')
  const fbConflict = await skillAction({ action: 'feedback', usageId: useA1.usageId, text: '不同评价', opId: 'fb-a1' }, ctx)
  assert.equal(fbConflict.ok, false)
  state = await readRegistry(dataFile)
  assert.equal(feedbackOf(state, useA1.usageId)[0].text, '第1版评价：需要补充前置条件')

  const countBefore = Object.values(state.feedback).length
  for (const badArgs of [
    { action: 'feedback', usageId: 'no-such-usage', text: 'x', opId: 'fb-bad1' },
    { action: 'feedback', usageId: useA1.usageId, text: 'x' },
    { action: 'feedback', usageId: useA1.usageId, text: '   ', opId: 'fb-bad3' },
  ]) {
    const result = await skillAction(badArgs, ctx)
    assert.equal(result.ok, false, JSON.stringify(badArgs))
  }
  state = await readRegistry(dataFile)
  assert.equal(Object.values(state.feedback).length, countBefore)
})

test('guards: secrets, external rewrite, inherited names and missing session are refused', async t => {
  const { ctx, dataFile } = await fixture(t)
  const fakeKey = 'sk-' + 'A'.repeat(24)
  assert.equal((await skillAction(save({ name: 'secret-body', body: '使用密钥 ' + fakeKey, opId: 'secret-1' }), ctx)).ok, false)
  assert.equal((await skillAction(save({ name: 'secret-evidence', evidence: '证据 ' + fakeKey, opId: 'secret-2' }), ctx)).ok, false)
  assert.equal((await skillAction(save({ name: 'external-skill', origin: 'external-rewrite', opId: 'ext-1' }), ctx)).ok, false)
  assert.equal((await skillAction(save({ name: '__proto__', opId: 'proto-1' }), ctx)).ok, false)
  assert.equal((await skillAction(save({ name: 'constructor', opId: 'proto-2' }), ctx)).ok, false)
  let state = await readRegistry(dataFile)
  assert.equal(Object.keys(state.skills).length, 0)
  assert.equal(({}).polluted, undefined)

  const clean = await skillAction(save({ name: 'clean-skill', origin: 'single-event', opId: 'clean-1' }), ctx)
  assert.equal(clean.ok, true)
  const noSession = await skillAction({ action: 'open', name: 'clean-skill', version: 1, purpose: 'use' }, { dataFile })
  assert.equal(noSession.ok, false, 'use requires the caller session')
  assert.equal(noSession.usageId, undefined)
  state = await readRegistry(dataFile)
  assert.equal(Object.keys(state.uses).length, 0)
  assert.equal(Object.keys(state.skills).length, 1)

  for (const field of ['name', 'description', 'body']) {
    const args = save({ name: 'missing-field-' + field, opId: 'mf-' + field })
    args[field] = undefined
    assert.equal((await skillAction(args, ctx)).ok, false, field)
  }
  state = await readRegistry(dataFile)
  assert.equal(Object.keys(state.skills).length, 1)
})
