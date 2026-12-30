import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolPresentation } from '../src/tool-presentation.js'
import {
  DEFAULT_HIDDEN_TOOLS,
  GATEWAY_INDEX_NOTE,
  HOST_DEFERRED_TOOLS,
  HOST_REPLACED_TOOLS,
  LOW_FREQUENCY_TOOLS,
  OLD_NAME_ALIASES,
} from '../src/presentation-catalog.js'

const heading = name => 'Available `run_code` tool `' + name + '`:'

const SDK = [
  'Program-only SDK bindings:',
  '',
  '```ts',
  'declare function inspect(...values: unknown[]): void;',
  '```',
  '',
  heading('mnemos_task'),
  '',
  'Open or update the task graph.',
  '```ts',
  'tools.mnemos_task: (args: Record<string, JsonValue>) => Promise<string>',
  '```',
  '',
  heading('mnemos_task_open'),
  '',
  'Old task open.',
  '```ts',
  'tools.mnemos_task_open: (args: Record<string, JsonValue>) => Promise<string>',
  '```',
  '',
  heading('schedule_create'),
  '',
  'Create a scheduled task.',
  '```ts',
  'tools.schedule_create: (args: Record<string, JsonValue>) => Promise<string>',
  '```',
].join('\n')

function sdkFor(names) {
  const preamble = ['Program-only SDK bindings:', '', '```ts', 'declare function inspect(...values: unknown[]): void;', '```'].join('\n')
  return [preamble, ...names.map(name => [
    heading(name), '', 'Purpose of ' + name, '```ts',
    'tools.' + name + ': (args: Record<string, JsonValue>) => Promise<string>', '```',
  ].join('\n'))].join('\n\n')
}

function makeDef(name, description, { parameters, output } = {}) {
  return {
    name,
    description,
    parameters: parameters ?? { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    output: { schema: output ?? { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, render: () => [] },
    execute: async () => { executed += 1; throw new Error('lookup must not execute tools') },
  }
}

let executed = 0

function setupScope() {
  const agentA = { id: 'agent-a' }
  const agentB = { id: 'agent-b' }
  const defsA = new Map()
  const defsB = new Map()
  const addA = (name, description, options) => { defsA.set(name, makeDef(name, description, options)) }
  const addB = (name, description, options) => { defsB.set(name, makeDef(name, description, options)) }
  for (const name of HOST_DEFERRED_TOOLS) addA(name, 'A description for ' + name)
  for (const name of HOST_REPLACED_TOOLS) addA(name, 'A description for ' + name)
  for (const name of LOW_FREQUENCY_TOOLS) addA(name, 'A description for ' + name)
  for (const name of OLD_NAME_ALIASES) addA(name, 'A description for ' + name)
  for (const name of ['mnemos_task', 'mnemos_task_gate', 'mnemos_task_handoff', 'mnemos_agent', 'mnemos_work',
    'mnemos_recall', 'mnemos_remember', 'mnemos_open', 'mnemos_pointer', 'mnemos_consolidate',
    'mnemos_validate', 'mnemos_service', 'mnemos_deprecate', 'custom_tool', 'other_tool']) {
    addA(name, 'A description for ' + name)
  }
  // mnemos_heartbeat 只在 setTools 名单里，A 作用域没有注册：任何查询都不能凭缓存把它当成可见工具。
  defsA.delete('mnemos_heartbeat')
  addB('schedule_create', 'B scope schedule_create', {
    parameters: { type: 'object', properties: { bOnly: { type: 'string' } }, required: ['bOnly'] },
  })
  addB('schedule_list', 'B scope schedule_list')
  addB('schedule_view', 'B scope schedule_view')
  addB('plugin_manager', 'B scope plugin_manager')
  addB('subagent_fork', 'B scope subagent_fork')
  addB('mnemos_task', 'B scope mnemos_task')
  addB('mnemos_agent', 'B scope mnemos_agent')
  addB('mnemos_recall', 'B scope mnemos_recall')
  const tables = new Map([[agentA, defsA], [agentB, defsB]])
  const seenScopes = []
  const handlers = new Map()
  const registrations = []
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      registrations.push(event)
      return () => handlers.delete(event)
    },
    tools: {
      getRegistration(name, scope) {
        seenScopes.push(scope)
        return tables.get(scope)?.get(name)
      },
    },
  }
  const presentation = createToolPresentation({ ctx })
  presentation.setTools([...defsA.values()])
  return { agentA, agentB, defsA, defsB, presentation, handlers, registrations, seenScopes, ctx }
}

const execA = agentA => ({ agent: agentA })

async function collectLookup(presentation, baseArgs, exec) {
  const items = []
  let offset = 0
  for (let page = 0; page < 20; page++) {
    const result = await presentation.lookup({ ...baseArgs, offset }, exec)
    assert.equal(result.ok, true, result.code)
    items.push(...result.items)
    if (result.nextOffset === undefined) return { items, pages: page + 1 }
    assert.ok(result.nextOffset > offset)
    offset = result.nextOffset
  }
  throw new Error('pagination did not terminate')
}

test('导出集合与常驻用途短注可直接引用于测试', () => {
  assert.deepEqual([...LOW_FREQUENCY_TOOLS], [
    'mnemos_constitution', 'mnemos_curate', 'mnemos_maintenance_list',
    'mnemos_heartbeat', 'mnemos_heartbeat_toggle', 'mnemos_propose_skill', 'mnemos_skill',
  ])
  assert.deepEqual([...OLD_NAME_ALIASES], [
    'mnemos_dormant', 'mnemos_delete', 'mnemos_task_open', 'mnemos_task_update',
    'mnemos_task_cite', 'mnemos_task_done', 'mnemos_task_close',
  ])
  assert.deepEqual([...HOST_DEFERRED_TOOLS], [
    'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
    'plugin_manager', 'subagent_fork',
  ])
  assert.deepEqual([...HOST_REPLACED_TOOLS], ['subagent', 'list_agents', 'list_subagent_models'])
  assert.equal(new Set(DEFAULT_HIDDEN_TOOLS).size, DEFAULT_HIDDEN_TOOLS.length)
  for (const name of [...LOW_FREQUENCY_TOOLS, ...OLD_NAME_ALIASES, ...HOST_DEFERRED_TOOLS, ...HOST_REPLACED_TOOLS]) {
    assert.ok(DEFAULT_HIDDEN_TOOLS.includes(name), name)
  }
  assert.match(GATEWAY_INDEX_NOTE, /discover/)
  assert.match(GATEWAY_INDEX_NOTE, /describe/)
  for (const phrase of ['把可复用的方法提议为新技能', '创建和管理定时任务', '从已有上下文分叉', '查看维护清单', '任务图', '管理插件', '派工', '宪法', '整理', '心跳']) {
    assert.ok(GATEWAY_INDEX_NOTE.includes(phrase), phrase)
  }
  assert.ok(GATEWAY_INDEX_NOTE.includes('须用户明确授权'))
  assert.ok(!GATEWAY_INDEX_NOTE.includes('mnemos_'))
  assert.ok(!GATEWAY_INDEX_NOTE.includes('subagent'))
  assert.ok(!GATEWAY_INDEX_NOTE.includes('schedule_'))
  assert.ok(!GATEWAY_INDEX_NOTE.includes('plugin_manager'))
  for (const name of DEFAULT_HIDDEN_TOOLS) assert.ok(!GATEWAY_INDEX_NOTE.includes(name), name)
  assert.ok(GATEWAY_INDEX_NOTE.length <= 360)
})

test('组装钩子只裁剪 tools:sdk 中的隐藏工具块，保留其余块与下游修改', async () => {
  const { agentA, presentation, handlers, registrations } = setupScope()
  assert.deepEqual(registrations, ['system-prompt/assemble'])
  const handler = handlers.get('system-prompt/assemble')
  const other = { name: 'mnemos', order: 210, text: 'rules' }
  const sdk = { name: 'tools:sdk', order: 5000, interpolate: false, text: SDK }
  const ptcOnly = { name: 'tools:ptc-only', order: 800, interpolate: false, text: 'run_code only' }
  const scheduleAuth = { name: 'tool:schedule', order: 1200, interpolate: false, text: 'Creating or modifying a scheduled task requires explicit user authorization.' }
  const contexts = [{ name: 'mnemos-heartbeat', text: 'on' }]
  const variables = { self_narrative: 'me' }
  const assembly = { sections: [other, sdk, ptcOnly, scheduleAuth], contexts, variables }
  let downstreamRan = false
  const downstream = {
    ...assembly,
    sections: [...assembly.sections],
    contexts: [...contexts, { name: 'downstream', text: 'added' }],
  }
  const result = await handler(assembly, { scope: agentA }, async () => { downstreamRan = true; return downstream })
  assert.equal(downstreamRan, true)
  assert.strictEqual(result.sections[0], other)
  assert.strictEqual(result.sections[2], ptcOnly)
  assert.strictEqual(result.sections[3], scheduleAuth, '独立授权提示段原样保留')
  assert.match(result.sections[3].text, /explicit user authorization/)
  assert.strictEqual(result.sections.length, 4)
  assert.deepEqual(result.contexts.map(c => c.name), ['mnemos-heartbeat', 'downstream'])
  assert.deepEqual(result.variables, variables)
  const filtered = result.sections[1].text
  assert.ok(!filtered.includes(heading('schedule_create')))
  assert.ok(!filtered.includes(heading('mnemos_task_open')))
  assert.ok(filtered.includes(heading('mnemos_task')))
  assert.ok(filtered.includes('Open or update the task graph.'))
  assert.ok(!filtered.includes('Create a scheduled task.'))
  assert.strictEqual(assembly.sections[1].text, SDK, '原始 assembly 不得被改写')
  assert.ok(SDK.includes(heading('schedule_create')))
})

test('组装钩子遇到无法识别、缺失或非 tools:sdk 的文本都原样返回', async () => {
  const { agentA, handlers } = setupScope()
  const handler = handlers.get('system-prompt/assemble')
  const run = async sdkText => {
    const sdk = { name: 'tools:sdk', order: 5000, text: sdkText }
    const assembly = { sections: [sdk], contexts: [], variables: {} }
    return handler(assembly, { scope: agentA }, async () => assembly)
  }
  const brokenFirst = SDK.replace(heading('mnemos_task'), 'Unknown heading')
  const brokenLast = SDK.replace(heading('schedule_create'), 'Unknown heading')
  const brokenPreamble = SDK.replace('Program-only SDK bindings:', 'Bindings:')
  const trailing = SDK + '\n'
  for (const text of [brokenFirst, brokenLast, brokenPreamble, trailing, 'garbage', '']) {
    const result = await run(text)
    assert.strictEqual(result.sections[0].text, text)
  }
  const noSdk = { sections: [{ name: 'mnemos', text: 'rules' }], contexts: [], variables: {} }
  assert.strictEqual(await handler(noSdk, { scope: agentA }, async () => noSdk), noSdk)
})

test('config.hiddenTools 可覆盖默认隐藏名单', async () => {
  const handlers = new Map()
  const scope = { id: 'custom-scope' }
  const ctx = {
    on(event, handler) { handlers.set(event, handler) },
    tools: {
      getRegistration(name, requested) {
        if (requested !== scope) return undefined
        return ['mnemos_service', 'mnemos_recall', 'mnemos_task', 'mnemos_agent'].includes(name) ? { name } : undefined
      },
    },
  }
  const presentation = createToolPresentation({ ctx, config: { hiddenTools: ['schedule_create'] } })
  assert.deepEqual(presentation.hiddenTools, ['schedule_create'])
  const assembly = { sections: [{ name: 'tools:sdk', order: 5000, text: SDK }], contexts: [], variables: {} }
  const result = await handlers.get('system-prompt/assemble')(assembly, { scope }, async () => assembly)
  const text = result.sections[0].text
  assert.ok(!text.includes(heading('schedule_create')))
  assert.ok(text.includes(heading('mnemos_task_open')))
  assert.strictEqual(createToolPresentation({ ctx, hiddenTools: ['x'], config: { hiddenTools: ['y'] } }).hiddenTools[0], 'x')
})

test('discover 按用途搜索并在当前作用域实时过滤可见性', async () => {
  const { agentA, agentB, presentation } = setupScope()
  const discover = async (extra, exec = execA(agentA)) => {
    const pending = presentation.lookup({ action: 'discover', ...extra }, exec)
    assert.ok(pending instanceof Promise)
    return pending
  }
  let result = await discover({ query: '定时' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.items.map(x => x.tool), ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'])
  for (const item of result.items) assert.deepEqual(Object.keys(item).sort(), ['purpose', 'tool'])
  assert.ok(!JSON.stringify(result).includes('parameters'))

  assert.deepEqual((await discover({ query: '插件管理' })).items.map(x => x.tool), ['plugin_manager'])
  assert.deepEqual((await discover({ query: '宪法' })).items.map(x => x.tool), ['mnemos_constitution'])
  assert.deepEqual((await discover({ query: '技能提案' })).items.map(x => x.tool), ['mnemos_propose_skill'])
  assert.deepEqual((await discover({ query: '把可复用的方法提议为新技能' })).items.map(x => x.tool), ['mnemos_propose_skill'])
  const schedulePhrase = await discover({ query: '创建和管理定时任务' })
  assert.deepEqual(schedulePhrase.items.map(x => x.tool).sort(), ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'])
  assert.ok((await discover({ query: '查看维护清单' })).items.some(x => x.tool === 'mnemos_maintenance_list'))
  assert.ok((await discover({ query: '心跳' })).items.some(x => x.tool === 'mnemos_maintenance_list'))
  assert.ok(!(await discover({ query: '心跳' })).items.some(x => x.tool === 'mnemos_heartbeat'), '缓存里有但作用域没有注册，不得展示')

  const task = await discover({ query: '任务图' })
  assert.ok(task.items.some(x => x.tool === 'mnemos_task'))
  assert.ok(task.items.some(x => x.tool === 'mnemos_task_gate'))
  assert.ok(task.items.some(x => x.tool === 'mnemos_task_handoff'))
  for (const old of ['mnemos_task_open', 'mnemos_task_update', 'mnemos_task_cite', 'mnemos_task_done', 'mnemos_task_close']) {
    assert.ok(!task.items.some(x => x.tool === old), old)
  }
  const recall = await discover({ query: '降权' })
  assert.ok(recall.items.some(x => x.tool === 'mnemos_recall'))
  assert.ok(!recall.items.some(x => x.tool === 'mnemos_delete'))
  assert.ok(!recall.items.some(x => x.tool === 'mnemos_dormant'))
  const agent = await discover({ query: '派工' })
  assert.ok(agent.items.some(x => x.tool === 'mnemos_agent'))
  assert.ok(!agent.items.some(x => ['subagent', 'list_agents', 'list_subagent_models'].includes(x.tool)))
  const fork = await discover({ query: '从已有上下文分叉' })
  assert.deepEqual(fork.items.map(x => x.tool), ['subagent_fork'])
  assert.match(fork.items[0].purpose, /从已有上下文分叉/)
  assert.deepEqual((await discover({ query: '定时 删除' })).items.map(x => x.tool), ['schedule_edit'])
  assert.deepEqual((await discover({ query: '完全不存在的用途xyz' })).items, [])

  const all = await collectLookup(presentation, { action: 'discover' }, execA(agentA))
  const names = all.items.map(x => x.tool)
  assert.ok(names.includes('subagent_fork'))
  assert.ok(names.includes('schedule_create'))
  assert.ok(names.includes('mnemos_task'))
  assert.ok(names.includes('mnemos_agent'))
  for (const hidden of [...OLD_NAME_ALIASES, ...HOST_REPLACED_TOOLS]) assert.ok(!names.includes(hidden), hidden)

  // 作用域 B：schedule_edit 被限制不可见，schedule_create 的契约按 B 注册实时返回。
  const scoped = await discover({ query: '定时' }, execA(agentB))
  assert.deepEqual(scoped.items.map(x => x.tool), ['schedule_create', 'schedule_list', 'schedule_view'])
  const scopedTask = await discover({ query: '任务图' }, execA(agentB))
  assert.ok(scopedTask.items.some(x => x.tool === 'mnemos_task'))
  assert.ok(!scopedTask.items.some(x => x.tool === 'mnemos_task_gate'))
})

test('describe 返回当前作用域真实契约；缓存不越过受限作用域，也不执行工具', async () => {
  const { agentA, agentB, defsA, presentation, seenScopes } = setupScope()
  executed = 0
  const describedA = await presentation.lookup({ action: 'describe', tool: 'schedule_create' }, execA(agentA))
  assert.equal(describedA.ok, true)
  assert.deepEqual(Object.keys(describedA.result).sort(), ['description', 'name', 'output', 'parameters'])
  assert.equal(describedA.result.name, 'schedule_create')
  assert.equal(describedA.result.description, defsA.get('schedule_create').description)
  assert.deepEqual(describedA.result.parameters, defsA.get('schedule_create').parameters)
  assert.deepEqual(describedA.result.output, defsA.get('schedule_create').output.schema)
  describedA.result.parameters.properties.injected = { type: 'string' }
  assert.equal(defsA.get('schedule_create').parameters.properties.injected, undefined, '返回值必须是副本')

  const describedB = await presentation.lookup({ action: 'describe', tool: 'schedule_create' }, execA(agentB))
  assert.equal(describedB.ok, true)
  assert.equal(describedB.result.description, 'B scope schedule_create')
  assert.deepEqual(Object.keys(describedB.result.parameters.properties), ['bOnly'])

  // toolStep.agent 同样作为当前作用域。
  const viaStep = await presentation.lookup({ action: 'describe', tool: 'schedule_create' }, { toolStep: { agent: agentB } })
  assert.equal(viaStep.result.description, 'B scope schedule_create')
  const viaAgent = await presentation.lookup({ action: 'describe', tool: 'schedule_create' }, { agent: agentB, toolStep: { agent: agentA } })
  assert.equal(viaAgent.result.description, 'B scope schedule_create', 'exec.agent 优先于 toolStep.agent')

  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'schedule_edit' }, execA(agentB)), { ok: false, code: 'UNKNOWN_TOOL' })
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'mnemos_heartbeat' }, execA(agentA)), { ok: false, code: 'UNKNOWN_TOOL' })
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'no_such_tool' }, execA(agentA)), { ok: false, code: 'UNKNOWN_TOOL' })

  // 旧名/被替代宿主名不在主动索引里，但按名仍能拿到当前真实契约。
  for (const old of ['mnemos_delete', 'mnemos_dormant', 'mnemos_task_open', 'subagent', 'list_agents', 'list_subagent_models']) {
    const out = await presentation.lookup({ action: 'describe', tool: old }, execA(agentA))
    assert.equal(out.ok, true, old)
    assert.equal(out.result.name, old)
  }
  // 不在目录里的已注册工具仍可按名 describe。
  const other = await presentation.lookup({ action: 'describe', tool: 'other_tool' }, execA(agentA))
  assert.equal(other.ok, true)
  assert.ok(seenScopes.every(scope => scope === agentA || scope === agentB))
  assert.equal(executed, 0, 'lookup 不得调用任何 execute')
})

test('describe(query) 按命中限量分页返回完整契约，不一次拉回全部定时声明', async () => {
  const { agentA, presentation } = setupScope()
  const first = await presentation.lookup({ action: 'describe', query: '定时' }, execA(agentA))
  assert.equal(first.ok, true)
  assert.equal(first.items.length, 3)
  assert.equal(first.nextOffset, 3)
  const second = await presentation.lookup({ action: 'describe', query: '定时', offset: first.nextOffset }, execA(agentA))
  assert.equal(second.ok, true)
  assert.equal(second.items.length, 1)
  assert.equal(second.nextOffset, undefined)
  assert.deepEqual([...first.items, ...second.items].map(x => x.name).sort(), ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'])
  for (const contract of [...first.items, ...second.items]) {
    assert.ok(contract.parameters)
    assert.ok(contract.description)
  }
  assert.deepEqual((await presentation.lookup({ action: 'describe', query: '降权' }, execA(agentA))).items.map(x => x.name), ['mnemos_recall'])
  assert.deepEqual((await presentation.lookup({ action: 'describe', query: '完全不存在的用途xyz' }, execA(agentA))).items, [])
})

test('lookup 输入校验失败码与 setTools 初始化/替换', async () => {
  const { agentA, presentation, seenScopes } = setupScope()
  const exec = execA(agentA)
  assert.deepEqual(await presentation.lookup(null, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({}, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'nope' }, exec), { ok: false, code: 'INVALID_ACTION' })
  const noScope = { ok: false, code: 'NO_SCOPE', reason: '缺少当前作用域，拒绝读取全局工具视图' }
  for (const missing of [undefined, null, {}, { agent: null }, { toolStep: {} }]) {
    assert.deepEqual(await presentation.lookup({ action: 'discover' }, missing), noScope)
    assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'schedule_create' }, missing), noScope)
  }
  assert.ok(seenScopes.every(scope => scope !== undefined && scope !== null), '无作用域时不得读全局注册')
  for (const query of ['', '   ', 'x'.repeat(129)]) {
    assert.deepEqual(await presentation.lookup({ action: 'discover', query }, exec), { ok: false, code: 'INVALID_QUERY' })
    assert.deepEqual(await presentation.lookup({ action: 'describe', query }, exec), { ok: false, code: 'INVALID_QUERY' })
  }
  for (const offset of [-1, 1.5, '0']) {
    assert.deepEqual(await presentation.lookup({ action: 'discover', offset }, exec), { ok: false, code: 'INVALID_INPUT' })
    assert.deepEqual(await presentation.lookup({ action: 'describe', query: '定时', offset }, exec), { ok: false, code: 'INVALID_INPUT' })
  }
  assert.deepEqual(await presentation.lookup({ action: 'discover', service: 'x' }, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'describe' }, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'schedule_create', query: '定时' }, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'has space' }, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'x'.repeat(129) }, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'schedule_create', offset: 0 }, exec), { ok: false, code: 'INVALID_INPUT' })
  assert.equal((await presentation.lookup({ action: 'discover', query: '定时', tool: undefined }, exec)).ok, true)

  // 无 tools 服务：明确失败，不假装有契约。
  const bareHandlers = new Map()
  const bare = createToolPresentation({ ctx: { on(event, handler) { bareHandlers.set(event, handler) } } })
  assert.deepEqual(await bare.lookup({ action: 'discover' }, exec), { ok: false, code: 'TOOLS_UNAVAILABLE', reason: '当前作用域没有可用的工具注册表' })
  assert.deepEqual(await bare.lookup({ action: 'describe', tool: 'x' }, exec), { ok: false, code: 'TOOLS_UNAVAILABLE', reason: '当前作用域没有可用的工具注册表' })

  // 可选 setTools(defs) 初始化；再次 setTools 替换索引，但可见性仍实时查注册表。
  const ctx = { on() {}, tools: { getRegistration(name) { return name === 'custom_tool' ? makeDef('custom_tool', '自定义实验用途') : undefined } } }
  const seeded = createToolPresentation({ ctx, setTools: [makeDef('custom_tool', '自定义实验用途')] })
  const found = await seeded.lookup({ action: 'discover', query: '自定义实验' }, exec)
  assert.deepEqual(found.items.map(x => x.tool), ['custom_tool'])
  assert.throws(() => seeded.setTools('bad'), TypeError)
  seeded.setTools([])
  assert.deepEqual((await seeded.lookup({ action: 'discover', query: '自定义实验' }, exec)).items, [])
  const viaAlias = createToolPresentation({ ctx, tools: [makeDef('custom_tool', '自定义实验用途')] })
  assert.deepEqual((await viaAlias.lookup({ action: 'discover', query: '自定义实验' }, exec)).items.map(x => x.tool), ['custom_tool'])
})

test('组装钩子在网关/替代入口不可见、无注册表或无作用域时不过滤，避免工具不可找', async () => {
  const fixture = [
    'mnemos_service', 'mnemos_recall', 'mnemos_task', 'mnemos_agent',
    ...OLD_NAME_ALIASES, ...HOST_REPLACED_TOOLS, 'subagent_fork', 'schedule_create', 'mnemos_maintenance_list',
  ]
  const text = sdkFor(fixture)
  const makeHandler = (visibleNames, options = {}) => {
    const handlers = new Map()
    const ctx = {
      on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
      tools: { getRegistration(name) { return visibleNames.has(name) ? { name, description: 'd' } : undefined } },
    }
    createToolPresentation({ ctx, ...options })
    return handlers.get('system-prompt/assemble')
  }
  const run = async (handler, context) => {
    const assembly = { sections: [{ name: 'tools:sdk', order: 5000, text }], contexts: [], variables: {} }
    const result = await handler(assembly, context, async () => assembly)
    return result.sections[0].text
  }
  const all = new Set(fixture)
  const scope = { id: 'gating' }
  const hiddenHere = [...OLD_NAME_ALIASES, ...HOST_REPLACED_TOOLS, 'subagent_fork', 'schedule_create', 'mnemos_maintenance_list']

  let out = await run(makeHandler(all), { scope })
  for (const name of hiddenHere) assert.ok(!out.includes(heading(name)), name)
  for (const name of ['mnemos_service', 'mnemos_recall', 'mnemos_task', 'mnemos_agent']) assert.ok(out.includes(heading(name)), name)

  out = await run(makeHandler(new Set([...all].filter(name => name !== 'mnemos_service'))), { scope })
  assert.strictEqual(out, text, '网关不可见时一段都不裁剪')

  out = await run(makeHandler(new Set([...all].filter(name => name !== 'mnemos_task'))), { scope })
  for (const name of ['mnemos_task_open', 'mnemos_task_update', 'mnemos_task_cite', 'mnemos_task_done', 'mnemos_task_close']) assert.ok(out.includes(heading(name)), name)
  assert.ok(!out.includes(heading('schedule_create')))
  assert.ok(!out.includes(heading('subagent')))
  assert.ok(!out.includes(heading('mnemos_delete')))

  out = await run(makeHandler(new Set([...all].filter(name => name !== 'mnemos_agent'))), { scope })
  for (const name of HOST_REPLACED_TOOLS) assert.ok(out.includes(heading(name)), name)
  assert.ok(!out.includes(heading('mnemos_task_open')))
  assert.ok(!out.includes(heading('schedule_create')))

  out = await run(makeHandler(new Set([...all].filter(name => name !== 'mnemos_recall'))), { scope })
  for (const name of ['mnemos_dormant', 'mnemos_delete']) assert.ok(out.includes(heading(name)), name)
  assert.ok(!out.includes(heading('subagent')))
  assert.ok(!out.includes(heading('schedule_create')))

  assert.strictEqual(await run(makeHandler(all), {}), text, '无作用域不能默认裁剪')
  assert.strictEqual(await run(makeHandler(all), { toolStep: {} }), text)

  for (const tools of [undefined, {}]) {
    const handlers = new Map()
    const ctx = { on(event, handler) { handlers.set(event, handler) }, ...(tools === undefined ? {} : { tools }) }
    createToolPresentation({ ctx })
    assert.strictEqual(await run(handlers.get('system-prompt/assemble'), { scope }), text, '无 getRegistration 时不过滤')
  }

  let customHandler
  createToolPresentation({
    ctx: { on(event, handler) { customHandler = handler }, tools: { getRegistration() { return undefined } } },
    config: { hiddenTools: ['schedule_create'] },
  })
  assert.strictEqual(await run(customHandler, { scope }), text, '自定义名单在网关不可见时也不裁剪')

  const keepGateway = await run(makeHandler(all, { config: { hiddenTools: ['mnemos_service', 'schedule_create'] } }), { scope })
  assert.ok(keepGateway.includes(heading('mnemos_service')), '网关自身永不被裁掉')
  assert.ok(!keepGateway.includes(heading('schedule_create')))
})
