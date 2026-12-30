/**
 * Offline host harness for Mnemos 1.9 lab tests.
 *
 * Boots the installed DSH 0.4.0-rc.2 packages (read-only extracted from app.asar by
 * materialize-host.mjs) under the real Cordis container:
 *   dsh-session-data-persisted -> dsh-session-projection -> dsh-session-store
 *   -> dsh-system-prompt -> dsh-tools -> dsh-tool-registry-ptc
 * The only substitutes are:
 *   - `workingDirectory`: a fixed isolated directory stub (run_code requires it);
 *   - `ptcRuntime`: an in-process JS evaluator that exercises the real run_code
 *     definition, outer tool batch, and nested tool pipeline but does NOT spawn the
 *     real dsh-ptc-runtime-node child process or enforce its sandbox.
 */
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { materialize } from './materialize-host.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DEV_LAB = HERE
export const PROJECT = path.dirname(HERE)

export async function createHost({ workdir = DEV_LAB } = {}) {
  materialize()
  const hostBase = path.join(HERE, 'host')
  const req = createRequire(path.join(hostBase, 'package.json'))
  const load = (name) => import(pathToFileURL(req.resolve(name)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { createScope } = await load('@deepseek-ai/dsh-scope')
  const SystemPrompt = (await load('@deepseek-ai/dsh-system-prompt')).default
  const ToolsService = (await load('@deepseek-ai/dsh-tools')).default
  const { ToolStep } = await load('@deepseek-ai/dsh-tools/pipeline')
  const PersistedSessionDataService = (await load('@deepseek-ai/dsh-session-data-persisted')).default
  const SessionProjectionRegistry = (await load('@deepseek-ai/dsh-session-projection')).default
  const SessionStore = (await load('@deepseek-ai/dsh-session-store')).default
  const { buildSessionHeader } = await load('@deepseek-ai/dsh-session')
  const llm = await load('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  for (const plugin of [PersistedSessionDataService, SessionProjectionRegistry, SessionStore, SystemPrompt, ToolsService]) {
    await ctx.plugin(plugin)
  }
  ctx.provide('workingDirectory', {
    ensure: async () => workdir,
    defaultDirectory: workdir,
  })
  // A real injecting plugin context supplies the dependency API that per-agent scopes inherit.
  let loopCtx
  await ctx.plugin({
    name: 'lab-agent-scope-base',
    inject: ['tools', 'systemPrompt', 'sessions', 'sessionData'],
    apply(child) { loopCtx = child },
  })
  const sessions = []
  const scopes = []
  const tools = []
  async function newSession(id, { cwd = workdir } = {}) {
    const data = await ctx.sessionData.create(buildSessionHeader(id, { cwd }))
    const session = ctx.sessions.prepare(data, { mode: 'create' })
    await data.flush()
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    const holder = { session, data, detach, disposed: false }
    sessions.push(holder)
    return holder
  }
  async function newAgent(session, id = 'agent-1') {
    const agent = { id, session }
    const scope = createScope(loopCtx, agent)
    scopes.push(scope)
    agent.ctx = scope.ctx
    return { agent, scope }
  }
  function registerTool(def) {
    const dispose = ctx.tools.register(def)
    tools.push(dispose)
    return dispose
  }
  function makeRuntime(options = {}) {
    return new InProcessPtcRuntime({ cwd: workdir, ...options })
  }
  async function mountPtc(runtime = makeRuntime()) {
    // A plain provided service is enough for ctx.get('ptcRuntime') and plugin inject.
    if (ctx.get('ptcRuntime') === undefined) ctx.provide('ptcRuntime', runtime)
    const ptcModule = await load('@deepseek-ai/dsh-tool-registry-ptc')
    await ctx.plugin(ptcModule, {})
    return { runtime, module: ptcModule }
  }
  async function assemble({ session, agent, toolStep } = {}) {
    const step = toolStep ?? (agent ? ToolStep.capture(ctx.tools, agent) : undefined)
    const assembly = await ctx.systemPrompt.assemble({ session, scope: agent, toolStep: step })
    return { assembly, step }
  }
  function stepFor(agent) { return ToolStep.capture(ctx.tools, agent) }
  async function runCode({ agent, step, code, description = 'Probe run_code', callId = 'call-1', log }) {
    const input = {
      calls: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: JSON.stringify({ code, description }) }],
      signal: new AbortController().signal,
      agent,
      ...(step ? { toolStep: step } : {}),
      ...(log ? { log } : {}),
    }
    return ctx.tools.execute(input)
  }
  async function dispose() {
    for (const disposeTool of tools.splice(0)) { try { disposeTool() } catch {} }
    for (const holder of sessions.splice(0)) { if (!holder.disposed) { holder.disposed = true; try { holder.detach() } catch {} } }
    for (const scope of scopes.splice(0)) { try { await scope.dispose() } catch {} }
    await ctx.fiber.dispose()
  }
  return {
    ctx, load, llm, workdir,
    newSession, newAgent, registerTool, makeRuntime, mountPtc, assemble, stepFor, runCode, dispose,
    async createTool(definition) { registerTool(definition); return definition },
  }
}

/** Minimal in-process substitute for the Node PTC runtime (JS programs only, no TS). */
export class InProcessPtcRuntime {
  constructor({ cwd, maxOutputChars = 100_000 } = {}) {
    this.cwd = cwd
    this.maxOutputChars = maxOutputChars
    this.calls = []
  }
  get language() { return 'typescript' }
  get isolation() { return 'in-process-test' }
  get programFormat() { return 'function-body' }
  get retainsState() { return false }
  get executionInstructions() { return '' }
  get sandboxMode() { return undefined }
  get timeout() { return undefined }
  resolve(request) {
    return { ...request, cwd: request.cwd ?? this.cwd, timeoutMs: request.timeoutMs ?? null }
  }
  async run(spec) {
    this.calls.push(spec)
    const output = []
    const inspectValue = (...values) => {
      const text = values.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')
      output.push({ type: 'text', text: text + '\n' })
    }
    const consoleFake = { log: inspectValue, info: inspectValue, warn: inspectValue, error: inspectValue }
    const names = spec.bindings.map(b => b.global)
    const args = spec.bindings.map(b => b.functions)
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    try {
      const fn = new AsyncFunction(...names, 'inspect', 'console', 'return (async () => {' + spec.program + '})()')
      const value = await fn(...args, inspectValue, consoleFake)
      return { output, ...(spec.discardCompletion ? {} : { value: value === undefined ? null : value }) }
    } catch (error) {
      return { output, error: { kind: 'exception', message: String(error?.stack ?? error) } }
    }
  }
  async release() {}
}

/** Build a plain host ToolDefinition with a tiny JSON Schema and echo output. */
export function echoTool(name, { description = name, guidance, onCall } = {}) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, name: { type: 'string' }, value: { type: 'string' } },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    ...(guidance ? { guidance } : {}),
    async execute(args, exec) {
      if (onCall) onCall(args, exec)
      return { ok: true, name, ...(typeof args?.value === 'string' ? { value: args.value } : {}) }
    },
  }
}

/** Content blocks -> plain text. */
export function textOf(blocks) {
  return (blocks ?? []).filter(b => b.type === 'text').map(b => b.text).join('')
}