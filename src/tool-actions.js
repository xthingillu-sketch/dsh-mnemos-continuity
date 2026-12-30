// Facades change how actions are found, not where data or actor identity live.
// Keep the original definitions (including their renderers) as the sole implementation.
import { assertActionInput } from './tool-output.js'
import { authorizeOriginal, recheckPolicies } from './tool-policy.js'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const text = s => typeof s === 'string' && s.length > 0 && s.trim() === s
const fail = (op, code) => { throw new Error(`${op}: ${code}`) }

async function checkOriginal(ctx, tool, args, exec) {
  // A caller who can search must not automatically gain the old write tools.
  const api = ctx.tools
  if (!text(exec?.agent?.session?.id) || typeof api.getRegistration !== 'function' || typeof api.checkGuards !== 'function') fail(tool.name, 'UNAVAILABLE')
  const visible = api.getRegistration(tool.name, exec.agent)
  if (!visible || visible.execute !== tool.execute) fail(tool.name, 'UNAVAILABLE')
  const { denial, original } = await authorizeOriginal({ ctx, tools: api, exec, definition: visible, args })
  if (denial !== undefined) fail(tool.name, 'DENIED')
  return original
}

// Keep the exact schema structure; original field-level tutorials are available
// from describe(tool) and the action-specific help pages. The combined declaration
// needs only the action-specific fields not obvious from the typed signature.
function taskField(spec, key) {
  if (['abandoned','checkpointOf','memoryId','ids','handoffId','workerSessionId','childGraphId'].includes(key)) return spec
  const { description, ...shape } = spec
  if (spec.items) shape.items = taskField(spec.items)
  if (spec.properties) shape.properties = Object.fromEntries(Object.entries(spec.properties).map(([k, v]) => [k, taskField(v, k)]))
  return shape
}

function actions(ctx, name, description, routes, search = false) {
  // DSH requires an object root. Derive the flat SDK signature from the branches,
  // then check the narrower branch (including required fields) before dispatch.
  const actionNames = Object.keys(routes)
  const properties = { action: { type: 'string', enum: actionNames } }
  for (const tool of Object.values(routes)) {
    for (const [key, spec] of Object.entries(tool.parameters.properties)) properties[key] ??= search ? spec : taskField(spec, key)
  }
  if (search) properties.confirmDelete = { type: 'string', description: '仅 delete：核对授权与依赖后再次填写同一 UUID。' }
  const schema = { oneOf: Object.entries(routes).map(([action, tool]) => {
    const spec = tool.output.schema
    return search ? spec : { ...spec, required: ['action', ...spec.required],
      properties: { action: { type: 'string', const: action }, ...spec.properties } }
  }) }
  return {
    name, description, timeoutMs: Math.max(...Object.values(routes).map(t => t.timeoutMs)),
    parameters: { type: 'object', additionalProperties: false, required: search ? [] : ['action'], properties },
    output: { schema, render(input, value) {
      const { action = 'search', ...args } = input
      return routes[action].output.render(args, value)
    } },
    async execute(input, exec) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail(name, 'INVALID_INPUT')
      const { action = search ? 'search' : undefined, ...args } = input
      if (typeof action !== 'string' || !Object.hasOwn(routes, action)) fail(name, 'INVALID_ACTION')
      const tool = routes[action]
      if (action === 'delete') {
        if (!text(args.id) || !uuid.test(args.id) || args.confirmDelete !== args.id) fail(tool.name, 'CONFIRM_DELETE_UUID')
        delete args.confirmDelete
      }
      if (action === 'dormant' && (!Array.isArray(args.ids) || !args.ids.length || !args.ids.every(text))) fail(tool.name, 'INVALID_IDS')
      assertActionInput(tool.name, tool.parameters, args)
      const original = action === 'search' ? exec : await checkOriginal(ctx, tool, args, exec)
      if (action !== 'search') recheckPolicies(ctx, exec)
      const value = await tool.execute(action === 'search' ? args : original.arguments, original)
      return search ? value : { action, ...value }
    },
  }
}

// These are plugin-owned operations, not a proxy for arbitrary host tools.
export function integrateActions(ctx, tools) {
  const byName = new Map(tools.map(t => [t.name, t]))
  const recall = byName.get('mnemos_recall')
  const merged = actions(ctx, recall.name,
    '默认 search 返回摘要数组，mode=session 优先本窗。dormant 用 ids，仅当前会话降权，unmark:true 撤销。delete 真删不可恢复，须明确授权、核对依赖，id 与 confirmDelete 同一 UUID。操作不可混传。',
    { search: recall, dormant: byName.get('mnemos_dormant'), delete: byName.get('mnemos_delete') }, true)
  tools[tools.indexOf(recall)] = merged
  tools.push(actions(ctx, 'mnemos_task',
    '任务图：open(goal)；其余传 taskId。update(assign,status) 绑定或签收；done(text) 记里程碑；cite(ids) 登记依赖；close(conclusion) 核 missing、blockedGates。交接与评审入口独立。',
    Object.fromEntries(['open', 'update', 'done', 'cite', 'close'].map(op => [op, byName.get(`mnemos_task_${op}`)]))))
}
