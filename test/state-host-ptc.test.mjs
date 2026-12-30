import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHost, echoTool, textOf } from '../dev-lab/host-harness.mjs'
import { createToolPresentation, DEFAULT_HIDDEN_TOOLS } from '../src/tool-presentation.js'
import {
  DEFAULT_BASELINE_ROOT, applyMnemosPlugin, sdkSection, sdkNames, sectionSnapshot, splitSdk, tempDataDir,
} from './state-host-support.mjs'

const BASELINE_INDEX = path.join(DEFAULT_BASELINE_ROOT, 'src', 'index.js')
const baselineAvailable = fs.existsSync(BASELINE_INDEX)
const hidden = new Set(DEFAULT_HIDDEN_TOOLS)

function resultText(result) {
  return result.isError ? result.error.message : textOf(result.content)
}

test('1.8.3 baseline exposes full declarations; presentation hook hides only listed blocks and keeps bindings callable', { skip: baselineAvailable ? false : `baseline 1.8.3 source missing at ${BASELINE_INDEX}` }, async (t) => {
  const host = await createHost()
  const tmp = tempDataDir()
  t.after(async () => { await host.dispose(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) })
  const calls = []
  const fakeHostTools = [
    ['schedule_create', 'Create a scheduled task after explicit user authorization.'],
    ['plugin_manager', 'List, enable, install, remove plugins and bundles.'],
    ['subagent', 'Delegate a self-contained task to a fresh subagent.'],
    ['list_agents', 'List subagent names and status.'],
    ['mnemos_task', 'Task graph facade (resident).'],
    ['mnemos_agent', 'Agent delegation facade (resident).'],
    ['mnemos_keep', 'A resident mnemos tool used as an untouched control.'],
  ]
  for (const [name, description] of fakeHostTools) {
    host.registerTool(echoTool(name, { description, onCall: (args) => calls.push([name, args]) }))
  }
  await host.mountPtc()
  await applyMnemosPlugin(host, { indexPath: BASELINE_INDEX, dataFile: path.join(tmp, 'memory.json') })
  const { session } = await host.newSession('sess-host-ptc-baseline')
  const { agent } = await host.newAgent(session)
  const before = await host.assemble({ session, agent })
  const beforeSdk = sdkSection(before.assembly).text
  const beforeParsed = splitSdk(beforeSdk)
  const beforeNames = sdkNames(beforeSdk)
  assert.deepEqual(before.assembly.tools.map(tool => tool.name), ['run_code'])
  // Negative control: the old plugin's full declarations are resident before the hook.
  for (const name of ['mnemos_maintenance_list', 'mnemos_dormant', 'mnemos_delete', 'mnemos_task_open', 'mnemos_curate', 'mnemos_heartbeat']) {
    assert.ok(beforeNames.includes(name), `baseline SDK must declare ${name}`)
  }
  for (const name of ['schedule_create', 'plugin_manager', 'subagent', 'list_agents', 'mnemos_keep', 'mnemos_recall', 'mnemos_task', 'mnemos_agent', 'mnemos_task_gate', 'mnemos_task_handoff']) {
    assert.ok(beforeNames.includes(name), `baseline SDK must declare ${name}`)
  }
  assert.ok(beforeParsed.preamble.includes('Program-only SDK bindings:'))
  const baselineMaintenance = await host.runCode({
    agent, step: before.step, callId: 'baseline-maintenance',
    code: 'const r = await tools.mnemos_maintenance_list({}); inspect(r);',
  })
  assert.equal(baselineMaintenance.results[0].result.isError, false)
  assert.match(resultText(baselineMaintenance.results[0].result), /decay/)

  const presentation = createToolPresentation({ ctx: host.ctx, config: {} })
  assert.match(presentation.description, /discover/)
  assert.match(presentation.description, /describe/)
  const after = await host.assemble({ session, agent })
  const afterSdk = sdkSection(after.assembly).text
  const afterParsed = splitSdk(afterSdk)
  const afterNames = sdkNames(afterSdk)
  const afterByName = new Map(afterParsed.blocks.map(block => [block.name, block.raw]))
  const expectedHiddenHere = [
    'mnemos_maintenance_list', 'mnemos_dormant', 'mnemos_delete', 'mnemos_task_open', 'mnemos_curate',
    'mnemos_heartbeat', 'schedule_create', 'plugin_manager', 'subagent', 'list_agents',
  ]
  for (const name of expectedHiddenHere) {
    assert.equal(afterNames.includes(name), false, `${name} must leave the resident SDK`)
    assert.equal(afterSdk.includes('Available `run_code` tool `' + name + '`:'), false)
  }
  // Resident blocks are byte-identical; preamble and non-SDK sections are untouched.
  const residentBefore = beforeParsed.blocks.filter(block => !hidden.has(block.name))
  assert.ok(residentBefore.length > 0)
  for (const block of residentBefore) {
    assert.equal(afterByName.get(block.name), block.raw, `resident block ${block.name} must be byte-identical`)
  }
  assert.equal(afterParsed.preamble, beforeParsed.preamble)
  assert.ok(afterSdk.length < beforeSdk.length)
  assert.deepEqual(sectionSnapshot(after.assembly), sectionSnapshot(before.assembly))
  for (const section of before.assembly.sections) {
    if (section.name === 'tools:sdk') continue
    const same = after.assembly.sections.find(other => other.name === section.name)
    assert.equal(same.text, section.text, `section ${section.name} must not change`)
  }
  assert.deepEqual(after.assembly.tools, before.assembly.tools, 'tool declarations stay provider-owned')
  assert.deepEqual(after.assembly.tools.map(tool => tool.name), ['run_code'])

  // Hidden tools are still bound and callable through the real run_code path.
  const hiddenCall = await host.runCode({
    agent, step: after.step, callId: 'hidden-maintenance',
    code: 'const r = await tools.mnemos_maintenance_list({}); inspect(r);',
  })
  const hiddenResult = hiddenCall.results[0].result
  assert.equal(hiddenResult.isError, false, resultText(hiddenResult))
  assert.match(resultText(hiddenResult), /decay/)
  const scheduleCall = await host.runCode({
    agent, step: after.step, callId: 'hidden-schedule',
    code: "const r = await tools.schedule_create({ value: 'scheduled-ok' }); inspect(r);",
  })
  assert.equal(scheduleCall.results[0].result.isError, false, resultText(scheduleCall.results[0].result))
  assert.deepEqual(calls.at(-1), ['schedule_create', { value: 'scheduled-ok' }])

  // Gateway lookup: discover by purpose; describe returns the current scope's real contract, without executing.
  const discovered = await presentation.lookup({ action: 'discover', query: '维护' }, { agent })
  assert.equal(discovered.ok, true)
  assert.ok(discovered.items.some(item => item.tool === 'mnemos_maintenance_list'))
  const described = await presentation.lookup({ action: 'describe', tool: 'mnemos_maintenance_list' }, { agent })
  assert.equal(described.ok, true)
  const real = host.ctx.tools.getRegistration('mnemos_maintenance_list', agent)
  assert.equal(described.result.name, 'mnemos_maintenance_list')
  assert.equal(described.result.description, real.description)
  assert.deepEqual(described.result.parameters, real.parameters)
  assert.deepEqual(described.result.output, real.output.schema)
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'no_such_tool' }, { agent }), { ok: false, code: 'UNKNOWN_TOOL' })
  assert.deepEqual(await presentation.lookup({ action: 'describe' }, { agent }), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(await presentation.lookup({ action: 'run', tool: 'mnemos_maintenance_list' }, { agent }), { ok: false, code: 'INVALID_ACTION' })
  const noScope = { ok: false, code: 'NO_SCOPE', reason: '缺少当前作用域，拒绝读取全局工具视图' }
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'mnemos_maintenance_list' }, {}), noScope)
  assert.deepEqual(await presentation.lookup({ action: 'discover' }, undefined), noScope)
})

test('presentation follows the viewing scope: restricted agent loses the binding, SDK block, and describe contract', async (t) => {
  const host = await createHost()
  t.after(() => host.dispose())
  host.registerTool(echoTool('mnemos_keep', { description: 'Resident control tool.' }))
  host.registerTool(echoTool('mnemos_service', { description: 'Gateway index and manuals.' }))
  host.registerTool(echoTool('mnemos_remember', { description: 'Write or attach a memory.' }))
  await host.mountPtc()
  const presentation = createToolPresentation({ ctx: host.ctx, config: {} })
  const { session } = await host.newSession('sess-host-scope')
  const full = await host.newAgent(session, 'agent-full')
  const limited = await host.newAgent(session, 'agent-limited')
  const restrict = limited.agent.ctx.tools.restrict({ deny: ['mnemos_remember'] })
  const fullAssembly = await host.assemble({ session, agent: full.agent })
  const limitedAssembly = await host.assemble({ session, agent: limited.agent })
  assert.ok(sdkNames(sdkSection(fullAssembly.assembly).text).includes('mnemos_remember'))
  assert.equal(sdkNames(sdkSection(limitedAssembly.assembly).text).includes('mnemos_remember'), false)
  assert.ok(sdkNames(sdkSection(limitedAssembly.assembly).text).includes('mnemos_keep'))
  assert.equal((await presentation.lookup({ action: 'describe', tool: 'mnemos_remember' }, { agent: full.agent })).ok, true)
  assert.deepEqual(await presentation.lookup({ action: 'describe', tool: 'mnemos_remember' }, { agent: limited.agent }), { ok: false, code: 'UNKNOWN_TOOL' })
  const fullProgram = await host.runCode({ agent: full.agent, step: fullAssembly.step, callId: 'full-bind', code: "inspect(typeof tools.mnemos_remember);" })
  const limitedProgram = await host.runCode({ agent: limited.agent, step: limitedAssembly.step, callId: 'limited-bind', code: "inspect(typeof tools.mnemos_remember);" })
  assert.match(resultText(fullProgram.results[0].result), /function/)
  assert.match(resultText(limitedProgram.results[0].result), /undefined/)
  // And the restricted program call is refused, not silently executed.
  const refused = await host.runCode({ agent: limited.agent, step: limitedAssembly.step, callId: 'limited-call', code: "const r = await tools.mnemos_remember({ value: 'x' }); inspect(r);" })
  assert.equal(refused.results[0].result.isError, true)
  restrict()
})

test('unrecognized tools:sdk text is returned unchanged', async (t) => {
  const host = await createHost()
  t.after(() => host.dispose())
  host.registerTool(echoTool('mnemos_keep', { description: 'Resident control tool.' }))
  host.registerTool(echoTool('mnemos_service', { description: 'Gateway index and manuals.' }))
  await host.mountPtc()
  createToolPresentation({ ctx: host.ctx, config: {} })
  const odd = 'THIS IS NOT A CANONICAL tools:sdk SECTION'
  host.ctx.systemPrompt.section({
    name: 'tools:sdk',
    order: host.ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
    interpolate: false,
    text: odd,
  })
  const { session } = await host.newSession('sess-host-unparseable')
  const { agent } = await host.newAgent(session)
  const { assembly } = await host.assemble({ session, agent })
  assert.equal(sdkSection(assembly).text, odd)
})

test('gateway-aware filtering: no hit stays byte-identical; hidden aliases survive without their replacement; only the gateway block remains when all others are hidden', async (t) => {
  const host = await createHost()
  t.after(() => host.dispose())
  host.registerTool(echoTool('mnemos_keep', { description: 'Resident control tool.' }))
  host.registerTool(echoTool('mnemos_service', { description: 'Gateway index and manuals.' }))
  await host.mountPtc()
  const { session } = await host.newSession('sess-host-no-hit')
  const { agent } = await host.newAgent(session)
  const baseline = await host.assemble({ session, agent })
  const baselineSdk = sdkSection(baseline.assembly).text
  const noHit = createToolPresentation({ ctx: host.ctx, config: { hiddenTools: ['schedule_create', 'not_registered'] } })
  assert.ok(noHit.hiddenTools.includes('schedule_create'))
  const noHitAssembly = await host.assemble({ session, agent })
  assert.equal(sdkSection(noHitAssembly.assembly).text, baselineSdk, 'no hit must leave the SDK byte-identical')

  // Without mnemos_task, the old task_* aliases must remain resident even when listed as hidden.
  const hostOld = await createHost()
  t.after(() => hostOld.dispose())
  hostOld.registerTool(echoTool('mnemos_service', { description: 'Gateway index and manuals.' }))
  hostOld.registerTool(echoTool('mnemos_task_open', { description: 'Old task open alias.' }))
  hostOld.registerTool(echoTool('mnemos_keep', { description: 'Resident control tool.' }))
  await hostOld.mountPtc()
  createToolPresentation({ ctx: hostOld.ctx, config: { hiddenTools: ['mnemos_task_open', 'mnemos_keep'] } })
  const { session: sOld } = await hostOld.newSession('sess-host-alias-fallback')
  const { agent: aOld } = await hostOld.newAgent(sOld)
  const { assembly: oldAssembly } = await hostOld.assemble({ session: sOld, agent: aOld })
  const oldNames = sdkNames(sdkSection(oldAssembly).text)
  assert.ok(oldNames.includes('mnemos_task_open'), 'old task alias must stay when mnemos_task is not visible')
  assert.equal(oldNames.includes('mnemos_keep'), false, 'unrelated hidden tool is still filtered')

  // When every non-gateway tool is hidden, only the gateway block remains, byte-identical to the baseline block.
  const host2 = await createHost()
  t.after(() => host2.dispose())
  host2.registerTool(echoTool('mnemos_keep', { description: 'Resident control tool.' }))
  host2.registerTool(echoTool('mnemos_service', { description: 'Gateway index and manuals.' }))
  await host2.mountPtc()
  const { session: s2 } = await host2.newSession('sess-host-hide-all')
  const { agent: a2 } = await host2.newAgent(s2)
  const base2 = await host2.assemble({ session: s2, agent: a2 })
  const parsed2 = splitSdk(sdkSection(base2.assembly).text)
  const gateway = parsed2.blocks.find(block => block.name === 'mnemos_service')
  assert.ok(gateway)
  // mnemos_service is the gateway and can never be removed by the hook itself.
  const all = createToolPresentation({ ctx: host2.ctx, config: { hiddenTools: ['mnemos_service', 'mnemos_keep'] } })
  assert.deepEqual(all.hiddenTools, ['mnemos_service', 'mnemos_keep'])
  const after2 = await host2.assemble({ session: s2, agent: a2 })
  assert.equal(sdkSection(after2.assembly).text, parsed2.preamble + '\n\n' + gateway.raw)
})
