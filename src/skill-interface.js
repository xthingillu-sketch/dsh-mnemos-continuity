/**
 * Mnemos 技能体工具接口（mnemos_skill）。
 *
 * 只负责三件事：
 * 1. 用宿主支持的 JSON Schema 子集声明参数（对象根，action 分支在 execute 内复核）；
 * 2. 按 action 校验必填字段、类型、枚举与 opId，非法输入返回结构化失败，不调用 run；
 * 3. 把 run（由 index.js / 集成层注入）返回的完整回执原样无截断地渲染出来。
 *
 * 读写策略、外部来源同意、权限门、存储与评审语义全部由 run（skillAction）负责；
 * 本文件不接触文件系统、不访问记忆库、不导入宿主私有模块。
 */

export const SKILL_TOOL_NAME = 'mnemos_skill'

export const SKILL_ACTIONS = Object.freeze(['save', 'list', 'open', 'feedback', 'retire', 'delivery', 'diff'])

const MAX_OP_ID = 128
const NON_TOKEN = /[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u

const string = (description) => ({ type: 'string', description })
const integer = (description) => ({ type: 'integer', description })
const number = (description) => ({ type: 'number', description })
const boolean = (description) => ({ type: 'boolean', description })
// 父版本号是普通可选整数；首版父为 null 时由项目统一出口 normalizeToolValue 省略。
const parentInteger = () => integer('父版本号（正整数；首版由项目规范化省略）')

const versionSummary = {
  type: 'object',
  additionalProperties: true,
  required: ['version', 'status'],
  properties: {
    version: integer('正整数版本号'),
    status: string('版本状态（pending/formal/rejected/retired 等）'),
    description: string('本版描述'),
    reason: string('未通过、作废或修订原因'),
    origin: string('来源（如 single-event/external-rewrite/legacy）'),
    createdAt: number('创建时间（毫秒时间戳）'),
    parent: parentInteger(),
    why: string('本版为什么这样做'),
    evidence: string('本版证据（纯文本）'),
    body: string('本版正文（仅在返回正文时出现）'),
    delivery: string('技能级投递'),
    name: string('技能稳定名'),
    legacy: boolean('是否由旧目录懒导入'),
  },
}

const skillSummary = {
  type: 'object',
  additionalProperties: true,
  required: ['name', 'delivery', 'versions'],
  properties: {
    name: string('技能稳定名'),
    delivery: string('技能级投递：reference 或 catalog'),
    versions: { type: 'array', items: versionSummary, description: '版本摘要数组' },
    description: string('技能描述'),
    status: string('技能当前状态'),
    latestVersion: integer('最新版本号'),
    origin: string('来源'),
  },
}

const sideSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    version: integer('版本号'),
    status: string('状态'),
    description: string('描述'),
    body: string('正文'),
    reason: string('原因'),
    evidence: string('证据'),
    why: string('缘由'),
    parent: parentInteger(),
    origin: string('来源'),
    createdAt: number('时间'),
    delivery: string('投递'),
  },
}

/** 工具返回值声明；root 为对象且 open，避免运行层新增诊断字段时被宿主误杀。 */
export const SKILL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  required: ['ok'],
  properties: {
    ok: boolean('是否成功'),
    code: string('错误或结果代码'),
    reason: string('错误或结果说明'),
    action: string('操作名'),
    id: string('技能地址或记录 ID'),
    name: string('技能稳定名'),
    version: integer('版本号'),
    otherVersion: integer('另一版本号（diff 右版）'),
    status: string('状态'),
    usageId: string('使用记录 ID'),
    feedbackId: string('反馈记录 ID'),
    purpose: string('open 用途：use 或 inspect'),
    origin: string('来源'),
    delivery: string('投递：reference 或 catalog'),
    description: string('描述'),
    body: string('完整正文（不截断）'),
    evidence: string('完整证据（不截断）'),
    why: string('缘由'),
    parent: parentInteger(),
    createdAt: number('创建时间（毫秒时间戳）'),
    opId: string('写操作号'),
    taskId: string('所属任务号'),
    items: { type: 'array', items: skillSummary, description: '技能摘要数组' },
    rows: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '兼容 rows 的结果数组（对象项）' },
    versions: { type: 'array', items: versionSummary, description: '版本摘要数组' },
    changes: {
      type: 'object',
      additionalProperties: true,
      description: '左右版本字段对象',
      properties: {
        left: sideSchema,
        right: sideSchema,
        leftVersion: integer('左版版本号'),
        rightVersion: integer('右版版本号'),
      },
    },
    total: integer('匹配总数'),
    nextOffset: integer('下一页偏移'),
    hasMore: boolean('是否还有下一页'),
  },
}

export const SKILL_TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [...SKILL_ACTIONS],
      description: 'save 保存/修订待审版本；list 列技能与版本摘要；open 按 id 或 name(+version) 读取；feedback 按 usageId 留评价；retire 作废指定版本；delivery 设置技能级投递；diff 比较两版。',
    },
    name: string('技能稳定名（各版本共用）。save/retire/delivery/diff 必填；open 与 id 二选一。'),
    version: integer('正整数版本号。retire/diff 必填（diff 为左版）；open 可配 name。不自动选最新。'),
    parent: integer('正整数父版本号。修订已有技能时必填，指明从哪一版派生；新技能不传。'),
    description: string('本版描述；save 必填。'),
    body: string('技能正文完整内容；save 必填，接口不截断。'),
    why: string('可选：本版为什么这样做/变更缘由（纯文本）。'),
    evidence: string('本版证据（纯文本）；save 必填。'),
    origin: {
      type: 'string',
      enum: ['single-event', 'external-rewrite'],
      description: '来源：single-event 单次事件，或 external-rewrite 外部改写。外部来源由 skillAction 按原提案暂存待用户确认，接口不直接创建。',
    },
    id: string('技能地址/ID（如 skill:name 或 skill:name@N）；open 与 name 二选一。'),
    usageId: string('feedback 必填：实际使用技能时返回的 usageId；评价只归因于所指版本。'),
    text: string('feedback 必填：使用反馈正文。'),
    reason: string('retire 必填：作废原因（保留可查）。'),
    delivery: {
      type: 'string',
      enum: ['reference', 'catalog'],
      description: '技能级投递：reference 仅引用（默认）或 catalog 可发现但不自动替选；delivery 动作必填，save 可带初始值。',
    },
    opId: string('写操作唯一操作号（1–128 字符，无空白）；save/feedback/retire/delivery 必填，重试沿用原号与完整参数。'),
    otherVersion: integer('diff 必填：与 version 比较的另一正整数版本号（右版）。'),
    purpose: {
      type: 'string',
      enum: ['use', 'inspect'],
      description: 'open 的用途：inspect（默认，只读查看）或 use（实际使用，非只读：记录一次使用并返回 usageId）；使用需显式 purpose:use，且此时才允许带 taskId。',
    },
    taskId: string('仅 open 且 purpose:use 可用：实际使用技能时归属的任务号。'),
    query: string('list 可选：按关键词过滤技能。'),
    limit: integer('list 可选：返回数量上限（1–50 的整数）。'),
    offset: integer('list 可选：分页偏移（非负整数）。'),
  },
}

export const SKILL_TOOL_DESCRIPTION =
  '技能体入口：按稳定 name 与正整数版本存取技能。保存不等于转正，版本不自动替代旧版，也不自动引用最新版。' +
  'list 列技能与版本摘要（query/limit/offset，limit 最大 50）；open 按 id 或 name+version 查看，purpose=use 才表示实际使用并返回 usageId（会记录使用，非只读）；' +
  'diff 比较两版；save 新建或基于 parent 修订为待审版本；feedback 按 usageId 对所指正式版留评价；' +
  'retire 作废指定版本（保留可查，不删除）；delivery 设置技能级投递（reference/catalog）。' +
  'save/feedback/retire/delivery 必须带 opId；list/open(inspect)/diff 只读，open(use) 会写使用记录。taskId 仅 open 且 purpose=use 允许。' +
  '外部来源（external-rewrite）仍只保留原提案暂存待用户确认，不能经本接口直接创建。'

const ACTION_SPECS = {
  save: {
    required: ['name', 'description', 'body', 'evidence', 'opId'],
    allowed: ['action', 'name', 'description', 'body', 'why', 'evidence', 'origin', 'parent', 'delivery', 'opId'],
  },
  list: { required: [], allowed: ['action', 'query', 'limit', 'offset'] },
  open: { required: [], allowed: ['action', 'id', 'name', 'version', 'purpose', 'taskId'] },
  feedback: { required: ['usageId', 'text', 'opId'], allowed: ['action', 'usageId', 'text', 'opId'] },
  retire: { required: ['name', 'version', 'reason', 'opId'], allowed: ['action', 'name', 'version', 'reason', 'opId'] },
  delivery: { required: ['name', 'delivery', 'opId'], allowed: ['action', 'name', 'delivery', 'opId'] },
  diff: { required: ['name', 'version', 'otherVersion'], allowed: ['action', 'name', 'version', 'otherVersion'] },
}

const STRING_FIELDS = new Set(['name', 'description', 'body', 'why', 'evidence', 'id', 'usageId', 'text', 'reason', 'opId', 'taskId', 'query'])
const POSITIVE_INTEGER_FIELDS = new Set(['version', 'parent', 'otherVersion', 'limit'])
const NON_NEGATIVE_INTEGER_FIELDS = new Set(['offset'])
const ENUM_FIELDS = {
  origin: new Set(['single-event', 'external-rewrite']),
  delivery: new Set(['reference', 'catalog']),
  purpose: new Set(['use', 'inspect']),
}

const fail = (reason, code = 'INVALID_INPUT') => ({ ok: false, code, reason })

/** 校验模型参数；返回 {ok:true} 或 {ok:false,code,reason}。不修改 args。 */
export function checkSkillInput(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return fail('参数必须是对象')
  const action = args.action
  if (typeof action !== 'string' || !Object.hasOwn(ACTION_SPECS, action)) {
    return fail('未知 action；可用：' + SKILL_ACTIONS.join('/'), 'INVALID_ACTION')
  }
  const spec = ACTION_SPECS[action]
  for (const field of Object.keys(args)) {
    if (!spec.allowed.includes(field)) return fail(`action=${action} 不接受字段 ${field}`)
  }
  for (const field of spec.required) {
    if (args[field] === undefined) return fail(`缺少必需字段 ${field}（action=${action}）`)
  }
  for (const [field, value] of Object.entries(args)) {
    if (field === 'action') continue
    if (value === undefined) return fail(`字段 ${field} 不能为 undefined`)
    if (STRING_FIELDS.has(field)) {
      if (typeof value !== 'string') return fail(`字段 ${field} 必须是字符串`)
      if (field === 'query') continue
      if (value.trim().length === 0) return fail(`字段 ${field} 不能为空`)
      if (field === 'opId' && (value.length > MAX_OP_ID || NON_TOKEN.test(value))) {
        return fail(`字段 opId 必须是 1–${MAX_OP_ID} 字符且无空白/控制字符`)
      }
      continue
    }
    if (POSITIVE_INTEGER_FIELDS.has(field)) {
      if (!Number.isSafeInteger(value) || value < 1) return fail(`字段 ${field} 必须是正整数`)
      if (field === 'limit' && value > 50) return fail('字段 limit 必须是 1–50 的整数')
      continue
    }
    if (NON_NEGATIVE_INTEGER_FIELDS.has(field)) {
      if (!Number.isSafeInteger(value) || value < 0) return fail(`字段 ${field} 必须是非负整数`)
      continue
    }
    if (Object.hasOwn(ENUM_FIELDS, field)) {
      if (!ENUM_FIELDS[field].has(value)) return fail(`字段 ${field} 取值无效`)
      continue
    }
    return fail(`未知字段 ${field}`)
  }
  if (action === 'open') {
    if (args.id === undefined && args.name === undefined) return fail('open 需提供 id 或 name')
    if (args.taskId !== undefined && args.purpose !== 'use') return fail('taskId 仅 open 且 purpose:use 允许')
  }
  return { ok: true }
}

/** 构造完整工具对象；run(args, exec) 由集成层提供，负责读写策略与全部领域语义。 */
export function makeSkillTool(run) {
  if (typeof run !== 'function') throw new TypeError('makeSkillTool(run) requires run(args, exec)')
  return {
    name: SKILL_TOOL_NAME,
    description: SKILL_TOOL_DESCRIPTION,
    parameters: structuredClone(SKILL_TOOL_PARAMETERS),
    output: {
      schema: structuredClone(SKILL_OUTPUT_SCHEMA),
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) ?? String(value) }],
    },
    timeoutMs: 30000,
    async execute(args, exec) {
      const checked = checkSkillInput(args)
      if (!checked.ok) return checked
      return await run(args, exec)
    },
  }
}
