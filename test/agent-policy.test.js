import { installToolPolicy } from '../src/tool-policy.js'
import { scopedPolicy } from './policy-fixture.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AgentError, assertNativeToolAllowed, CREATE_HOST_METHODS, normalizeModelRequest,
  queryModels, resolveBackend, resolveChildModelOptions,
} from '../src/agent-policy.js'

const PARENT_ID = '00000000-0000-4000-8000-0000000000aa'
const parent = (selection = { provider: 'p1', model: 'm1' }) => ({
  id: PARENT_ID, session: { id: PARENT_ID }, model: { current: () => selection },
})
const provider = (name = 'spawn', capabilities = { agentOptions: true, agentPreset: false, depthLimit: true }) => ({
  name, continuable: true, inheritsParentContext: false, capabilities,
})

function fakeSubagents(overrides = {}) {
  const methods = {
    startActivation() {}, sendMessage() {}, getProvider: () => provider(), resolveMaxDepth: () => 1,
    resolveName() {}, selectModel() {}, namesOf() {}, rootOf() {}, listDescendants: async () => [], capacityOf() { return { running: 0, limit: 8 } },
    ...overrides,
  }
  return methods
}

function selectionService(routes, defaultRoute) {
  return {
    allowedRoutes() { if (routes instanceof Error) throw routes; return routes },
    defaultRoute() { return defaultRoute },
  }
}

function llmFake({ providers = [{ id: 'p1', name: 'Prov 1' }, { id: 'p2', name: 'Prov 2' }], models = {}, infos = {}, rejectConfig } = {}) {
  const calls = { resolveCallConfig: [], listModels: [], resolveModelInfo: [] }
  return {
    calls,
    listProviders: () => providers,
    async listModels(id) { calls.listModels.push(id); return models[id] ?? [] },
    async resolveModelInfo(id, modelId) {
      calls.resolveModelInfo.push([id, modelId])
      const key = `${id}/${modelId}`
      if (infos[key]) return infos[key]
      return { provider: id, id: modelId, name: modelId }
    },
    async resolveCallConfig(config) {
      calls.resolveCallConfig.push(config)
      if (rejectConfig) throw rejectConfig(config)
      return config
    },
  }
}

test('normalizeModelRequest mirrors host empty-string and pair rules', () => {
  assert.deepEqual(normalizeModelRequest({}), { provider: undefined, model: undefined, reasoning_effort: undefined, explicit: false })
  assert.deepEqual(normalizeModelRequest({ provider: '', model: '', reasoning_effort: '' }),
    { provider: undefined, model: undefined, reasoning_effort: undefined, explicit: false })
  assert.equal(normalizeModelRequest({ provider: 'p1', model: 'm1', reasoning_effort: 'high' }).reasoning_effort, 'high')
  assert.throws(() => normalizeModelRequest({ provider: 'p1' }), (error) => error.code === 'INVALID_ARGS')
  assert.throws(() => normalizeModelRequest({ model: 'm1' }), (error) => error.code === 'INVALID_ARGS')
  assert.throws(() => normalizeModelRequest({ reasoning_effort: 'high' }), (error) => error.code === 'INVALID_ARGS')
})

test('resolveBackend refuses a host missing any reserved-childId API', () => {
  for (const missing of CREATE_HOST_METHODS) {
    const ctx = { subagents: fakeSubagents({ [missing]: undefined }) }
    assert.throws(() => resolveBackend(ctx), (error) => error.code === 'HOST_UNSUPPORTED' && error.message.includes(missing))
  }
  assert.throws(() => resolveBackend({}), (error) => error.code === 'HOST_UNSUPPORTED')
})

test('resolveBackend enforces provider continuable/depthLimit and the host depth policy', () => {
  const make = (subagents) => ({ subagents })
  assert.throws(() => resolveBackend(make(fakeSubagents({ getProvider: () => undefined }))),
    (error) => error.code === 'SUBAGENT_PROVIDER_UNAVAILABLE')
  assert.throws(() => resolveBackend(make(fakeSubagents({ getProvider: () => ({ ...provider(), continuable: false }) }))),
    (error) => error.code === 'SUBAGENT_PROVIDER_UNSUPPORTED')
  assert.throws(() => resolveBackend(make(fakeSubagents({ getProvider: () => provider('spawn', { agentOptions: true, depthLimit: false }) }))),
    (error) => error.code === 'UNSUPPORTED_CAPABILITY')
  assert.throws(() => resolveBackend(make(fakeSubagents({ resolveMaxDepth: () => undefined }))),
    (error) => error.code === 'DEPTH_POLICY_UNAVAILABLE')
  const resolved = resolveBackend(make(fakeSubagents()))
  assert.equal(resolved.maxDepth, 1)
  assert.equal(resolved.provider.name, 'spawn')
})

test('explicit route is limited to parent route when the Host setting is disabled, and preflight runs before release', async () => {
  const signal = new AbortController().signal
  const llm = llmFake()
  const ctx = { get: (name) => name === 'llm' ? llm : undefined }
  const ok = await resolveChildModelOptions({
    ctx, parent: parent({ provider: 'p1', model: 'm2', reasoningEffort: 'low' }), provider: provider(), signal,
    request: { provider: 'p1', model: 'm2', reasoning_effort: 'high', explicit: true },
  })
  assert.deepEqual(ok.agentOptions, { provider: 'p1', model: 'm2', reasoningEffort: 'high' })
  assert.deepEqual(llm.calls.resolveCallConfig, [{ provider: 'p1', model: 'm2', reasoningEffort: 'high' }])
  const denied = await assert.rejects(() => resolveChildModelOptions({
    ctx, parent: parent(), provider: provider(), signal,
    request: { provider: 'p2', model: 'm2', explicit: true },
  }), (error) => error.code === 'MODEL_ROUTE_NOT_ALLOWED')
  assert.ok(denied === undefined)
  assert.equal(llm.calls.resolveCallConfig.length, 1, 'denied route never reaches the LLM adapter')
})

test('enabled Host setting permits only listed exact routes and propagates invalid settings', async () => {
  const signal = new AbortController().signal
  const llm = llmFake()
  const service = selectionService([{ provider: 'p2', model: 'm9' }])
  const ctx = { get: (name) => name === 'llm' ? llm : name === 'subagentModelSelection' ? service : undefined }
  const result = await resolveChildModelOptions({
    ctx, parent: parent(), provider: provider(), signal,
    request: { provider: 'p2', model: 'm9', explicit: true },
  })
  assert.deepEqual(result.agentOptions, { provider: 'p2', model: 'm9', reasoningEffort: undefined })
  await assert.rejects(() => resolveChildModelOptions({
    ctx, parent: parent(), provider: provider(), signal,
    request: { provider: 'p1', model: 'm1', explicit: true },
  }), (error) => error.code === 'MODEL_ROUTE_NOT_ALLOWED')
  const invalid = Object.assign(new Error('invalid setting'), { code: 'INVALID_MODEL_SELECTION_SETTINGS' })
  const badCtx = { get: (name) => name === 'llm' ? llm : name === 'subagentModelSelection' ? selectionService(invalid) : undefined }
  await assert.rejects(() => resolveChildModelOptions({
    ctx: badCtx, parent: parent(), provider: provider(), signal,
    request: { provider: 'p2', model: 'm9', explicit: true },
  }), (error) => error.code === 'INVALID_MODEL_SELECTION_SETTINGS')
})

test('defaultModel replaces parent inheritance and clears inherited effort only when no route is given', async () => {
  const signal = new AbortController().signal
  const llm = llmFake()
  const service = selectionService([{ provider: 'p1', model: 'm1' }], { provider: 'p2', model: 'm9' })
  const ctx = { get: (name) => name === 'llm' ? llm : name === 'subagentModelSelection' ? service : undefined }
  const result = await resolveChildModelOptions({
    ctx, parent: parent({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }), provider: provider(), signal,
    request: { explicit: false },
  })
  assert.deepEqual(result.agentOptions, { provider: 'p2', model: 'm9', reasoningEffort: undefined })
  assert.deepEqual(llm.calls.resolveCallConfig, [{ provider: 'p2', model: 'm9' }])
  await assert.rejects(() => resolveChildModelOptions({
    ctx, parent: parent({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }), provider: provider(), signal,
    request: { provider: 'p2', model: 'm9', explicit: true },
  }), (error) => error.code === 'MODEL_ROUTE_NOT_ALLOWED', 'defaultModel does not widen explicit route authorization')
  const direct = await resolveChildModelOptions({
    ctx, parent: parent({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }), provider: provider(), signal,
    request: { provider: 'p1', model: 'm1', reasoning_effort: 'low', explicit: true },
  })
  assert.equal(direct.agentOptions.reasoningEffort, 'low')
})

test('invalid reasoning effort rejects during preflight and capability gaps refuse before asking the adapter', async () => {
  const signal = new AbortController().signal
  const llm = llmFake({ rejectConfig: () => Object.assign(new Error('unsupported effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' }) })
  const ctx = { get: (name) => name === 'llm' ? llm : undefined }
  await assert.rejects(() => resolveChildModelOptions({
    ctx, parent: parent(), provider: provider(), signal,
    request: { provider: 'p1', model: 'm1', reasoning_effort: 'ultra', explicit: true },
  }), (error) => error.code === 'UNSUPPORTED_REASONING_EFFORT')
  const noCapability = await resolveChildModelOptions({
    ctx, parent: parent(), provider: provider('spawn', { agentOptions: false, depthLimit: true }), signal, request: { explicit: false },
  })
  assert.equal(noCapability.agentOptions, undefined, 'inheriting needs no agentOptions capability')
  await assert.rejects(() => resolveChildModelOptions({
    ctx, parent: parent(), provider: provider('spawn', { agentOptions: false, depthLimit: true }), signal,
    request: { provider: 'p1', model: 'm1', explicit: true },
  }), (error) => error.code === 'UNSUPPORTED_CAPABILITY')
  await assert.rejects(() => resolveChildModelOptions({
    ctx: {}, parent: parent(), provider: provider(), signal,
    request: { provider: 'p1', model: 'm1', explicit: true },
  }), (error) => error.code === 'LLM_UNAVAILABLE')
})

test('queryModels filters providers and models by the same authorization policy', async () => {
  const signal = new AbortController().signal
  const llm = llmFake({
    models: {
      p1: [{ id: 'm1', name: 'Model 1' }, { id: 'm2', name: 'Model 2' }, { id: 'm3', name: 'Model 3' }],
      p2: [{ id: 'm9', name: 'Model 9' }, { id: 'm10', name: 'Model 10' }],
    },
    infos: {
      'p1/m1': { provider: 'p1', id: 'm1', name: 'Model 1', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
      'p2/m9': { provider: 'p2', id: 'm9', name: 'Model 9' },
    },
  })
  const enabled = selectionService([{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }, { provider: 'p2', model: 'm9' }])
  const ctx = { get: (name) => name === 'llm' ? llm : name === 'subagentModelSelection' ? enabled : undefined }
  const providers = await queryModels({ ctx, parent: parent(), signal })
  assert.deepEqual(providers.providers.map(p => p.id), ['p1', 'p2'])
  const models = await queryModels({ ctx, parent: parent(), provider: 'p1', signal })
  assert.deepEqual(models.models.map(m => m.id), ['m1', 'm2'])
  const detail = await queryModels({ ctx, parent: parent(), provider: 'p1', model: 'm1', signal })
  assert.equal(detail.modelInfo.id, 'm1')
  assert.deepEqual(detail.modelInfo.efforts, [{ id: 'low', name: 'Low', default: true }, { id: 'high', name: 'High' }])
  await assert.rejects(() => queryModels({ ctx, parent: parent(), provider: 'p1', model: 'm3', signal }),
    (error) => error.code === 'MODEL_ROUTE_NOT_ALLOWED')
  await assert.rejects(() => queryModels({ ctx, parent: parent(), provider: 'p9', signal }),
    (error) => error.code === 'MODEL_ROUTE_NOT_ALLOWED')
  const llmMissing = llmFake({ providers: [{ id: 'p1', name: 'Prov 1' }] })
  const ctxMissing = { get: (name) => name === 'llm' ? llmMissing : name === 'subagentModelSelection' ? selectionService([{ provider: 'p2', model: 'm9' }]) : undefined }
  await assert.rejects(() => queryModels({ ctx: ctxMissing, parent: parent(), provider: 'p2', signal }),
    (error) => error.code === 'LLM_PROVIDER_NOT_FOUND')
})

test('queryModels with selection disabled only exposes the parent current model', async () => {
  const signal = new AbortController().signal
  const llm = llmFake({
    models: { p1: [{ id: 'm1', name: 'Model 1' }, { id: 'm2', name: 'Model 2' }] },
    infos: { 'p1/m1': { provider: 'p1', id: 'm1', name: 'Model 1' } },
  })
  const ctx = { get: (name) => name === 'llm' ? llm : undefined }
  const parentAgent = parent({ provider: 'p1', model: 'm1' })
  const providers = await queryModels({ ctx, parent: parentAgent, signal })
  assert.deepEqual(providers.providers.map(p => p.id), ['p1'])
  const models = await queryModels({ ctx, parent: parentAgent, provider: 'p1', signal })
  assert.deepEqual(models.models.map(m => m.id), ['m1'])
  assert.deepEqual(llm.calls.listModels, [], 'disabled selection never exposes the provider catalog')
  await assert.rejects(() => queryModels({ ctx, parent: parentAgent, provider: 'p1', model: 'm2', signal }),
    (error) => error.code === 'MODEL_ROUTE_NOT_ALLOWED')
  const noRoute = parent(null)
  await assert.rejects(() => queryModels({ ctx, parent: noRoute, signal }), (error) => error.code === 'LLM_UNAVAILABLE')
})

test('assertNativeToolAllowed refuses restricted registrations and guard denials', async () => {
  const signal = new AbortController().signal
  const registration = { name: 'subagent' }
  const agent = { id: PARENT_ID }
  const exec = { name: 'mnemos_agent', agent, signal, arguments: {} }
  const seen = []
  const tools = {
    getRegistration(name, scope) { seen.push(['reg', name, scope]); return name === 'subagent' ? registration : undefined },
    checkGuards(execution) { seen.push(['guard', execution.name, execution.arguments, execution.definition, execution.agent]); return undefined },
  }
  const ctx = { get: (name) => name === 'tools' ? tools : undefined }
  const run = scopedPolicy(ctx)
  installToolPolicy(ctx)
  const check = (name='subagent', args={}) => run(exec, () => assertNativeToolAllowed({ ctx, exec, name, args }))
  await assert.rejects(assertNativeToolAllowed({ctx,exec,name:'subagent'}), {code:'TOOL_POLICY_UNAVAILABLE'})
  seen.length=0
  assert.equal(await check('subagent',{description:'x'}), registration)
  assert.deepEqual(seen[0], ['reg', 'subagent', agent])
  assert.deepEqual(seen.find(r=>r[0]==='guard'), ['guard', 'subagent', { description: 'x' }, registration, agent])
  await assert.rejects(check('send_message'), {code:'NATIVE_TOOL_RESTRICTED'})
  tools.checkGuards = () => ({ reason: 'blocked by policy' })
  await assert.rejects(check(), error => error.code === 'NATIVE_TOOL_GUARDED' && error.message.includes('blocked by policy'))
  await assert.rejects(assertNativeToolAllowed({ ctx: {}, exec, name: 'subagent' }), {code:'HOST_UNSUPPORTED'})
  delete tools.checkGuards
  await assert.rejects(check(), error=>error.code === 'HOST_UNSUPPORTED' && error.message.includes('checkGuards'))
})

test('an aborted, revoked or unrecognized policy response never reaches guards', async () => {
  const ctx={}, agent={}, registration={name:'subagent'}, controller=new AbortController()
  const exec={name:'mnemos_agent',agent,signal:controller.signal}
  const dispatch=scopedPolicy(ctx)
  installToolPolicy(ctx)
  let current=registration, guards=0
  ctx.tools={getRegistration:()=>current,checkGuards:()=>{guards++}}
  const run=()=>dispatch(exec,()=>assertNativeToolAllowed({ctx,exec,name:'subagent'}))
  ctx.policy=async()=>undefined
  await assert.rejects(run(), {code:'TOOL_POLICY_DENIED'})
  ctx.policy=async(_,next)=>{await Promise.resolve();current={...registration};return next()}
  await assert.rejects(run(), {code:'TOOL_POLICY_UNAVAILABLE'})
  current=registration
  ctx.policy=async(_,next)=>{await Promise.resolve();controller.abort();return next()}
  await assert.rejects(run(), {code:'TOOL_POLICY_CANCELLED'})
  assert.equal(guards,0)
})
