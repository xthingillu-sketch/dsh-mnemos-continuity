// DSH 0.4.0-rc.2: tools/execute receives the same execution as the body,
// with the scoped Cordis receiver as `this`. Never broadcast a policy query
// without that receiver: it would mix listeners from unrelated agents.
const installed = new WeakMap()
const probes = new WeakSet()
const facades = new Set(['mnemos_recall', 'mnemos_task', 'mnemos_agent', 'mnemos_propose_skill'])

export const isPolicyProbe = exec => probes.has(exec)

export function installToolPolicy(ctx, definitions) {
  if (typeof ctx?.on !== 'function') return
  let state = installed.get(ctx)
  if (!state) {
    const active = new WeakMap()
    ctx.on('tools/execute', async function (exec, next) {
      if (!facades.has(exec?.name) || !exec.agent || typeof this?.[Symbol.for('cordis.filter')] !== 'function') return next()
      active.set(exec, { carrier: this, agent: exec.agent, checks: [] })
      try { return await next() } finally { active.delete(exec) }
    })
    state = { active }
    installed.set(ctx, state)
  }
  // Pin the actual gated definitions, not the unwrapped source tools.
  if (definitions) state.owned = new Map(definitions.map(tool => [tool.name, tool.execute]))
}

function reject(name, code) {
  throw Object.assign(new Error(`${name}: ${code}`), { code })
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

// This is a policy consultation, not a nested tool dispatch. No implicit
// approval, alternate execution body, or second post-execute notification.
export async function authorizeOriginal({ ctx, tools, exec, definition, args }) {
  const state = installed.get(ctx)
  const scope = state?.active.get(exec)
  const { name, description, parameters, deferLoading } = definition
  const unavailable = () => reject(name, 'TOOL_POLICY_UNAVAILABLE')
  if (!scope || scope.agent !== exec.agent || typeof ctx.waterfall !== 'function') unavailable()
  if (name.startsWith('mnemos_') && state.owned && state.owned.get(name) !== definition.execute) unavailable()
  const execute = definition.execute
  const current = () => {
    if (exec.signal?.aborted) reject(name, 'TOOL_POLICY_CANCELLED')
    if (scope.agent !== exec.agent || scope !== state.active.get(exec)) unavailable()
    let visible
    try { visible = tools.getRegistration(name, scope.agent) } catch { unavailable() }
    if (visible !== definition || visible.execute !== execute || visible.name !== name) unavailable()
  }
  current()
  const original = Object.freeze({
    ...exec, token: Symbol(name), name, definition, arguments: freeze(structuredClone(args)),
    ...(exec.schema === undefined ? {} : { schema: freeze({
      name, description, parameters: structuredClone(parameters), ...(deferLoading === true ? { deferLoading } : {}),
    }) }),
  })
  probes.add(original)
  let gate
  try {
    gate = await ctx.waterfall(scope.carrier, 'tools/pre-execute', original, () => Promise.resolve({ kind: 'allow' }))
  } catch { unavailable() }
  if (gate?.kind === 'ask') reject(name, 'TOOL_APPROVAL_REQUIRED')
  if (gate?.kind === 'cancel') reject(name, 'TOOL_POLICY_CANCELLED')
  if (gate?.kind !== 'allow') reject(name, 'TOOL_POLICY_DENIED')
  current()
  const guards = () => {
    try { return tools.checkGuards(original) } catch { unavailable() }
  }
  const denial = guards()
  current()
  if (denial === undefined) scope.checks.push(() => {
    current()
    if (guards() !== undefined) reject(name, 'TOOL_POLICY_DENIED')
    current()
  })
  return { denial, original }
}

// A later asynchronous check may revoke a previously consulted registration.
export function recheckPolicies(ctx, exec) {
  const active = installed.get(ctx)?.active.get(exec)
  if (!active) reject(exec?.name, 'TOOL_POLICY_UNAVAILABLE')
  for (const check of active.checks) check()
}

// Native skill loads reach post-execute after the execute carrier was released.
// Retain only this invocation’s scoped receiver during the receipt check.
export function scopedSkillReceipt(ctx, listener) {
  return async function (exec, result, next) {
    if (exec?.name !== 'skill') return next()
    const active = installed.get(ctx)?.active
    if (!active || !exec.agent || typeof this?.[Symbol.for('cordis.filter')] !== 'function') return next()
    active.set(exec, { carrier: this, agent: exec.agent, checks: [] })
    try { return await listener(exec, result, next) } finally { active.delete(exec) }
  }
}
