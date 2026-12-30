/**
 * 派工策略：宿主子代理接口门槛、模型路由授权与模型查询。
 *
 * 依据（本机安装的 DSH 0.4.0-rc.2 源码，2026-12-30 核对）：
 * - @deepseek-ai/dsh-subagent/src/index.ts:234-272,352-475
 *   startActivation 接收预留 childId（本地 continuable 专属）并返回 {childId,name,messageId,result,dispose}；
 *   provider.capabilities.agentOptions / depthLimit 是宿主自己拒绝不支持请求的门槛。
 * - @deepseek-ai/dsh-tool-subagent/src/model-selection.ts:126-175
 *   显式选模必须 provider+model 成对；设置启用时按 allowedRoutes() 核对，禁用/缺失时只允许父会话当前路由；
 *   defaultRoute() 在未给路由字段时代替父继承，并清空 effort（用模型默认）。
 * - @deepseek-ai/dsh-tool-subagent/src/list-models.ts:39-95
 *   模型查询按同一授权策略过滤，不引入更宽的目录。
 *
 * 这里不直接调用宿主工具；所有校验都复用宿主暴露的服务，缺服务/缺方法时明确拒绝，
 * 不退化成「忽略授权」或「只按父路由猜」。
 */

import { authorizeOriginal } from './tool-policy.js'

export class AgentError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'AgentError'
    this.code = code
  }
}

/** 安全地读取 Cordis 服务；ctx.get 可能缺失或抛错。 */
export function getService(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(name)
      if (viaGet !== undefined) return viaGet
    }
  } catch {}
  try { return ctx[name] } catch { return undefined }
}

export function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.id
  return typeof id === 'string' && id ? id : undefined
}

export function requireParentAgent(exec) {
  const parent = exec?.agent
  if (!parent) throw new AgentError('NO_PARENT_AGENT', 'mnemos_agent 需要调用代理（exec.agent 缺失）')
  if (!sessionIdOf(parent)) throw new AgentError('INVALID_ARGS', '调用代理缺少可用的 sessionId')
  return parent
}

/** 派工前确认调用方是当前存活的精确父代理（宿主 startActivation 同样会核对）。 */
export function assertLiveParent(ctx, parent) {
  const agents = getService(ctx, 'agents')
  if (!agents || typeof agents.get !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', '当前宿主缺少 agents.get 服务，无法确认存活父代理，拒绝派工')
  }
  const id = parent?.id ?? sessionIdOf(parent)
  if (agents.get(id) !== parent) {
    throw new AgentError('UNAUTHORIZED', '派工需要当前存活的精确父代理（exec.agent 与宿主注册表不一致）')
  }
}

export function requireSubagents(ctx, methods) {
  const subagents = getService(ctx, 'subagents')
  if (!subagents) throw new AgentError('HOST_UNSUPPORTED', '当前宿主没有 subagents 服务，无法安全派工')
  for (const method of methods) {
    if (typeof subagents[method] !== 'function') {
      throw new AgentError('HOST_UNSUPPORTED', `当前宿主 subagents 缺少 ${method}()，无法安全绑定与放行；拒绝派工`)
    }
  }
  return subagents
}

/**
 * 0.4.0-rc.2 的本地 continuable 派工契约用到的全部方法。
 * 缺其中任何一个都视为不能安全绑定预留 childId 的宿主版本，明确拒绝而不是退到旧路径。
 */
export const CREATE_HOST_METHODS = [
  'startActivation', 'sendMessage', 'getProvider', 'resolveMaxDepth', 'resolveName',
  'selectModel', 'namesOf', 'rootOf', 'listDescendants', 'capacityOf',
]

/**
 * startActivation 抛错时，只有这些 code 能证明「启动在发布前被拒绝，宿主已清理半成品」。
 * 依据：DSH 0.4.0-rc.2 @deepseek-ai/dsh-subagent/src/error.ts 的 SubagentErrorCode
 * 闭集与 README「Creation failures reject ... startup failures clean up partial resources」。
 * 特意不列入：CANCELLED / ABORTED / ACTIVATION_TEARDOWN_FAILED / PERSISTENCE_UNCONFIRMED /
 * DUPLICATE_CHILD / TIMEOUT / 未知 code —— 这些不能证明没有留下子代理或消息，超时后不得自动重发。
 * LLM 的校验类 code 只来自发布前 route/effort 校验，列入；其余 LLM 运行期错误不列入。
 */
export const DEFINITE_START_FAILURE_CODES = new Set([
  'UNSUPPORTED_CAPABILITY', 'DUPLICATE_PROVIDER', 'NO_PROVIDER', 'PROVIDER_CHANGED',
  'PRESET_UNAVAILABLE', 'PRESET_SELECTION_DISABLED', 'PRESET_NOT_ALLOWED',
  'MODEL_SELECTION_DISABLED', 'INVALID_MODEL_SELECTION_SETTINGS', 'MODEL_ROUTE_NOT_ALLOWED',
  'MODEL_UNAVAILABLE', 'LLM_PROVIDER_NOT_FOUND', 'MODEL_DOES_NOT_SUPPORT_IMAGES',
  'DEPTH_EXCEEDED', 'INVALID_DEPTH', 'INVALID_CWD', 'WORKING_DIRECTORY_UNAVAILABLE',
  'EXEC_HOSTS_UNAVAILABLE', 'EXEC_HOST_CWD_UNSUPPORTED', 'UNAUTHORIZED',
  'ACTIVATION_LIMIT_REACHED', 'ACTIVATION_CLOSING', 'DRAINING',
  'NOT_RESUMABLE', 'NOT_CONTINUABLE', 'CONTINUATION_UNAVAILABLE', 'PERSISTENCE_UNAVAILABLE',
  'INVALID_AGENT_NAME', 'DUPLICATE_AGENT_NAME', 'AGENT_NAME_NOT_FOUND',
  'SUBAGENT_CONTROL_QUERY_UNAVAILABLE', 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE',
  'SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE',
  'UNSUPPORTED_REASONING_EFFORT', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'NO_ADAPTER', 'INVALID_CONFIG',
])

/**
 * 组合入口不得绕过原生命令的可见性限制或守卫：
 * - ctx.tools.getRegistration(name, exec.agent) 会按当前作用域解析并让 restrict 隐藏的原生工具返回 undefined；
 * - 在原作用域核对 tools/pre-execute；需审批也拒绝，不代批。仅明确放行再核 checkGuards。
 * 任一环不可用或拒绝，都不能改走后端服务。
 * 依据：DSH 0.4.0-rc.2 @deepseek-ai/dsh-tools/src/index.ts:333-358,584-597。
 */
export async function assertNativeToolAllowed({ ctx, exec, name, args = {} }) {
  if (typeof name !== 'string' || !name) throw new AgentError('INVALID_ARGS', '原生工具名无效')
  const tools = getService(ctx, 'tools')
  if (!tools || typeof tools.getRegistration !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', `当前宿主缺少 tools.getRegistration()，无法核对原生工具 ${name} 是否被允许，拒绝绕过`)
  }
  let registration
  try { registration = tools.getRegistration(name, exec?.agent) } catch (error) {
    throw new AgentError(typeof error?.code === 'string' && error.code ? error.code : 'HOST_UNSUPPORTED',
      `无法核对原生工具 ${name} 的作用域注册：${error?.message || error}`)
  }
  if (registration === undefined || registration === null) {
    throw new AgentError('NATIVE_TOOL_RESTRICTED',
      `当前作用域没有可用的原生工具 ${name}（被 restrict 或未装载）；mnemos_agent 不能绕过该限制`)
  }
  if (typeof tools.checkGuards !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', `当前宿主缺少 tools.checkGuards()，无法核对原生工具 ${name} 的守卫，拒绝绕过`)
  }
  const { denial } = await authorizeOriginal({ ctx, tools, exec, definition: registration, args })
  if (denial !== undefined) {
    const reason = typeof denial === 'string' ? denial : denial?.reason
    throw new AgentError('NATIVE_TOOL_GUARDED',
      `原生工具 ${name} 被守卫拒绝（${reason || 'denied'}）；mnemos_agent 不能绕过该限制`)
  }
  return registration
}

/** 解析本地可复用子代理后端（默认 spawn）并核对深度/能力。 */
export function resolveBackend(ctx, { providerName = 'spawn' } = {}) {
  if (typeof providerName !== 'string' || !providerName) throw new AgentError('INVALID_ARGS', '子代理后端名无效')
  const subagents = requireSubagents(ctx, CREATE_HOST_METHODS)
  const provider = subagents.getProvider(providerName)
  if (!provider) throw new AgentError('SUBAGENT_PROVIDER_UNAVAILABLE', `子代理后端 "${providerName}" 未注册，拒绝派工`)
  if (provider.continuable !== true) {
    throw new AgentError('SUBAGENT_PROVIDER_UNSUPPORTED', `子代理后端 "${providerName}" 不是可续聊的本地后端，无法绑定并保留 childId`)
  }
  if (provider.capabilities?.depthLimit !== true) {
    throw new AgentError('UNSUPPORTED_CAPABILITY', `子代理后端 "${providerName}" 不支持 depthLimit；拒绝省略宿主深度限制`)
  }
  let maxDepth
  try { maxDepth = subagents.resolveMaxDepth() } catch (error) {
    throw new AgentError('DEPTH_POLICY_UNAVAILABLE', `无法读取宿主委派深度限制：${error?.message || error}`)
  }
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new AgentError('DEPTH_POLICY_UNAVAILABLE', '宿主没有可用的数值委派深度限制，拒绝派工')
  }
  return { subagents, provider, maxDepth }
}

const hasText = (value) => value !== undefined && value !== ''

/** 归一化模型字段：空串按宿主的 hasText 语义视为未给；provider/model 必须成对。 */
export function normalizeModelRequest(args = {}) {
  const take = (value, name) => {
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string') throw new AgentError('INVALID_ARGS', `${name} 必须是字符串`)
    return value === '' ? undefined : value
  }
  const provider = take(args.provider, 'provider')
  const model = take(args.model, 'model')
  const reasoningEffort = take(args.reasoning_effort, 'reasoning_effort')
  const explicit = hasText(provider) || hasText(model) || hasText(reasoningEffort)
  if (hasText(provider) !== hasText(model)) {
    throw new AgentError('INVALID_ARGS', '子代理 LLM provider 与 model 必须同时提供')
  }
  if (hasText(reasoningEffort) && !hasText(provider)) {
    throw new AgentError('INVALID_ARGS', 'reasoning_effort 需要同时提供 provider 与 model')
  }
  return { provider, model, reasoning_effort: reasoningEffort, explicit }
}

function getSelectionService(ctx) {
  const service = getService(ctx, 'subagentModelSelection')
  if (service === undefined || service === null) return undefined
  if (typeof service.allowedRoutes !== 'function' || typeof service.defaultRoute !== 'function') {
    throw new AgentError('HOST_UNSUPPORTED', '宿主 subagentModelSelection 服务缺少 allowedRoutes/defaultRoute，无法核对授权，拒绝选模')
  }
  return service
}

export function assertAllowedRoute(policy, parentSelection, route) {
  const allowed = policy === undefined
    ? route.provider === parentSelection?.provider && route.model === parentSelection?.model
    : Array.isArray(policy.routes) && policy.routes.some(item => item.provider === route.provider && item.model === route.model)
  if (!allowed) {
    const why = policy === undefined && parentSelection === undefined
      ? '父会话没有当前 provider/model，且宿主未启用子代理模型选择'
      : '当前宿主的子代理模型选择设置不允许该路由'
    throw new AgentError('MODEL_ROUTE_NOT_ALLOWED',
      `child LLM route "${route.provider}/${route.model}" 不被允许（${why}）。用 mnemos_agent action=models 查可用路由。`)
  }
}

function readAllowedRoutes(selectionService) {
  if (!selectionService) return undefined
  const routes = selectionService.allowedRoutes()
  if (routes === undefined) return undefined
  if (!Array.isArray(routes)) throw new AgentError('INVALID_MODEL_SELECTION_SETTINGS', '宿主 allowedRoutes() 返回值不是数组')
  return routes
}

/**
 * 计算子代理的 agentOptions，并在任何绑定之前完成路由/思考强度预检。
 * 返回的 agentOptions 可能为 undefined（继承父模型设置）。
 */
export async function resolveChildModelOptions({ ctx, parent, provider, request, signal }) {
  const selectionService = getSelectionService(ctx)
  let agentOptions
  if (request.explicit) {
    if (!hasText(request.provider) || !hasText(request.model)) {
      throw new AgentError('INVALID_ARGS', '子代理 LLM provider 与 model 必须同时提供；reasoning_effort 需要两者')
    }
    const routes = readAllowedRoutes(selectionService)
    const policy = routes === undefined ? undefined : { routes }
    const parentSelection = parent.model?.current?.()
    assertAllowedRoute(policy, parentSelection, { provider: request.provider, model: request.model })
    agentOptions = {
      ...(provider.agentRouteDefaults ?? {}),
      provider: request.provider,
      model: request.model,
      reasoningEffort: request.reasoning_effort,
    }
  } else {
    const base = provider.agentRouteDefaults
    const settingsDefault = !base && selectionService
      ? selectionService.defaultRoute()
      : undefined
    if (base && base.provider && base.model) agentOptions = { ...base }
    else if (settingsDefault && settingsDefault.provider && settingsDefault.model) {
      // 与宿主工具一致：defaultModel 没有 effort 时清空继承的 effort，使用模型默认。
      agentOptions = { provider: settingsDefault.provider, model: settingsDefault.model, reasoningEffort: undefined }
    }
  }
  if (agentOptions !== undefined) {
    if (provider.capabilities?.agentOptions !== true) {
      throw new AgentError('UNSUPPORTED_CAPABILITY', '子代理后端不支持 agentOptions，无法传递模型供应商/思考强度')
    }
    const llm = getService(ctx, 'llm')
    if (!llm || typeof llm.resolveCallConfig !== 'function') {
      throw new AgentError('LLM_UNAVAILABLE', '当前宿主缺少 llm.resolveCallConfig，无法在放行前校验模型路由与思考强度')
    }
    const config = { provider: agentOptions.provider, model: agentOptions.model }
    if (agentOptions.reasoningEffort !== undefined) config.reasoningEffort = agentOptions.reasoningEffort
    await llm.resolveCallConfig(config, signal)
  }
  return { agentOptions }
}

/**
 * 模型查询（对应宿主 list_subagent_models 的授权语义）。
 * 无 provider：列出当前策略允许的供应商；有 provider：列允许的模型；provider+model：查思考强度。
 */
export async function queryModels({ ctx, parent, provider: providerArg, model: modelArg, signal }) {
  const llm = getService(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function' || typeof llm.resolveModelInfo !== 'function') {
    throw new AgentError('LLM_UNAVAILABLE', '当前宿主缺少 llm 模型查询服务')
  }
  const selectionService = getSelectionService(ctx)
  const routes = readAllowedRoutes(selectionService)
  const policy = routes === undefined ? undefined : { routes }
  const parentSelection = parent.model?.current?.()
  if (modelArg !== undefined && providerArg === undefined) {
    throw new AgentError('INVALID_ARGS', 'model 查询需要同时提供 provider')
  }
  let allowedRoutes
  if (policy !== undefined) {
    allowedRoutes = policy.routes
  } else {
    if (!parentSelection || !parentSelection.provider || !parentSelection.model) {
      throw new AgentError('LLM_UNAVAILABLE', '无法发现子代理模型路由：父会话没有当前 provider/model')
    }
    if (providerArg !== undefined && providerArg !== parentSelection.provider) {
      throw new AgentError('MODEL_ROUTE_NOT_ALLOWED', `provider "${providerArg}" 不在当前允许的子代理路由中`)
    }
    if (providerArg !== undefined && modelArg !== undefined && modelArg !== parentSelection.model) {
      throw new AgentError('MODEL_ROUTE_NOT_ALLOWED', `模型 "${providerArg}/${modelArg}" 不在当前允许的子代理路由中`)
    }
    allowedRoutes = [{ provider: parentSelection.provider, model: parentSelection.model }]
  }
  const providers = llm.listProviders()
  if (!Array.isArray(providers)) throw new AgentError('LLM_UNAVAILABLE', 'llm.listProviders() 返回值不是数组')
  if (providerArg === undefined) {
    const items = providers
      .filter(p => allowedRoutes.some(route => route.provider === p.id))
      .map(p => ({ id: p.id, name: p.name }))
    return { ok: true, action: 'models', providers: items }
  }
  const allowedForProvider = allowedRoutes.filter(route => route.provider === providerArg)
  if (allowedForProvider.length === 0) {
    throw new AgentError('MODEL_ROUTE_NOT_ALLOWED', `provider "${providerArg}" 不在当前允许的子代理路由中`)
  }
  const registered = providers.find(p => p.id === providerArg)
  if (!registered) {
    const available = providers.filter(p => allowedRoutes.some(route => route.provider === p.id)).map(p => p.id).join(', ') || '(none)'
    throw new AgentError('LLM_PROVIDER_NOT_FOUND', `LLM provider "${providerArg}" 未注册；可用：${available}`)
  }
  if (modelArg === undefined) {
    let models
    if (policy === undefined) {
      // 选择设置未启用：只展示父会话当前模型（宿主 list-models.ts 同款语义）。
      const info = await llm.resolveModelInfo(providerArg, parentSelection.model, signal)
      models = [info]
    } else {
      models = (await llm.listModels(providerArg)).filter(model => allowedForProvider.some(route => route.model === model.id))
    }
    return {
      ok: true, action: 'models', provider: providerArg,
      models: models.map(model => ({
        id: model.id, name: model.name, ...(model.description === undefined ? {} : { description: model.description }),
      })),
    }
  }
  if (!allowedForProvider.some(route => route.model === modelArg)) {
    throw new AgentError('MODEL_ROUTE_NOT_ALLOWED', `模型路由 "${providerArg}/${modelArg}" 不在当前允许的子代理路由中`)
  }
  const info = await llm.resolveModelInfo(providerArg, modelArg, signal)
  const efforts = (info.reasoning?.efforts ?? []).map(effort => ({
    id: effort.id, name: effort.name,
    ...(effort.description === undefined ? {} : { description: effort.description }),
    ...(info.reasoning?.defaultEffort === effort.id ? { default: true } : {}),
  }))
  return {
    ok: true, action: 'models', provider: providerArg,
    modelInfo: {
      id: info.id, name: info.name,
      ...(info.description === undefined ? {} : { description: info.description }),
      ...(efforts.length ? { efforts } : {}),
    },
  }
}
