import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runAutoCurationChannel, runManualCuration, resolveCurationRoute, resolveManualCurationRoute,
  claimCurationAttempt, finishCurationAttempt, readCurationChannelState, inspectCurationCooldown,
  curationChannelFile, CURATION_RUNNING_STALE_MS,
} from '../src/curation-channel.js'

const tempDataFile = async (prefix = 'curation-channel-') => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  return join(dir, 'memory.json')
}
const experienceStore = (extra = {}) => ({
  memories: new Map([['allowed', { id: 'allowed', source: 'autobiography', category: 'experience', summary: 'sample' }]]),
  ensureLoaded: async () => {},
  refreshFromDisk: async () => {},
  remember: async () => ({ id: 'p' }),
  applyCurationProposal: async () => ({ ok: true, revisionId: 'rev' }),
  ...extra,
})
const keepingModel = (calls, route = null) => ({
  async *stream(request) {
    calls?.push(request)
    const [row] = JSON.parse(request.messages[0].content[0].text.split('\n').at(-1))
    yield { type: 'text-delta', text: JSON.stringify({ action: 'experience', keep: [row.id] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
})

test('dedicated routine requires both provider and model and never borrows other route settings', () => {
  for (const config of [{}, { curationProvider: 'p' }, { curationModel: 'm' }, { curationProvider: '  ', curationModel: '\t' },
    { auxProvider: 'aux', auxModel: 'aux', reviewProvider: 'review', reviewModel: 'review', validateProvider: 'v', validateModel: 'v' }]) {
    const route = resolveCurationRoute(config)
    assert.equal(route.ok, false)
    assert.ok(['CURATION_ROUTE_UNCONFIGURED', 'CURATION_ROUTE_INCOMPLETE'].includes(route.code))
  }
  assert.deepEqual(resolveCurationRoute({ curationProvider: ' p ', curationModel: ' m ' }),
    { ok: true, provider: 'p', model: 'm', source: 'dedicated' })
  const agent = { options: { provider: 'session-p', model: 'session-m' } }
  assert.equal(resolveManualCurationRoute({}, agent).source, 'session')
  assert.equal(resolveManualCurationRoute({ curationProvider: 'p' }, agent).code, 'CURATION_ROUTE_INCOMPLETE')
  assert.equal(resolveManualCurationRoute({}, {}).code, 'CURATION_ROUTE_UNAVAILABLE')
  assert.equal(resolveManualCurationRoute({ curationProvider: 'p', curationModel: 'm' }, agent).provider, 'p')
})

test('attempt ledger records saved application separately and survives reload', async () => {
  const dataFile = await tempDataFile()
  const t0 = 1_800_000_000_000
  const first = await claimCurationAttempt(dataFile, 'experience', { now: t0, failureCooldownMinutes: 60 })
  assert.ok(first.token)
  const concurrent = await claimCurationAttempt(dataFile, 'experience', { now: t0, failureCooldownMinutes: 60 })
  assert.equal(concurrent.code, 'CURATION_IN_PROGRESS')
  assert.ok((await claimCurationAttempt(dataFile, 'identity', { now: t0 })).token)
  const saved = await finishCurationAttempt(dataFile, 'experience', {
    token: first.token, saved: true, applied: false, code: 'APPLY_REJECTED', proposalId: 'p1', now: t0 + 1000,
  })
  assert.equal(saved.ok, true)
  const state = await readCurationChannelState(dataFile)
  assert.equal(state.actions.experience.attempt.outcome, 'saved')
  assert.equal(state.actions.experience.application.ok, false)
  assert.equal(state.actions.experience.application.code, 'APPLY_REJECTED')
  assert.equal(state.actions.experience.lastFailure.code, 'APPLY_REJECTED')
  assert.equal(state.actions.experience.consecutiveFailures, 1)
  assert.equal((await claimCurationAttempt(dataFile, 'experience', { now: t0 + 1000 + 59 * 60000, failureCooldownMinutes: 60 })).code, 'CURATION_FAILURE_COOLDOWN')
  const retry = await claimCurationAttempt(dataFile, 'experience', { now: t0 + 1000 + 60 * 60000, failureCooldownMinutes: 60 })
  assert.ok(retry.token)
  const mismatch = await finishCurationAttempt(dataFile, 'experience', { token: 'stale-token', saved: true, applied: true, now: t0 + 70000000 })
  assert.equal(mismatch.ok, false); assert.equal(mismatch.code, 'CURATION_ATTEMPT_MISMATCH')
  const applied = await finishCurationAttempt(dataFile, 'experience', {
    token: retry.token, saved: true, applied: true, proposalId: 'p2', revisionId: 'r2', now: t0 + 70000000,
  })
  assert.equal(applied.ok, true)
  const after = await readCurationChannelState(dataFile)
  assert.equal(after.actions.experience.application.ok, true)
  assert.equal(after.actions.experience.application.revisionId, 'r2')
  assert.equal(after.actions.experience.lastApplied.revisionId, 'r2')
  assert.equal(after.actions.experience.consecutiveFailures, 0)
  const fresh = await import('../src/curation-channel.js?reload')
  const reloaded = await fresh.readCurationChannelState(dataFile)
  assert.equal(reloaded.actions.experience.lastApplied.revisionId, 'r2')
  assert.ok((await claimCurationAttempt(dataFile, 'experience', { now: t0 + 70000000 + 1000 })).token)
})

test('concurrent claims share the attempt lock; abandoned running attempts cool down as failures', async () => {
  const dataFile = await tempDataFile()
  const t0 = 1_800_000_000_000
  const claims = await Promise.all([
    claimCurationAttempt(dataFile, 'identity', { now: t0 }),
    claimCurationAttempt(dataFile, 'identity', { now: t0 }),
  ])
  assert.equal(claims.filter((x) => x.token).length, 1)
  assert.ok(claims.every((x) => x.token || ['CURATION_IN_PROGRESS', 'CURATION_STATE_LOCKED'].includes(x.code)))
  const live = await claimCurationAttempt(dataFile, 'identity', { now: t0 + CURATION_RUNNING_STALE_MS - 1 })
  assert.equal(live.code, 'CURATION_IN_PROGRESS')
  const abandoned = await claimCurationAttempt(dataFile, 'identity', { now: t0 + CURATION_RUNNING_STALE_MS + 1, failureCooldownMinutes: 60 })
  assert.equal(abandoned.code, 'CURATION_FAILURE_COOLDOWN')
  assert.ok((await claimCurationAttempt(dataFile, 'identity', { now: t0 + 60 * 60000 })).token)
  const state = { actions: { experience: { attempt: { at: t0, finishedAt: t0 + 1, outcome: 'failed' } } } }
  assert.equal(inspectCurationCooldown(state, 'experience', { now: t0 + 59999, failureCooldownMinutes: 1 }).blocked, true)
  assert.equal(inspectCurationCooldown(state, 'experience', { now: t0 + 60001, failureCooldownMinutes: 1 }).blocked, false)
})

test('automatic curation refuses unconfigured or partial routes without calling any model or session', async () => {
  const dataFile = await tempDataFile()
  const lookups = []
  const ctx = { get(name) { lookups.push(name); throw new Error('must not look up ' + name) } }
  const store = experienceStore({ dataFile })
  for (const [config, code] of [[{}, 'CURATION_ROUTE_UNCONFIGURED'], [{ curationProvider: 'p' }, 'CURATION_ROUTE_INCOMPLETE'],
    [{ curationModel: 'm' }, 'CURATION_ROUTE_INCOMPLETE'], [{ auxProvider: 'a', auxModel: 'b' }, 'CURATION_ROUTE_UNCONFIGURED']]) {
    const result = await runAutoCurationChannel({ ctx, store, action: 'experience', config })
    assert.equal(result.ok, false); assert.equal(result.skipped, true); assert.equal(result.code, code)
  }
  assert.deepEqual(lookups, [])
  await assert.rejects(readFile(curationChannelFile(dataFile), 'utf8'), { code: 'ENOENT' })
  const unavailable = await runAutoCurationChannel({
    ctx: { get: () => null }, store, action: 'experience',
    config: { curationProvider: 'p', curationModel: 'm' },
  })
  assert.equal(unavailable.ok, false); assert.equal(unavailable.code, 'CURATION_MODEL_TRANSPORT')
  await assert.rejects(readFile(curationChannelFile(dataFile), 'utf8'), { code: 'ENOENT' })
})

test('automatic curation calls the configured provider/model without tools and saves a session-less proposal', async () => {
  const dataFile = await tempDataFile()
  const requests = [], saved = []
  let appliedArgs = null
  const ctx = { get(name) { assert.equal(name, 'llm'); return keepingModel(requests) } }
  const store = experienceStore({
    dataFile,
    async remember(item) { saved.push(item); return { id: 'p' } },
    async applyCurationProposal(id, args) { appliedArgs = { id, args }; return { ok: true, revisionId: 'rev' } },
    findOpenTaskBySession() { throw new Error('automatic curation must not use a session task') },
  })
  const t0 = 1_800_000_000_000
  const result = await runAutoCurationChannel({
    ctx, store, action: 'experience', config: { curationProvider: 'dedicated-p', curationModel: 'dedicated-m' }, now: () => t0,
  })
  assert.equal(result.ok, true); assert.equal(result.saved, true); assert.equal(result.applied, true)
  assert.equal(result.mode, 'direct'); assert.equal(result.revisionId, 'rev')
  assert.deepEqual(result.route, { provider: 'dedicated-p', model: 'dedicated-m' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].tools, undefined)
  assert.equal(requests[0].provider, 'dedicated-p'); assert.equal(requests[0].model, 'dedicated-m')
  assert.equal(saved.length, 1); assert.equal(saved[0].sessionId, null)
  assert.equal(saved[0].source, 'internal')
  assert.deepEqual(saved[0].tags, ['curation-proposal', 'curation:experience'])
  assert.equal(appliedArgs.id, 'p'); assert.equal(appliedArgs.args.expectedAction, 'experience'); assert.equal(appliedArgs.args.taskId, null)
  const state = await readCurationChannelState(dataFile)
  assert.equal(state.actions.experience.attempt.outcome, 'saved')
  assert.equal(state.actions.experience.application.ok, true)
  assert.equal(state.actions.experience.lastApplied.revisionId, 'rev')
})

test('failed automatic attempt exposes a stable code, cools down, and retries after the failure window', async () => {
  const dataFile = await tempDataFile()
  let clock = 1_800_000_000_000, calls = 0, fail = true
  const llm = { async *stream(request) {
    calls++
    if (fail) throw Object.assign(new Error('private endpoint detail'), { code: 'ECONNRESET' })
    const [row] = JSON.parse(request.messages[0].content[0].text.split('\n').at(-1))
    yield { type: 'text-delta', text: JSON.stringify({ action: 'identity', keep: [row.id] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const ctx = { get: () => llm }
  const store = {
    dataFile, memories: new Map([['a', { id: 'a', source: 'autobiography', category: 'identity', summary: 'sample' }]]),
    ensureLoaded: async () => {}, refreshFromDisk: async () => {},
    remember: async () => ({ id: 'p' }), applyCurationProposal: async () => ({ ok: true, revisionId: 'r' }),
  }
  const config = { curationProvider: 'p', curationModel: 'm', curationFailureCooldownMinutes: 60 }
  const first = await runAutoCurationChannel({ ctx, store, action: 'identity', config, now: () => clock })
  assert.equal(first.ok, false); assert.equal(first.saved, false); assert.equal(first.applied, false)
  assert.equal(first.code, 'CURATION_MODEL_TRANSPORT')
  assert.doesNotMatch(JSON.stringify(first), /private|endpoint/)
  assert.equal(calls, 1)
  const second = await runAutoCurationChannel({ ctx, store, action: 'identity', config, now: () => clock })
  assert.equal(second.ok, false); assert.equal(second.skipped, true); assert.equal(second.code, 'CURATION_FAILURE_COOLDOWN')
  assert.equal(calls, 1)
  const failedState = await readCurationChannelState(dataFile)
  assert.equal(failedState.actions.identity.attempt.outcome, 'failed')
  assert.equal(failedState.actions.identity.lastFailure.code, 'CURATION_MODEL_TRANSPORT')
  assert.equal(failedState.actions.identity.consecutiveFailures, 1)
  clock += 60 * 60000; fail = false
  const recovered = await runAutoCurationChannel({ ctx, store, action: 'identity', config, now: () => clock })
  assert.equal(recovered.ok, true); assert.equal(recovered.applied, true); assert.equal(calls, 2)
  const recoveredState = await readCurationChannelState(dataFile)
  assert.equal(recoveredState.actions.identity.consecutiveFailures, 0)
  assert.equal(recoveredState.actions.identity.lastApplied.revisionId, 'r')
})

test('a saved proposal whose application is rejected is not reported as applied and enters cooldown', async () => {
  const dataFile = await tempDataFile()
  const calls = []
  const ctx = { get: () => keepingModel(calls) }
  const store = experienceStore({
    dataFile,
    applyCurationProposal: async () => ({ ok: false, reason: '层预算不足，未应用' }),
  })
  const result = await runAutoCurationChannel({
    ctx, store, action: 'experience', config: { curationProvider: 'p', curationModel: 'm' }, now: () => 1_800_000_000_000,
  })
  assert.equal(result.ok, false); assert.equal(result.saved, true); assert.equal(result.applied, false)
  assert.equal(result.code, 'APPLY_REJECTED'); assert.match(result.reason, /层预算不足/)
  assert.equal(result.proposalId, 'p')
  const state = await readCurationChannelState(dataFile)
  assert.equal(state.actions.experience.attempt.outcome, 'saved')
  assert.equal(state.actions.experience.application.ok, false)
  assert.equal(state.actions.experience.application.proposalId, 'p')
  const blocked = await runAutoCurationChannel({
    ctx, store, action: 'experience', config: { curationProvider: 'p', curationModel: 'm' }, now: () => 1_800_000_000_000 + 59999,
  })
  assert.equal(blocked.skipped, true); assert.equal(blocked.code, 'CURATION_FAILURE_COOLDOWN'); assert.equal(calls.length, 1)
})

test('manual curation prefers a complete dedicated route, rejects partial config, and works without it', async () => {
  const calls = []
  const ctx = { get(name) { assert.equal(name, 'llm'); return keepingModel(calls) } }
  const store = experienceStore({ findOpenTaskBySession: () => null })
  const agent = { options: { provider: 'session-p', model: 'session-m' } }
  const dedicated = await runManualCuration({ ctx, store, config: { curationProvider: 'ded-p', curationModel: 'ded-m' }, args: { action: 'experience' }, exec: { agent } })
  assert.equal(dedicated.ok, true); assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'ded-p'); assert.equal(calls[0].model, 'ded-m')
  const partial = await runManualCuration({ ctx, store, config: { curationProvider: 'ded-p' }, args: { action: 'experience' }, exec: { agent } })
  assert.equal(partial.ok, false); assert.equal(partial.code, 'CURATION_ROUTE_INCOMPLETE'); assert.equal(calls.length, 1)
  const session = await runManualCuration({ ctx, store, config: {}, args: { action: 'experience' }, exec: { agent } })
  assert.equal(session.ok, true); assert.equal(calls.length, 2); assert.equal(calls[1].provider, 'session-p')
  const none = await runManualCuration({ ctx, store, config: {}, args: { action: 'experience' }, exec: { agent: { options: {} } } })
  assert.equal(none.ok, false); assert.equal(none.code, 'CURATION_ROUTE_UNAVAILABLE'); assert.equal(calls.length, 2)
  const invalid = await runManualCuration({ ctx, store, config: {}, args: { action: 'other' }, exec: { agent } })
  assert.equal(invalid.ok, false); assert.equal(invalid.code, 'INVALID_CURATION_ACTION')
})

test('real store round-trip: automatic experience curation applies and the due check goes quiet', async () => {
  const { MemoryStore } = await import('../src/store.js')
  const { evaluateCurationDue } = await import('../src/curation-trigger.js')
  const dataFile = await tempDataFile('curation-channel-e2e-')
  const store = new MemoryStore(dataFile)
  await store.ensureLoaded()
  const now = Date.now(), day = 86400000
  const a = await store.remember({ source: 'autobiography', category: 'experience', summary: 'one', content: 'body' })
  const b = await store.remember({ source: 'autobiography', category: 'experience', summary: 'two', content: 'body' })
  for (const row of [a, b]) { const rec = store.memories.get(row.id); rec.createdAt = now - 8 * day; rec.recency = now - 8 * day }
  assert.equal(evaluateCurationDue(store, { now, experienceIntervalDays: 7 }).action, 'experience')
  const llm = { async *stream(request) {
    const rows = JSON.parse(request.messages[0].content[0].text.split('\n').at(-1))
    const ids = rows.map((row) => row.id)
    yield { type: 'text-delta', text: JSON.stringify({ action: 'experience', merge: [{ from: ids, summary: 'merged', why: 'overlap', evidenceIds: ids }] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const ctx = { get: () => llm }
  const result = await runAutoCurationChannel({
    ctx, store, action: 'experience', config: { curationProvider: 'fake-p', curationModel: 'fake-m' }, now: () => now, deadlineMs: 60000,
  })
  assert.equal(result.ok, true); assert.equal(result.applied, true)
  assert.ok(result.proposalId); assert.ok(result.revisionId)
  assert.equal(evaluateCurationDue(store, { now: now + 1000, experienceIntervalDays: 7 }).due, false)
  const reloaded = new MemoryStore(dataFile); await reloaded.ensureLoaded()
  const proposal = reloaded.memories.get(result.proposalId)
  assert.ok((proposal.tags || []).includes('curation-applied')); assert.equal(proposal.sessionId, null)
  assert.ok(reloaded.memories.get(result.revisionId))
  assert.equal(reloaded.memories.get(a.id).source, 'internal')
  assert.equal(reloaded.memories.get(a.id).supersededBy, reloaded.memories.get(b.id).supersededBy)
  const state = await readCurationChannelState(dataFile)
  assert.equal(state.actions.experience.application.ok, true)
  assert.equal(state.actions.experience.application.revisionId, result.revisionId)
})

test('heartbeat reports automatic curation failures and only declares recovery after an applied attempt', async () => {
  const { createHeartbeat, makeHeartbeatReporter } = await import('../src/heartbeat.js')
  const events = []
  const report = makeHeartbeatReporter((event) => events.push(event.code))
  const heartbeat = createHeartbeat()
  let run = { ok: false, code: 'CURATION_MODEL_TRANSPORT', reason: '模型通道不可用' }
  heartbeat.register('curation_due', 'test', () => ({ due: true, action: 'experience', run }))
  const advance = async () => { const result = await heartbeat.run({}); report(result); return result.results[0] }
  assert.equal((await advance()).ok, false)
  run = { ok: false, skipped: true, code: 'CURATION_FAILURE_COOLDOWN', reason: '失败冷却中' }
  assert.equal((await advance()).ok, true)
  run = { ok: false, skipped: true, code: 'CURATION_ROUTE_UNCONFIGURED', reason: '未配置' }
  await advance()
  assert.deepEqual(events, ['MAINTENANCE_FAILED'])
  run = { ok: true, saved: true, applied: true }
  await advance()
  assert.deepEqual(events, ['MAINTENANCE_FAILED', 'MAINTENANCE_RECOVERED'])
  run = { ok: false, skipped: true, code: 'CURATION_FAILURE_COOLDOWN' }
  await advance()
  assert.deepEqual(events, ['MAINTENANCE_FAILED', 'MAINTENANCE_RECOVERED'])
})

test('index.js wires the dedicated config, delegates automatic/manual logic and keeps the manual renderer', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.match(source, /curationProvider: Schema\.string\(\)\.default\(''\)\.volatile\(\)/)
  assert.match(source, /curationModel: Schema\.string\(\)\.default\(''\)\.volatile\(\)/)
  assert.match(source, /curationFailureCooldownMinutes: Schema\.number\(\)\.default\(60\)\.step\(1\)\.min\(1\)\.volatile\(\)/)
  const runBody = source.slice(source.indexOf('async function runAutoCuration('), source.indexOf('function makeCurateTool('))
  assert.match(runBody, /runAutoCurationChannel\(\{ ctx, store, action, config: cfg \}\)/)
  assert.doesNotMatch(runBody, /agents|followup|pickIdleCurationAgent|buildCurationDispatchMessage/)
  assert.match(source, /makeCurateTool\(ctx, store, resolved\)/)
  assert.match(source, /runAutoCuration\(ctx, s, due\.action, resolved\)/)
  const manualBody = source.slice(source.indexOf('function makeCurateTool('), source.indexOf('function makeConstitutionTool('))
  assert.match(manualBody, /runManualCuration\(\{ ctx, store, config: cfg, args, exec \}\)/)
  assert.match(manualBody, /schema: buildOutputSchema\('mnemos_curate'\)/)
  assert.doesNotMatch(source, /pickIdleCurationAgent|buildCurationDispatchMessage|buildInjectedUserMessage/)
})
