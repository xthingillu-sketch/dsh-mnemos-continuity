import { scopedPolicy } from './policy-fixture.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryStore } from '../src/store.js'
import { createWorkspaces } from '../src/workspaces.js'
import { createWorkAgent } from '../src/work-agent.js'
import { checkDeclaredOutput } from '../src/tool-output.js'

const PROVIDER_INFO = {
  name: 'spawn', continuable: true, inheritsParentContext: false,
  capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
}

function createHost({
  parentId, route = { provider: 'p1', model: 'm1' }, selectionService,
  missingTools = [], guardedTools = [], listedModels, modelInfos, invalidEffort,
} = {}) {
  let time = 1_000_000
  const clock = () => time
  const advance = (ms) => { time += ms }
  const liveAgents = new Map()
  const entries = []
  const calls = { start: [], send: [], list: [], resolveConfig: [], registration: [], guards: [] }
  const parentAgent = {
    id: parentId, session: { id: parentId, seq: 4 }, status: 'running',
    model: { current: () => route }, options: {},
  }
  liveAgents.set(parentId, parentAgent)
  const missing = new Set(missingTools)
  const guarded = new Map(guardedTools)
  const impl = {
    async start(spec) {
      entries.push({
        id: spec.childId, kind: 'child', mode: 'continuable', label: spec.label,
        ...(spec.name ? { name: spec.name, path: spec.name } : {}), parentId, depth: 1,
      })
      liveAgents.set(spec.childId, { id: spec.childId, status: 'running', session: { id: spec.childId } })
      return { childId: spec.childId, name: spec.name ?? 'agent-1', messageId: `msg-${calls.start.length}` }
    },
    async send() { return `reuse-msg-${calls.send.length}` },
  }
  const subagents = {
    getProvider: (name) => name === 'spawn' ? PROVIDER_INFO : undefined,
    resolveMaxDepth: () => 1,
    startActivation: async (spec) => { calls.start.push(spec); return await impl.start(spec) },
    sendMessage: async (sender, target, content, options) => {
      calls.send.push({ sender, target, content, options })
      return await impl.send(sender, target, content, options)
    },
    rootOf: (agent) => {
      if (agent?.id !== parentId) throw new Error('unexpected root probe')
      return parentAgent
    },
    resolveName: async (_agent, name) => {
      if (name === 'lead') return parentId
      const hit = entries.find(entry => entry.id === name || entry.path === name || entry.name === name)
      return hit ? hit.id : name
    },
    listDescendants: async (rootId) => { calls.list.push(rootId); return entries.map(entry => ({ ...entry })) },
    capacityOf: () => ({ running: entries.filter(entry => entry.mode === 'continuable').length, limit: 8 }),
    namesOf: () => ({ self: 'lead' }),
    selectModel: async () => ({}),
  }
  const registry = new Map()
  const tools = {
    getRegistration: (name, scope) => {
      calls.registration.push([name, scope])
      if (scope !== parentAgent) throw new Error('getRegistration must be scoped to exec.agent')
      if (!registry.has(name)) registry.set(name, {name})
      return missing.has(name) ? undefined : registry.get(name)
    },
    checkGuards: (execution) => {
      calls.guards.push(execution)
      return guarded.has(execution.name) ? guarded.get(execution.name) : undefined
    },
  }
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'Prov 1' }, { id: 'p2', name: 'Prov 2' }],
    listModels: async (provider) => listedModels?.[provider] ?? [{ id: 'm1', name: 'Model 1' }, { id: 'm2', name: 'Model 2' }, { id: 'm3', name: 'Model 3' }],
    resolveModelInfo: async (provider, model) => modelInfos?.[`${provider}/${model}`] ?? { provider, id: model, name: model },
    resolveCallConfig: async (config) => {
      calls.resolveConfig.push(config)
      if (invalidEffort && config.reasoningEffort === invalidEffort) {
        throw Object.assign(new Error('unsupported reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
      }
      return config
    },
  }
  const ctx = {
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agents') return { get: (id) => liveAgents.get(id) }
      if (name === 'tools') return tools
      if (name === 'llm') return llm
      if (name === 'subagentModelSelection') return selectionService
      return undefined
    },
    logger: { warn() {} },
    subagents,
  }
  return {
    ctx, subagents, tools, llm, parentAgent, entries, liveAgents, calls, impl, clock, advance,
    missing, guarded, exec: { agent: parentAgent, signal: new AbortController().signal, callId: 'call-1', name: 'mnemos_agent', arguments: {} },
  }
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-agent-tool-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  const store = new MemoryStore(join(dir, 'memory.json'))
  await store.load()
  const work = createWorkspaces({ store })
  const parentId = randomUUID()
  const current = options.cold ? {} : await work.current(parentId)
  const workId = current.workId
  const host = createHost({ parentId, ...options })
  const dispatch = scopedPolicy(host.ctx)
  const tool = createWorkAgent({ ctx: host.ctx, store, work, now: host.clock, staleMs: options.staleMs ?? 30000 })
  // Every returned value must satisfy the tool's declared output schema (same check the host gate uses).
  const rawExecute = tool.execute
  tool.execute = async (args, exec) => {
    const value = await dispatch({ ...exec, arguments: args }, call => rawExecute(args, call))
    const checked = checkDeclaredOutput(tool.name, tool.output.schema, value)
    assert.deepEqual(checked.errors, [], `mnemos_agent output shape: ${checked.errors.join('; ')}`)
    return value
  }
  return { dir, store, work, parentId, workId, host, tool, exec: host.exec }
}

async function ledgerOf(store) {
  const raw = await readFile(store.dataFile + '.agents.json', 'utf8')
  return { raw, data: JSON.parse(raw) }
}

test('create grants workspace write, binds the formal assignment, then releases the reserved child with route and effort preflighted', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t, { route: { provider: 'p1', model: 'm2' } })
  const { taskId, graphId } = await store.openTask({
    goal: 'ship a slice', sessionId: parentId, assignments: [{ id: 'slice', task: 'implement and test' }],
  })
  const order = []
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { order.push('grant'); return originalGrant(...args) }
  const originalUpdate = store.updateTask.bind(store)
  store.updateTask = async (...args) => { order.push('taskBind'); return await originalUpdate(...args) }
  const originalStart = host.impl.start
  host.impl.start = async (spec) => {
    order.push('start')
    assert.equal((await work.access(spec.childId, workId)).canWrite, true, 'workspace write must exist before release')
    const graph = store.findOpenTask(taskId)
    assert.equal(graph.task.assignments[0].workerSessionId, spec.childId, 'formal worker binding must exist before release')
    return await originalStart(spec)
  }
  const result = await tool.execute({
    action: 'create', description: '实现切片', prompt: 'UNIQUE-TASK-BODY 实现切片并测试', name: 'worker',
    workId, write: true, taskId, assign: 'slice', provider: 'p1', model: 'm2', reasoning_effort: 'high', orderId: 'ord-happy',
  }, exec)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.action, 'create')
  assert.equal(result.status, 'started')
  assert.equal(result.orderId, 'ord-happy')
  assert.match(result.childId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(result.name, 'worker')
  assert.equal(result.messageId, 'msg-1')
  assert.equal(result.workId, workId)
  assert.equal(result.write, true)
  assert.equal(result.taskId, taskId)
  assert.equal(result.assign, 'slice')
  assert.equal(result.provider, 'p1')
  assert.equal(result.model, 'm2')
  assert.equal(result.reasoningEffort, 'high')
  assert.deepEqual(order, ['grant', 'taskBind', 'start'])
  assert.equal(host.calls.start.length, 1)
  const spec = host.calls.start[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.childId, result.childId)
  assert.equal(spec.parent, host.parentAgent)
  assert.equal(spec.name, 'worker')
  assert.equal(spec.label, '实现切片')
  assert.equal(spec.delivery, 'parent')
  assert.deepEqual(spec.agentOptions, { provider: 'p1', model: 'm2', reasoningEffort: 'high' })
  assert.equal(spec.maxDepth, 1)
  assert.deepEqual(host.calls.resolveConfig, [{ provider: 'p1', model: 'm2', reasoningEffort: 'high' }])
  const text = spec.prompt[0].text
  assert.ok(text.includes('UNIQUE-TASK-BODY 实现切片并测试'))
  assert.ok(text.includes(`"action":"switch","workId":"${workId}"`))
  assert.ok(text.includes(`"action":"discuss","workId":"${workId}"`))
  assert.ok(text.includes(`"action":"discussion","workId":"${workId}"`))
  assert.ok(text.includes(`"action":"detail","workId":"${workId}"`))
  assert.ok(text.includes(taskId) && text.includes(graphId) && text.includes('assign=slice'))
  assert.ok(text.includes('mnemos_task_handoff'))
  assert.equal((await work.access(result.childId, workId)).canWrite, true)
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId, result.childId)
  const { raw, data } = await ledgerOf(store)
  const record = data.sessions[parentId]['ord-happy']
  assert.equal(record.status, 'started')
  assert.equal(record.childId, result.childId)
  assert.equal(record.messageId, 'msg-1')
  assert.equal(record.connector, undefined)
  assert.equal(record.workId, workId)
  assert.equal(record.taskId, taskId)
  assert.equal(raw.includes('UNIQUE-TASK-BODY'), false, 'prompt text must not be stored in the ledger')
  const rendered = tool.output.render({ action: 'create' }, result)[0].text
  assert.ok(rendered.includes('已启动子代理') && rendered.includes('worker') && rendered.includes('ord-happy'))
})

test('create defaults to invited read-only: records the invite, can discuss but cannot switch or add refs, implicit current workspace', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t)
  const grants = []
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { grants.push(args); return originalGrant(...args) }
  const result = await tool.execute({ action: 'create', description: '只读研究', prompt: '只查资料不要改', name: 'reader' }, exec)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.orderId, 'name:reader')
  assert.equal(result.workId, workId)
  assert.equal(result.write, false)
  assert.equal(grants.length, 1, 'default creates an invited read-only member')
  assert.equal(grants[0][0], parentId)
  assert.equal(grants[0][1], workId)
  assert.equal(grants[0][2], result.childId)
  assert.equal(grants[0][3], false, 'grant must be called with explicit false')
  const access = await work.access(result.childId, workId)
  assert.equal(access.invited, true)
  assert.equal(access.canDiscuss, true)
  assert.equal(access.canWrite, false)
  const text = host.calls.start[0].prompt[0].text
  assert.ok(text.includes('受邀协作者（只读）'))
  assert.equal(text.includes('"action":"switch"'), false)
  assert.ok(text.includes('"action":"discuss"'), 'invited read-only members may append discussion')
  assert.equal(text.includes('"action":"add_ref"'), false)
  assert.ok(text.includes('"action":"discussion"'))
  const { data } = await ledgerOf(store)
  assert.equal(data.sessions[parentId]['name:reader'].write, false)
  const retry = await tool.execute({ action: 'create', description: '只读研究', prompt: '只查资料不要改', name: 'reader' }, exec)
  assert.equal(retry.ok, true)
  assert.equal(retry.reused, true)
  assert.equal(retry.childId, result.childId)
  assert.equal(host.calls.start.length, 1, 'same order must not start a second child')
  assert.equal(grants.length, 1, 'retry must not grant again')
})

test('task bind failure revokes the workspace grant and a same-order retry completes with the same reserved child id', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t)
  const { taskId } = await store.openTask({ goal: 'bind retry', sessionId: parentId, assignments: [{ id: 'a', task: 'work' }] })
  const events = []
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { events.push('grant'); return originalGrant(...args) }
  const originalRevoke = work.revoke.bind(work)
  work.revoke = (...args) => { events.push('revoke'); return originalRevoke(...args) }
  const originalUpdate = store.updateTask.bind(store)
  let failOnce = true
  store.updateTask = async (...args) => {
    events.push('taskBind')
    if (failOnce) { failOnce = false; return { ok: false, reason: 'busy' } }
    return await originalUpdate(...args)
  }
  const args = {
    action: 'create', description: '重试绑定', prompt: 'do it', name: 'retry',
    workId, write: true, taskId, assign: 'a', orderId: 'ord-retry',
  }
  const first = await tool.execute(args, exec)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'ASSIGNMENT_BIND_FAILED')
  assert.deepEqual(events, ['grant', 'taskBind', 'revoke'])
  assert.equal(host.calls.start.length, 0, 'must not release a child before every binding succeeds')
  const { data } = await ledgerOf(store)
  const failed = data.sessions[parentId]['ord-retry']
  assert.equal(failed.status, 'bind_failed')
  assert.equal(failed.rollbackFailed, false)
  assert.equal((await work.access(failed.childId, workId)).canWrite, false)
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId, undefined)
  const second = await tool.execute(args, exec)
  assert.equal(second.ok, true, second.reason)
  assert.equal(second.childId, failed.childId, 'retry reuses the reserved childId')
  assert.equal(second.status, 'started')
  assert.equal(host.calls.start.length, 1)
  assert.deepEqual(events, ['grant', 'taskBind', 'revoke', 'grant', 'taskBind'])
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId, failed.childId)
  assert.equal((await work.access(failed.childId, workId)).canWrite, true)
})

test('route denial and invalid effort reject before any binding or release and leave the order failed', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t, { invalidEffort: 'ultra' })
  const { taskId } = await store.openTask({ goal: 'preflight', sessionId: parentId, assignments: [{ id: 'a', task: 'work' }] })
  const events = []
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { events.push('grant'); return originalGrant(...args) }
  const originalUpdate = store.updateTask.bind(store)
  store.updateTask = async (...args) => { events.push('taskBind'); return await originalUpdate(...args) }
  const deniedRoute = await tool.execute({
    action: 'create', description: '路由被拒', prompt: 'x', workId, write: true, taskId, assign: 'a',
    provider: 'p2', model: 'm2', orderId: 'ord-denied-route',
  }, exec)
  assert.equal(deniedRoute.ok, false)
  assert.equal(deniedRoute.code, 'MODEL_ROUTE_NOT_ALLOWED')
  const badEffort = await tool.execute({
    action: 'create', description: '强度被拒', prompt: 'x', workId, write: true, taskId, assign: 'a',
    provider: 'p1', model: 'm1', reasoning_effort: 'ultra', orderId: 'ord-bad-effort',
  }, exec)
  assert.equal(badEffort.ok, false)
  assert.equal(badEffort.code, 'UNSUPPORTED_REASONING_EFFORT')
  assert.deepEqual(events, [], 'no workspace write or task binding happens before model preflight passes')
  assert.equal(host.calls.start.length, 0)
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId, undefined)
  assert.deepEqual(host.calls.resolveConfig.map(config => config.reasoningEffort ?? null), ['ultra'])
  const { data } = await ledgerOf(store)
  for (const orderId of ['ord-denied-route', 'ord-bad-effort']) {
    const record = data.sessions[parentId][orderId]
    assert.equal(record.status, 'failed')
    assert.equal((await work.access(record.childId, workId)).canWrite, false)
  }
  assert.equal(data.sessions[parentId]['ord-denied-route'].errorCode, 'MODEL_ROUTE_NOT_ALLOWED')
  assert.equal(data.sessions[parentId]['ord-bad-effort'].errorCode, 'UNSUPPORTED_REASONING_EFFORT')
})

test('unconfirmed start never auto-resends; explicit retry after confirmed absence reuses the same child id', async (t) => {
  const { store, parentId, host, tool, exec } = await setup(t)
  const originalStart = host.impl.start
  let attempts = 0
  host.impl.start = async (spec) => {
    attempts += 1
    if (attempts === 1) throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' })
    return await originalStart(spec)
  }
  const args = { action: 'create', description: '超时重试', prompt: 'x', name: 'timeout', orderId: 'ord-timeout' }
  const first = await tool.execute(args, exec)
  assert.equal(first.ok, true)
  assert.equal(first.status, 'starting')
  assert.equal(host.calls.start.length, 1)
  const failedRecord = (await ledgerOf(store)).data.sessions[parentId]['ord-timeout']
  assert.equal(failedRecord.status, 'starting')
  assert.equal(failedRecord.childId, first.childId)
  const immediate = await tool.execute(args, exec)
  assert.equal(immediate.ok, true)
  assert.equal(immediate.status, 'starting')
  assert.equal(immediate.childId, first.childId)
  assert.equal(host.calls.start.length, 1, 'immediate retry must not dispatch again')
  host.advance(1001)
  const second = await tool.execute(args, exec)
  assert.equal(second.ok, true)
  assert.equal(second.status, 'starting')
  assert.equal(second.childId, first.childId)
  assert.equal(host.calls.start.length, 1, 'elapsed time alone never auto-resends a timed-out start')
  const explicit = await tool.execute({ ...args, retry: true }, exec)
  assert.equal(explicit.ok, true, explicit.reason)
  assert.equal(explicit.status, 'started')
  assert.equal(explicit.childId, first.childId)
  assert.equal(host.calls.start.length, 2)
  assert.equal(host.calls.start[0].childId, host.calls.start[1].childId)
  assert.equal(host.entries.length, 1)
  const after = (await ledgerOf(store)).data.sessions[parentId]['ord-timeout']
  assert.equal(after.status, 'started')
})

test('a start rejection after child publication reconciles as started and is never dispatched again', async (t) => {
  const { store, parentId, host, tool, exec } = await setup(t)
  const originalStart = host.impl.start
  host.impl.start = async (spec) => {
    await originalStart(spec)
    throw Object.assign(new Error('receipt lost'), { name: 'AbortError' })
  }
  const args = { action: 'create', description: '回执丢失', prompt: 'x', name: 'lost', orderId: 'ord-lost' }
  const first = await tool.execute(args, exec)
  assert.equal(first.ok, true, first.reason)
  assert.equal(first.status, 'started')
  assert.equal(first.reused, true)
  assert.equal(first.reconciled, true)
  assert.equal(host.calls.start.length, 1)
  assert.equal(host.entries.length, 1)
  const record = (await ledgerOf(store)).data.sessions[parentId]['ord-lost']
  assert.equal(record.status, 'started')
  assert.equal(record.confirmedBy, 'catalog')
  assert.equal(record.childId, first.childId)
  const retry = await tool.execute(args, exec)
  assert.equal(retry.ok, true)
  assert.equal(retry.reused, true)
  assert.equal(retry.childId, first.childId)
  assert.equal(host.calls.start.length, 1)
})

test('a definite start failure is marked failed and a same-order retry reuses the reserved child id', async (t) => {
  const { store, parentId, host, tool, exec } = await setup(t)
  const originalStart = host.impl.start
  let attempts = 0
  host.impl.start = async (spec) => {
    attempts += 1
    if (attempts === 1) throw Object.assign(new Error('capacity full'), { code: 'ACTIVATION_LIMIT_REACHED' })
    return await originalStart(spec)
  }
  const args = { action: 'create', description: '容量重试', prompt: 'x', name: 'capacity', orderId: 'ord-capacity' }
  const first = await tool.execute(args, exec)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'ACTIVATION_LIMIT_REACHED')
  const record = (await ledgerOf(store)).data.sessions[parentId]['ord-capacity']
  assert.equal(record.status, 'failed')
  assert.equal(record.childId, first.childId)
  const second = await tool.execute(args, exec)
  assert.equal(second.ok, true, second.reason)
  assert.equal(second.status, 'started')
  assert.equal(second.childId, first.childId)
  assert.equal(host.calls.start.length, 2)
})

test('concurrent creates on the same order serialize and start exactly one child', async (t) => {
  const { host, tool, exec } = await setup(t)
  const originalStart = host.impl.start
  host.impl.start = async (spec) => {
    await new Promise(resolve => setTimeout(resolve, 40))
    return await originalStart(spec)
  }
  const args = { action: 'create', description: '并发同单', prompt: 'x', name: 'same', orderId: 'ord-concurrent' }
  const [a, b] = await Promise.all([tool.execute(args, exec), tool.execute(args, exec)])
  assert.equal(a.ok, true, a.reason)
  assert.equal(b.ok, true, b.reason)
  assert.equal(a.childId, b.childId)
  assert.equal(host.calls.start.length, 1)
  assert.equal([a.reused, b.reused].filter(Boolean).length, 1)
})

test('same order with different binding or prompt content conflicts without side effects', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t)
  const base = { action: 'create', description: '防串单', prompt: 'first body', name: 'x', workId, write: true, orderId: 'ord-conflict' }
  const first = await tool.execute(base, exec)
  assert.equal(first.ok, true, first.reason)
  const other = await work.create(parentId, { title: 'another work' })
  assert.equal(other.ok, true)
  for (const changed of [
    { ...base, prompt: 'second body' },
    { ...base, workId: other.workId },
    { ...base, write: false },
    { ...base, description: 'changed label' },
  ]) {
    const result = await tool.execute(changed, exec)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'ORDER_CONFLICT')
  }
  assert.equal(host.calls.start.length, 1)
  const record = (await ledgerOf(store)).data.sessions[parentId]['ord-conflict']
  assert.equal(record.status, 'started')
})

test('reuse sends a follow-up to an existing continuable child, carries work/discussion entry, and dedupes by order', async (t) => {
  const { work, workId, host, tool, exec } = await setup(t)
  const created = await tool.execute({
    action: 'create', description: '实现', prompt: 'initial', name: 'worker', workId, write: true, orderId: 'ord-create',
  }, exec)
  assert.equal(created.ok, true, created.reason)
  let grants = 0
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { grants += 1; return originalGrant(...args) }
  const args = { action: 'reuse', target: 'worker', prompt: 'FOLLOW-UP BODY 继续', orderId: 'reuse-1' }
  const result = await tool.execute(args, exec)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.action, 'reuse')
  assert.equal(result.status, 'sent')
  assert.equal(result.orderId, 'reuse-1')
  assert.equal(result.childId, created.childId)
  assert.equal(result.name, 'worker')
  assert.equal(result.messageId, 'reuse-msg-1')
  assert.equal(result.workId, workId)
  assert.equal(host.calls.send.length, 1)
  assert.equal(host.calls.start.length, 1, 'reuse must not create another child')
  assert.equal(grants, 0, 'reuse does not regrant when write is omitted')
  const sent = host.calls.send[0]
  assert.equal(sent.sender, host.parentAgent)
  assert.equal(sent.target, created.childId)
  const text = sent.content[0].text
  assert.ok(text.includes('FOLLOW-UP BODY 继续'))
  assert.ok(text.includes(`"action":"discuss","workId":"${workId}"`), 'a child with existing write keeps write instructions')
  assert.ok(text.includes(`"action":"discussion","workId":"${workId}"`))
  const again = await tool.execute(args, exec)
  assert.equal(again.ok, true)
  assert.equal(again.reused, true)
  assert.equal(again.messageId, 'reuse-msg-1')
  assert.equal(host.calls.send.length, 1, 'same order must not send twice')
  const conflict = await tool.execute({ ...args, prompt: 'DIFFERENT BODY' }, exec)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'ORDER_CONFLICT')
  assert.equal(host.calls.send.length, 1)
})

test('reuse defaults to no grant, and explicit write:true grants before sending to a read-only child', async (t) => {
  const { work, workId, host, tool, exec } = await setup(t)
  const created = await tool.execute({
    action: 'create', description: '只读', prompt: 'initial', name: 'ro', workId, orderId: 'ord-ro',
  }, exec)
  assert.equal(created.ok, true, created.reason)
  assert.equal(created.write, false)
  const createdAccess = await work.access(created.childId, workId)
  assert.equal(createdAccess.invited, true)
  assert.equal(createdAccess.canDiscuss, true)
  assert.equal(createdAccess.canWrite, false)
  let grants = 0
  const events = []
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { grants += 1; events.push('grant'); return originalGrant(...args) }
  const originalSend = host.impl.send
  host.impl.send = async (...args) => { events.push('send'); return await originalSend(...args) }
  const noWrite = await tool.execute({ action: 'reuse', target: 'ro', prompt: 'read only follow-up', orderId: 'reuse-ro-1' }, exec)
  assert.equal(noWrite.ok, true, noWrite.reason)
  assert.equal(grants, 0)
  const stillReadOnly = await work.access(created.childId, workId)
  assert.equal(stillReadOnly.canWrite, false)
  assert.equal(stillReadOnly.canDiscuss, true)
  let text = host.calls.send[0].content[0].text
  assert.ok(text.includes('受邀协作者（只读）'))
  assert.ok(text.includes('"action":"discuss"'), 'already invited read-only child keeps discussion instructions')
  assert.equal(text.includes('"action":"switch"'), false)
  const withWrite = await tool.execute({
    action: 'reuse', target: 'ro', prompt: 'now you may discuss', orderId: 'reuse-ro-2', write: true,
  }, exec)
  assert.equal(withWrite.ok, true, withWrite.reason)
  assert.equal(grants, 1)
  assert.deepEqual(events, ['send', 'grant', 'send'])
  assert.equal(events.length, 3)
  assert.equal((await work.access(created.childId, workId)).canWrite, true)
  text = host.calls.send[1].content[0].text
  assert.ok(text.includes(`"action":"discuss","workId":"${workId}"`))
  assert.ok(text.includes('"action":"switch"'))
})

test('reuse refuses out-of-tree, one-shot, root targets and foreign-work grants without sending', async (t) => {
  const { work, parentId, workId, host, tool, exec } = await setup(t)
  const created = await tool.execute({
    action: 'create', description: '实现', prompt: 'initial', name: 'worker', workId, write: true, orderId: 'ord-worker',
  }, exec)
  assert.equal(created.ok, true, created.reason)
  const oneShot = randomUUID()
  host.entries.push({ id: oneShot, kind: 'child', mode: 'one-shot', label: 'oneshot', parentId, depth: 1 })
  const cases = [
    [{ target: 'ghost' }, 'AGENT_NOT_IN_TREE'],
    [{ target: oneShot }, 'AGENT_NOT_CONTINUABLE'],
    [{ target: 'lead' }, 'INVALID_ARGS'],
  ]
  for (const [patch, code] of cases) {
    const result = await tool.execute({ action: 'reuse', prompt: 'x', ...patch, orderId: `bad-${code}` }, exec)
    assert.equal(result.ok, false)
    assert.equal(result.code, code)
  }
  const other = randomUUID()
  const foreignWork = await work.create(other, { title: 'someone else' })
  const denied = await tool.execute({ action: 'reuse', target: 'worker', prompt: 'x', workId: foreignWork.workId, write: true, orderId: 'reuse-foreign' }, exec)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'NOT_OWNER')
  assert.equal(host.calls.send.length, 0)
})

test('reuse verifies formal assignment binding and includes the task entry for bound reuse', async (t) => {
  const { store, workId, parentId, host, tool, exec } = await setup(t)
  const { taskId, graphId } = await store.openTask({
    goal: 'reuse task', sessionId: parentId, assignments: [{ id: 'a', task: 'work a' }, { id: 'b', task: 'work b' }],
  })
  const created = await tool.execute({
    action: 'create', description: '正式', prompt: 'initial', name: 'bound', workId, write: true, taskId, assign: 'a', orderId: 'ord-bound',
  }, exec)
  assert.equal(created.ok, true, created.reason)
  const boundReuse = await tool.execute({ action: 'reuse', target: 'bound', prompt: 'continue a', taskId, assign: 'a', orderId: 'reuse-a' }, exec)
  assert.equal(boundReuse.ok, true, boundReuse.reason)
  const text = host.calls.send[0].content[0].text
  assert.ok(text.includes(taskId) && text.includes(graphId) && text.includes('assign=a'))
  const unbound = await tool.execute({ action: 'reuse', target: 'bound', prompt: 'continue b', taskId, assign: 'b', orderId: 'reuse-b' }, exec)
  assert.equal(unbound.ok, false)
  assert.equal(unbound.code, 'ASSIGNMENT_NOT_BOUND_TO_TARGET')
  assert.equal(host.calls.send.length, 1, 'unbound formal assignment is not sent or auto-bound')
  assert.equal(store.findOpenTask(taskId).task.assignments[1].workerSessionId, undefined)
})

test("delegation rejects credential-like prompt or label before creating a ledger entry",async t=>{
  const {host,tool,exec}=await setup(t)
  const secret="sk-"+"z".repeat(30)
  for(const key of ["prompt","description","orderId"]) {
    const r=await tool.execute({action:"create",description:"test",prompt:"test",[key]:secret},exec)
    assert.equal(r.code,"SECRET_IN_DISPATCH")
  }
  assert.equal(host.calls.start.length,0)
})

test("coded delivery timeouts and unknown errors never authorize resending",async t=>{
  const {workId,host,tool,exec}=await setup(t)
  const r=await tool.execute({action:"create",description:"isolated case",prompt:"start",name:"timeout",workId},exec)
  assert.ok(r.ok,r.reason)
  for (const code of ["TIMEOUT","ECONNRESET","ABORTED","NEW_HOST_CODE"]) {
    const initial=host.calls.send.length
    host.impl.send=async()=>{throw Object.assign(new Error("unknown"),{code})}
    const req={action:"reuse",target:"timeout",prompt:"hello",orderId:"case-"+code}
    assert.equal((await tool.execute(req,exec)).code,"SEND_UNCONFIRMED")
    assert.equal((await tool.execute(req,exec)).code,"SEND_UNCONFIRMED")
    assert.equal(host.calls.send.length,initial+1)
  }
})

test('unconfirmed reuse send is never auto-resent; a new order may deliberately send again', async (t) => {
  const { workId, host, tool, exec } = await setup(t)
  const created = await tool.execute({
    action: 'create', description: '实现', prompt: 'initial', name: 'worker', workId, write: true, orderId: 'ord-u',
  }, exec)
  assert.equal(created.ok, true, created.reason)
  const originalSend = host.impl.send
  let failOnce = true
  host.impl.send = async (...args) => {
    if (failOnce) { failOnce = false; throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }
    return await originalSend(...args)
  }
  const args = { action: 'reuse', target: 'worker', prompt: 'maybe delivered', orderId: 'reuse-timeout' }
  const first = await tool.execute(args, exec)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'SEND_UNCONFIRMED')
  assert.equal(first.status, 'sending')
  assert.equal(host.calls.send.length, 1)
  const retry = await tool.execute(args, exec)
  assert.equal(retry.ok, false)
  assert.equal(retry.code, 'SEND_UNCONFIRMED')
  assert.equal(host.calls.send.length, 1, 'unconfirmed order must not be resent')
  const fresh = await tool.execute({ ...args, orderId: 'reuse-fresh' }, exec)
  assert.equal(fresh.ok, true, fresh.reason)
  assert.equal(fresh.messageId, 'reuse-msg-2')
  assert.equal(host.calls.send.length, 2)
})

test('list returns root, continuable children with bindings, diagnostics and pending orders', async (t) => {
  const { workId, parentId, host, tool, exec } = await setup(t)
  const alpha = await tool.execute({
    action: 'create', description: '实现A', prompt: 'a', name: 'alpha', workId, write: true, orderId: 'ord-alpha',
  }, exec)
  const beta = await tool.execute({
    action: 'create', description: '实现B', prompt: 'b', name: 'beta', orderId: 'ord-beta',
  }, exec)
  assert.equal(alpha.ok, true, alpha.reason)
  assert.equal(beta.ok, true, beta.reason)
  const oneShot = randomUUID()
  const diagnostic = randomUUID()
  host.entries.push({ id: oneShot, kind: 'child', mode: 'one-shot', label: 'oneshot', parentId, depth: 1 })
  host.entries.push({ id: diagnostic, kind: 'diagnostic', reason: 'corrupt', parentId, depth: 1 })
  const originalStart = host.impl.start
  host.impl.start = async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }
  const pending = await tool.execute({ action: 'create', description: '未定', prompt: 'p', name: 'pending', orderId: 'ord-pending' }, exec)
  assert.equal(pending.ok, true)
  assert.equal(pending.status, 'starting')
  host.impl.start = originalStart
  const result = await tool.execute({ action: 'list' }, exec)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.running, 2)
  assert.equal(result.limit, 8)
  assert.deepEqual(result.agents.map(agent => agent.name), ['lead', 'alpha', 'beta', diagnostic])
  const root = result.agents[0]
  assert.equal(root.id, parentId)
  assert.equal(root.root, true)
  assert.equal(root.status, 'running')
  const alphaRow = result.agents.find(agent => agent.name === 'alpha')
  assert.equal(alphaRow.id, alpha.childId)
  assert.equal(alphaRow.status, 'running')
  assert.equal(alphaRow.description, '实现A')
  assert.equal(alphaRow.workId, workId)
  assert.equal(alphaRow.write, true)
  assert.equal(alphaRow.orderId, 'ord-alpha')
  const betaRow = result.agents.find(agent => agent.name === 'beta')
  assert.equal(betaRow.write, false)
  assert.equal(betaRow.workId, workId)
  assert.equal(result.agents.some(agent => agent.id === oneShot), false, 'one-shot children are not reusable and omitted')
  assert.equal(result.agents.find(agent => agent.id === diagnostic).status, 'corrupt')
  assert.equal(result.orders.length, 1)
  assert.equal(result.orders[0].orderId, 'ord-pending')
  assert.equal(result.orders[0].status, 'starting')
  assert.equal(result.orders[0].childId, pending.childId)
  const rendered = tool.output.render({ action: 'list' }, result)[0].text
  assert.ok(rendered.includes('running=2') && rendered.includes('alpha') && rendered.includes('ord-pending'))
})

test('models action returns only authorized providers, models and efforts', async (t) => {
  const selectionService = {
    allowedRoutes: () => [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }, { provider: 'p2', model: 'm9' }],
    defaultRoute: () => undefined,
  }
  const { tool, exec } = await setup(t, {
    selectionService,
    listedModels: {
      p1: [{ id: 'm1', name: 'Model 1' }, { id: 'm2', name: 'Model 2' }, { id: 'm3', name: 'Model 3' }],
      p2: [{ id: 'm9', name: 'Model 9' }, { id: 'm10', name: 'Model 10' }],
    },
    modelInfos: {
      'p1/m1': { provider: 'p1', id: 'm1', name: 'Model 1', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
    },
  })
  const providers = await tool.execute({ action: 'models' }, exec)
  assert.equal(providers.ok, true, providers.reason)
  assert.deepEqual(providers.providers.map(p => p.id), ['p1', 'p2'])
  const models = await tool.execute({ action: 'models', provider: 'p1' }, exec)
  assert.equal(models.ok, true, models.reason)
  assert.deepEqual(models.models.map(m => m.id), ['m1', 'm2'])
  const detail = await tool.execute({ action: 'models', provider: 'p1', model: 'm1' }, exec)
  assert.equal(detail.ok, true, detail.reason)
  assert.deepEqual(detail.modelInfo.efforts, [
    { id: 'low', name: 'Low', default: true },
    { id: 'high', name: 'High' },
  ])
  const rendered = tool.output.render({ action: 'models', provider: 'p1', model: 'm1' }, detail)[0].text
  assert.ok(rendered.includes('p1/m1') && rendered.includes('low (default)'))
  const denied = await tool.execute({ action: 'models', provider: 'p1', model: 'm3' }, exec)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'MODEL_ROUTE_NOT_ALLOWED')
  const missingProvider = await tool.execute({ action: 'models', provider: 'p9' }, exec)
  assert.equal(missingProvider.ok, false)
  assert.equal(missingProvider.code, 'MODEL_ROUTE_NOT_ALLOWED')
})

test("a revoked invitation during graph binding cannot release the child",async t=>{
  const {work,store,workId,host,tool,parentId,exec}=await setup(t)
  const {taskId}=await store.openTask({goal:"bind",sessionId:parentId,assignments:[{id:"a",task:"report"}]})
  const update=store.updateTask.bind(store)
  let removed
  store.updateTask=async args=>{
    const result=await update(args)
    removed=work.revoke(parentId,workId,args.workerSessionId)
    return result
  }
  const req={action:"create",description:"worker",name:"worker",prompt:"test",taskId,assign:"a",workId,write:true}
  const r=await tool.execute(req,exec)
  assert.ok(removed.ok)
  assert.equal(r.ok,false)
  assert.equal(host.calls.start.length,0)
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId,r.childId)
  assert.equal(work.access(r.childId,workId).invited,false)
})

test("compensation never re-invites a revoked member or cancels a newer owner decision",async t=>{
  const {work,workId,host,tool,parentId,exec}=await setup(t)
  const child=await tool.execute({action:"create",name:"member",description:"test",prompt:"one"},exec)
  assert.ok(child.ok,child.reason)
  const id=child.childId
  assert.equal(work.access(id,workId).invited,true)
  for(const decision of ["withdraw","replace"]) {
    let changed
    host.impl.send=async()=>{
      changed=decision==="withdraw" ? work.revoke(parentId,workId,id) : work.grant(parentId,workId,id,true)
      throw Object.assign(new Error("refused"),{code:"NOT_RESUMABLE"})
    }
    const r=await tool.execute({action:"reuse",target:"member",prompt:"two",orderId:decision,write:true},exec)
    assert.ok(changed?.ok)
    assert.equal(r.code,"NOT_RESUMABLE")
    const actual=work.access(id,workId)
    assert.equal(actual.invited,decision==="replace",decision)
    assert.equal(actual.canWrite,decision==="replace",decision)
  }
})

test("late loss of registration before start or send unwinds only new access",async t=>{
  const {store,work,host,tool,exec,workId,parentId}=await setup(t)
  const create={action:"create",description:"revoke",prompt:"text",name:"revoke",workId}
  const grant=work.grant.bind(work)
  let remove="subagent"
  work.grant=(...args)=>{const result=grant(...args); if(remove)host.missing.add(remove);return result}
  const r=await tool.execute(create,exec)
  assert.equal(r.ok,false)
  assert.equal(host.calls.start.length,0)
  const order=(await ledgerOf(store)).data.sessions[parentId]["name:revoke"]
  assert.equal((await work.access(order.childId,workId)).invited,false)
  assert.equal(order.status,"failed")
  remove=null
  host.missing.clear()
  const allowed=await tool.execute(create,exec)
  assert.equal(allowed.ok,true,allowed.reason)
  assert.equal(allowed.childId,order.childId)
  remove="send_message"
  const req={action:"reuse",target:"revoke",prompt:"more",write:true,orderId:"revoked-send"}
  const denied=await tool.execute(req,exec)
  assert.equal(denied.ok,false)
  assert.equal(host.calls.send.length,0)
  const after=await work.access(order.childId,workId)
  assert.equal(after.invited,true)
  assert.equal(after.canWrite,false)
  assert.equal((await ledgerOf(store)).data.sessions[parentId][req.orderId].status,"failed")
})

test("a late guard on a checked binding blocks grant, binding and activation",async t=>{
  const {store,work,workId,host,tool,parentId,exec}=await setup(t)
  const {taskId}=await store.openTask({goal:"binding",sessionId:parentId,assignments:[{id:"a",task:"report"}]})
  const req={action:"create",description:"late",prompt:"text",name:"late",workId,assign:"a",taskId}
  let target
  host.ctx.policy=async (call,next)=>{
    if(call.name==="mnemos_work" && call.arguments.action==="grant"){
      target=call.arguments.sessionId
      host.guarded.set("mnemos_task_update","changed before write")
    }
    return next()
  }
  const r=await tool.execute(req,exec)
  assert.equal(r.ok,false)
  assert.ok(target)
  assert.equal((await work.access(target,workId)).invited,false)
  assert.equal(host.calls.start.length,0)
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId,undefined)
  await assert.rejects(ledgerOf(store),{code:"ENOENT"})
})

test("a switch during policy cannot redirect an implicit dispatch or grant stale access",async t=>{
  const {store,work,workId,host,tool,parentId,exec}=await setup(t)
  let target
  host.ctx.policy=async (call,next)=>{
    if(call.name==="mnemos_work" && call.arguments.action==="grant"){
      target=call.arguments.sessionId
      await work.create(parentId,{title:"newer",seq:8})
    }
    return next()
  }
  const r=await tool.execute({action:"create",description:"late",prompt:"text",name:"late"},exec)
  const newId=(await work.current(parentId)).workId
  assert.notEqual(newId,workId)
  assert.equal(r.ok,false)
  assert.equal((await work.access(target,workId)).invited,false)
  assert.equal((await work.access(target,newId)).invited,false)
  assert.equal(host.calls.start.length,0)
})

test("denying a new default grant leaves neither workspace nor order behind",async t=>{
  const {store,work,host,tool,exec}=await setup(t,{cold:true})
  const req={action:"create",description:"cold",prompt:"text",name:"cold"}
  host.ctx.policy=async (original,next)=>original.name==="mnemos_work" && original.arguments.action==="grant" ? {kind:"cancel"} : next()
  const r=await tool.execute(req,exec)
  assert.equal(r.code,"TOOL_POLICY_CANCELLED")
  await assert.rejects(ledgerOf(store),{code:"ENOENT"})
  await assert.rejects(readFile(work.file),{code:"ENOENT"})
  assert.equal(host.calls.start.length,0)
  delete host.ctx.policy
  const ok=await tool.execute(req,exec)
  assert.ok(ok.ok,ok.reason)
  assert.ok((await work.access(ok.childId,ok.workId)).invited)
  assert.equal(host.calls.start.length,1)
})

test("registration withdrawn during a later policy prevents a pending dispatch",async t=>{
  const {store,work,workId,host,tool,exec}=await setup(t)
  const req={action:"create",description:"late",prompt:"text",name:"late",workId}
  host.ctx.policy=async (original,next)=>{
    if(original.name==="mnemos_work" && original.arguments.action==="grant"){
      await Promise.resolve()
      host.missing.add("subagent")
    }
    return next()
  }
  const r=await tool.execute(req,exec)
  assert.equal(r.ok,false)
  assert.equal(host.calls.start.length,0)
  await assert.rejects(ledgerOf(store),{code:"ENOENT"})
  host.missing.clear()
  delete host.ctx.policy
  const ok=await tool.execute(req,exec)
  assert.ok(ok.ok,ok.reason)
  assert.equal((await work.access(ok.childId,workId)).invited,true)
})

test("implicit binding checks both task gates before creating an order or granting access",async t=>{
  const {store,work,parentId,workId,host,tool,exec}=await setup(t)
  const {taskId}=await store.openTask({goal:"bound",sessionId:parentId,assignments:[{id:"a",task:"job"}]})
  const req={action:"create",description:"bind",prompt:"test",name:"bind",write:true,taskId,assign:"a",workId}
  for(const name of ["mnemos_task_update","mnemos_task"]){
    let args
    host.ctx.policy=async (original,next)=>{
      if(original.name!==name) return next()
      args=original.arguments
      return {kind:"deny"}
    }
    const result=await tool.execute(req,exec)
    assert.equal(result.ok,false,name)
    assert.equal(result.code,"TOOL_POLICY_DENIED")
    assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId,undefined)
    assert.deepEqual(args,{...(name==="mnemos_task"?{action:"update"}:{}),taskId,assign:"a",workerSessionId:args.workerSessionId,status:"pending"})
    assert.equal((await work.access(args.workerSessionId,workId)).invited,false)
    assert.equal(host.calls.start.length,0)
    await assert.rejects(ledgerOf(store), {code:"ENOENT"})
  }
  delete host.ctx.policy
  assert.ok((await tool.execute(req,exec)).ok)
  assert.equal(host.calls.start.length,1)
})

test("reuse rejects an unbound task before upgrading the target",async t=>{
  const {store,work,parentId,workId,host,tool,exec}=await setup(t)
  const {taskId}=await store.openTask({goal:"reuse",sessionId:parentId,assignments:[{id:"a",task:"unbound"}]})
  const child=await tool.execute({action:"create",name:"reader",description:"reader",prompt:"text"},exec)
  assert.ok(child.ok)
  const result=await tool.execute({action:"reuse",target:"reader",prompt:"text",write:true,taskId,assign:"a"},exec)
  assert.equal(result.code,"ASSIGNMENT_NOT_BOUND_TO_TARGET")
  assert.equal((await work.access(child.childId,workId)).canWrite,false)
  assert.equal(host.calls.send.length,0)
})

test('each combined operation refuses when its native tool is restricted or guard-denied', async (t) => {
  const { store, workId, host, tool, exec } = await setup(t)
  const created = await tool.execute({
    action: 'create', description: '门禁', prompt: 'initial', name: 'gated', workId, write: true, orderId: 'ord-gated',
  }, exec)
  assert.equal(created.ok, true, created.reason)
  const cases = [
    { action: 'create', native: 'subagent', args: { action: 'create', description: 'x', prompt: 'x', name: 'g1', orderId: 'gate-c1' } },
    { action: 'reuse', native: 'send_message', args: { action: 'reuse', target: 'gated', prompt: 'x', orderId: 'gate-r1' } },
    { action: 'list', native: 'list_agents', args: { action: 'list' } },
    { action: 'models', native: 'list_subagent_models', args: { action: 'models' } },
  ]
  for (const entry of cases) {
    host.missing.clear()
    host.missing.add(entry.native)
    const beforeStarts = host.calls.start.length
    const beforeSends = host.calls.send.length
    const beforeList = host.calls.list.length
    const restricted = await tool.execute(entry.args, exec)
    assert.equal(restricted.ok, false, 'restricted')
    assert.equal(restricted.code, 'NATIVE_TOOL_RESTRICTED')
    assert.equal(host.calls.start.length, beforeStarts)
    assert.equal(host.calls.send.length, beforeSends)
    assert.equal(host.calls.list.length, beforeList)
    host.missing.clear()
    host.guarded.set(entry.native, 'blocked by test policy')
    const guardBlocked = await tool.execute(entry.args, exec)
    assert.equal(guardBlocked.ok, false)
    assert.equal(guardBlocked.code, 'NATIVE_TOOL_GUARDED')
    assert.ok(guardBlocked.reason.includes('blocked by test policy'))
    assert.equal(host.calls.start.length, beforeStarts)
    assert.equal(host.calls.send.length, beforeSends)
    assert.equal(host.calls.list.length, beforeList)
    host.guarded.clear()
  }
  const checked = (await ledgerOf(store)).data.sessions
  assert.equal(Object.values(checked).flatMap(session => Object.keys(session)).some(id => id.startsWith('gate-')), false)
})

test('real work instance: invited read-only child can append discussion but cannot add references or switch', async (t) => {
  const { store, work, workId, tool, exec } = await setup(t)
  const created = await tool.execute({ action: 'create', description: '受邀讨论', prompt: 'x', name: 'guest', workId }, exec)
  assert.equal(created.ok, true, created.reason)
  const access = await work.access(created.childId, workId)
  assert.equal(access.invited, true)
  assert.equal(access.canDiscuss, true)
  assert.equal(access.canWrite, false)
  assert.equal(access.writeGrant, false)
  const mem = await store.remember({ summary: 'guest note', content: 'guest content', tags: ['agent-test'], sessionId: created.childId })
  const discussed = await work.discuss(created.childId, workId, { memoryId: mem.id, note: 'read-only guest speaks' })
  assert.equal(discussed.ok, true, discussed.code)
  const page = work.discussion(workId, { after: 0, limit: 10 })
  assert.ok(page.items.some(item => item.memoryId === mem.id && item.authorSessionId === created.childId))
  const ref = await work.addReference(created.childId, workId, { kind: 'memory', target: mem.id, note: 'nope' })
  assert.equal(ref.ok, false)
  assert.equal(ref.code, 'FORBIDDEN')
  const switched = work.switch(created.childId, workId)
  assert.equal(switched.ok, false)
  assert.equal(switched.code, 'FORBIDDEN')
})

test('task bind failure rolls back only the permission granted now and never revokes a pre-existing grant on retry', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t)
  const { taskId } = await store.openTask({ goal: 'compensation', sessionId: parentId, assignments: [{ id: 'a', task: 'work' }] })
  let grantCalls = 0
  let revokeCalls = 0
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { grantCalls += 1; return originalGrant(...args) }
  const originalRevoke = work.revoke.bind(work)
  work.revoke = (...args) => { revokeCalls += 1; if (revokeCalls === 1) return { ok: false, code: 'STORE_UNAVAILABLE' }; return originalRevoke(...args) }
  const originalUpdate = store.updateTask.bind(store)
  let updateFailures = 2
  store.updateTask = async (...args) => {
    if (updateFailures > 0) { updateFailures -= 1; return { ok: false, reason: 'busy' } }
    return await originalUpdate(...args)
  }
  const args = {
    action: 'create', description: '补偿', prompt: 'x', name: 'comp', workId, write: true, taskId, assign: 'a', orderId: 'ord-comp',
  }
  const first = await tool.execute(args, exec)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'ASSIGNMENT_BIND_FAILED')
  assert.equal(grantCalls, 1)
  assert.equal(revokeCalls, 1)
  const { data: afterFirst } = await ledgerOf(store)
  assert.equal(afterFirst.sessions[parentId]['ord-comp'].rollbackFailed, true)
  assert.equal((await work.access(first.childId, workId)).canWrite, true, 'rollback failure leaves the grant visibly in place')
  const second = await tool.execute(args, exec)
  assert.equal(second.ok, false)
  assert.equal(revokeCalls, 1, 'a pre-existing grant from the earlier attempt is never revoked by a later failure')
  assert.equal(grantCalls, 1, 'already satisfied write grant is not granted again')
  const { data: afterSecond } = await ledgerOf(store)
  assert.equal(afterSecond.sessions[parentId]['ord-comp'].rollback, 'skipped')
  assert.equal((await work.access(first.childId, workId)).canWrite, true)
  const third = await tool.execute(args, exec)
  assert.equal(third.ok, true, third.reason)
  assert.equal(third.childId, first.childId)
  assert.equal(grantCalls, 1)
  assert.equal((await work.access(first.childId, workId)).canWrite, true)
})

test('reuse of an uninvited host child invites read-only by default and upgrades only on explicit write:true', async (t) => {
  const { work, workId, parentId, host, tool, exec } = await setup(t)
  const childId = randomUUID()
  host.entries.push({ id: childId, kind: 'child', mode: 'continuable', label: 'host-created', name: 'hostkid', path: 'hostkid', parentId, depth: 1 })
  host.liveAgents.set(childId, { id: childId, status: 'idle', session: { id: childId } })
  const events = []
  const grants = []
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { events.push('grant'); grants.push(args); return originalGrant(...args) }
  const originalSend = host.impl.send
  host.impl.send = async (...args) => { events.push('send'); return await originalSend(...args) }
  const first = await tool.execute({ action: 'reuse', target: 'hostkid', prompt: 'join read-only', workId, orderId: 'reuse-host-1' }, exec)
  assert.equal(first.ok, true, first.reason)
  assert.deepEqual(events, ['grant', 'send'])
  assert.equal(grants[0][3], false)
  let access = await work.access(childId, workId)
  assert.equal(access.invited, true)
  assert.equal(access.canDiscuss, true)
  assert.equal(access.canWrite, false)
  let text = host.calls.send[0].content[0].text
  assert.ok(text.includes('受邀协作者（只读）'))
  assert.ok(text.includes('"action":"discuss"'))
  assert.equal(text.includes('"action":"switch"'), false)
  const second = await tool.execute({ action: 'reuse', target: 'hostkid', prompt: 'now write', workId, write: true, orderId: 'reuse-host-2' }, exec)
  assert.equal(second.ok, true, second.reason)
  assert.deepEqual(events, ['grant', 'send', 'grant', 'send'])
  assert.equal(grants[1][3], true)
  access = await work.access(childId, workId)
  assert.equal(access.canWrite, true)
  text = host.calls.send[1].content[0].text
  assert.ok(text.includes('"action":"switch"'))
  assert.ok(text.includes('"action":"discuss"'))
})

test('reuse send failure rolls back only an invite created now and never an existing signature grant', async (t) => {
  const { work, workId, parentId, host, tool, exec } = await setup(t)
  const freshId = randomUUID()
  const existingId = randomUUID()
  for (const [id, name] of [[freshId, 'fresh'], [existingId, 'existing']]) {
    host.entries.push({ id, kind: 'child', mode: 'continuable', label: name, name, path: name, parentId, depth: 1 })
    host.liveAgents.set(id, { id, status: 'idle', session: { id } })
  }
  const granted = await work.grant(parentId, workId, existingId, true)
  assert.equal(granted.ok, true)
  const originalSend = host.impl.send
  let failNext = true
  host.impl.send = async (...args) => {
    if (failNext) { failNext = false; throw Object.assign(new Error('not resumable'), { code: 'NOT_RESUMABLE' }) }
    return await originalSend(...args)
  }
  const failFresh = await tool.execute({ action: 'reuse', target: 'fresh', prompt: 'x', workId, orderId: 'reuse-fail-fresh' }, exec)
  assert.equal(failFresh.ok, false)
  assert.equal(failFresh.code, 'NOT_RESUMABLE')
  const freshAccess = await work.access(freshId, workId)
  assert.equal(freshAccess.invited, false, 'invite created by this failed send is rolled back')
  assert.equal(freshAccess.canDiscuss, false)
  failNext = true
  const failExisting = await tool.execute({ action: 'reuse', target: 'existing', prompt: 'x', workId, orderId: 'reuse-fail-existing' }, exec)
  assert.equal(failExisting.ok, false)
  assert.equal(failExisting.code, 'NOT_RESUMABLE')
  const existingAccess = await work.access(existingId, workId)
  assert.equal(existingAccess.invited, true)
  assert.equal(existingAccess.canWrite, true, 'pre-existing grant must survive a failed reuse send')
})

test('missing spawn backend is refused explicitly without falling back to fork or making bindings', async (t) => {
  const { store, work, parentId, workId, host, tool, exec } = await setup(t)
  const { taskId } = await store.openTask({ goal: 'no spawn', sessionId: parentId, assignments: [{ id: 'a', task: 'work' }] })
  host.subagents.getProvider = (name) => name === 'spawn' ? undefined : {
    name: 'fork', continuable: true, inheritsParentContext: true,
    capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
  }
  let grants = 0
  const originalGrant = work.grant.bind(work)
  work.grant = (...args) => { grants += 1; return originalGrant(...args) }
  const result = await tool.execute({
    action: 'create', description: '无后端', prompt: 'x', name: 'nospawn', workId, write: true,
    taskId, assign: 'a', orderId: 'ord-nospawn',
  }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'SUBAGENT_PROVIDER_UNAVAILABLE')
  assert.equal(grants, 0)
  assert.equal(host.calls.start.length, 0)
  assert.equal(store.findOpenTask(taskId).task.assignments[0].workerSessionId, undefined)
  const record = (await ledgerOf(store)).data.sessions[parentId]['ord-nospawn']
  assert.equal(record.status, 'failed')
  assert.equal(record.errorCode, 'SUBAGENT_PROVIDER_UNAVAILABLE')
})
