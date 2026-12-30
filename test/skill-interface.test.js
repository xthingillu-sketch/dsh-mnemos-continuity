import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  SKILL_TOOL_NAME, SKILL_ACTIONS, SKILL_TOOL_PARAMETERS, SKILL_OUTPUT_SCHEMA,
  SKILL_TOOL_DESCRIPTION, checkSkillInput, makeSkillTool,
} from '../src/skill-interface.js'
import { checkDeclaredOutput, withToolOutputGate } from '../src/tool-output.js'

const hostRequire = process.versions.electron && process.env.DSH_INSTALL_DIR
  ? createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json')) : null
const host = hostRequire ? await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools')).href) : null

const SUPPORTED_KEYS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples', 'oneOf',
])
const SUPPORTED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

// 独立复核：宿主 DSH 0.4.0-rc.2 的 JSON Schema 子集（dsh-tools/src/json-schema.ts）。
function assertHostSchemaSubset(schema, where = 'schema') {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), `${where} 必须是对象`)
  for (const key of Object.keys(schema)) {
    assert.ok(SUPPORTED_KEYS.has(key), `${where} 使用了宿主不支持的字段 ${key}`)
  }
  if (schema.type !== undefined) assert.ok(SUPPORTED_TYPES.has(schema.type), `${where}.type 不支持 ${schema.type}`)
  if (schema.oneOf !== undefined) {
    assert.ok(Array.isArray(schema.oneOf) && schema.oneOf.length >= 2, `${where}.oneOf 至少需要两个分支`)
    schema.oneOf.forEach((branch, index) => assertHostSchemaSubset(branch, `${where}.oneOf[${index}]`))
  }
  if (schema.properties !== undefined) {
    assert.ok(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties), `${where}.properties 必须是对象`)
    for (const [key, value] of Object.entries(schema.properties)) {
      assertHostSchemaSubset(value, `${where}.properties.${key}`)
    }
  }
  if (schema.items !== undefined) assertHostSchemaSubset(schema.items, `${where}.items`)
  if (schema.required !== undefined) {
    assert.ok(Array.isArray(schema.required) && schema.required.every(key => typeof key === 'string'), `${where}.required 必须是字符串数组`)
    if (schema.properties) {
      for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, key), `${where}.required 引用了未声明属性 ${key}`)
    }
  }
  if (schema.enum !== undefined) assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0, `${where}.enum 必须是非空数组`)
}

const VALID_CASES = {
  saveNew: { action: 'save', name: 'demo', description: '演示技能', body: '完整正文', evidence: '一次真实事件', why: '可复用', origin: 'single-event', opId: 'save-1' },
  saveRevision: { action: 'save', name: 'demo', description: '修订描述', body: '修订正文', evidence: '修订证据', parent: 2, origin: 'external-rewrite', delivery: 'catalog', opId: 'save-2' },
  list: { action: 'list', query: '视频', limit: 50, offset: 0 },
  openByName: { action: 'open', name: 'demo', version: 1, purpose: 'inspect' },
  openById: { action: 'open', id: 'skill:demo@1', purpose: 'use', taskId: 't-1' },
  feedback: { action: 'feedback', usageId: 'use-123', text: '按这个版本做有效', opId: 'fb-1' },
  retire: { action: 'retire', name: 'demo', version: 1, reason: '有误', opId: 'ret-1' },
  delivery: { action: 'delivery', name: 'demo', delivery: 'catalog', opId: 'del-1' },
  diff: { action: 'diff', name: 'demo', version: 1, otherVersion: 2 },
}

const version1 = { version: 1, status: 'formal', description: 'd1', reason: '', origin: 'single-event', createdAt: 100 }
const version2 = { version: 2, status: 'pending', description: 'd2', reason: '', origin: 'external-rewrite', createdAt: 200, parent: 1 }
const skillItem = { name: 'demo', delivery: 'catalog', versions: [version1, version2] }

test('工具对象：名称、参数根、动作枚举与完整输出字段', () => {
  const tool = makeSkillTool(async () => ({ ok: true }))
  assert.equal(tool.name, 'mnemos_skill')
  assert.equal(tool.name, SKILL_TOOL_NAME)
  assert.equal(typeof tool.description, 'string')
  assert.equal(tool.description, SKILL_TOOL_DESCRIPTION)
  assert.ok(tool.description.includes('external-rewrite'))
  assert.equal(tool.parameters.type, 'object')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.deepEqual(tool.parameters.properties.action.enum, [...SKILL_ACTIONS])
  const inputFields = [
    'action', 'name', 'version', 'parent', 'description', 'body', 'why', 'evidence', 'origin',
    'id', 'usageId', 'text', 'reason', 'delivery', 'opId', 'otherVersion', 'purpose', 'taskId',
    'query', 'limit', 'offset',
  ]
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), inputFields.sort())
  const resultFields = [
    'ok', 'code', 'reason', 'action', 'id', 'name', 'version', 'otherVersion', 'status', 'usageId',
    'feedbackId', 'purpose', 'origin', 'delivery', 'description', 'body', 'evidence', 'why', 'parent',
    'createdAt', 'opId', 'taskId', 'items', 'rows', 'versions', 'changes', 'total', 'nextOffset', 'hasMore',
  ]
  for (const field of resultFields) {
    assert.ok(Object.hasOwn(tool.output.schema.properties, field), `output.schema 缺少字段 ${field}`)
  }
  const item = tool.output.schema.properties.items.items
  for (const field of ['name', 'delivery', 'versions']) assert.ok(Object.hasOwn(item.properties, field), `items 缺少字段 ${field}`)
  for (const field of ['version', 'status', 'description', 'reason', 'origin', 'createdAt', 'parent']) {
    assert.ok(Object.hasOwn(item.properties.versions.items.properties, field), `嵌套 versions 缺少字段 ${field}`)
  }
  for (const field of ['version', 'status', 'description', 'reason', 'origin', 'createdAt', 'parent']) {
    assert.ok(Object.hasOwn(tool.output.schema.properties.versions.items.properties, field), `顶层 versions 缺少字段 ${field}`)
  }
  for (const field of ['left', 'right']) assert.ok(Object.hasOwn(tool.output.schema.properties.changes.properties, field))
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.execute, 'function')
  assert.ok(Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0)
  // 每个实例必须拿到隔离副本，防止一次注册修改污染下一个实例。
  tool.parameters.properties.action.enum.push('mutated')
  tool.output.schema.properties.ok.type = 'string'
  const fresh = makeSkillTool(async () => ({ ok: true }))
  assert.deepEqual(fresh.parameters.properties.action.enum, [...SKILL_ACTIONS])
  assert.equal(fresh.output.schema.properties.ok.type, 'boolean')
  assert.throws(() => makeSkillTool(), TypeError)
})

test('JSON Schema 仅使用宿主支持的子集（宿主可用时直接校验）', () => {
  assertHostSchemaSubset(SKILL_TOOL_PARAMETERS, 'parameters')
  assertHostSchemaSubset(SKILL_OUTPUT_SCHEMA, 'output.schema')
  // 先证能红：宿主子集外的约束关键字必须被这个独立复核拒绝。
  assert.throws(() => assertHostSchemaSubset({ type: 'string', pattern: 'x' }), /不支持/)
  assert.throws(() => assertHostSchemaSubset({ type: 'integer', minimum: 1 }), /不支持/)
  if (process.versions.electron && process.env.DSH_INSTALL_DIR) {
    assert.ok(host, '宿主可用时必须加载 dsh-tools 的 schema 校验器')
  }
  if (host) {
    assert.throws(() => host.assertSupportedJsonSchema({ type: 'string', pattern: 'x' }))
    assert.doesNotThrow(() => host.assertSupportedJsonSchema(SKILL_TOOL_PARAMETERS))
    assert.doesNotThrow(() => host.assertSupportedJsonSchema(SKILL_OUTPUT_SCHEMA))
    assert.ok(host.validateJsonSchemaValue(SKILL_TOOL_PARAMETERS, { action: 'list', bogus: 1 }, 'args').length > 0)
    assert.deepEqual(host.validateJsonSchemaValue(SKILL_TOOL_PARAMETERS, { action: 'list', limit: 10, offset: 0 }, 'args'), [])
  }
})

test('合法参数原样交给 run 并返回其回执', async () => {
  for (const [label, args] of Object.entries(VALID_CASES)) {
    const calls = []
    const exec = { agent: { session: { id: 'sess-1' } } }
    const sentinel = { ok: true, id: `skill:demo@1`, name: 'demo', version: 1, status: 'pending' }
    const tool = makeSkillTool(async (received, receivedExec) => {
      calls.push([received, receivedExec])
      return sentinel
    })
    const original = structuredClone(args)
    const out = await tool.execute(args, exec)
    assert.deepEqual(out, sentinel, label)
    assert.equal(calls.length, 1, label)
    assert.equal(calls[0][0], args, `${label} 应原样传递同一个 args 对象`)
    assert.equal(calls[0][1], exec, `${label} 应透传 exec`)
    assert.deepEqual(args, original, `${label} 不应被校验修改`)
    assert.deepEqual(checkSkillInput(args), { ok: true }, label)
  }
})

test('非法输入返回结构化失败且不调用 run', async () => {
  const base = VALID_CASES.saveNew
  const badCases = [
    [null, 'INVALID_INPUT'],
    ['save', 'INVALID_INPUT'],
    [[], 'INVALID_INPUT'],
    [{}, 'INVALID_ACTION'],
    [{ action: 'delete' }, 'INVALID_ACTION'],
    [{ action: 1 }, 'INVALID_ACTION'],
    [{ action: 'save' }, 'INVALID_INPUT'],
    [{ ...base, opId: undefined }, 'INVALID_INPUT'],
    [{ ...base, name: undefined }, 'INVALID_INPUT'],
    [{ ...base, description: undefined }, 'INVALID_INPUT'],
    [{ ...base, body: undefined }, 'INVALID_INPUT'],
    [{ ...base, evidence: undefined }, 'INVALID_INPUT'],
    [{ ...base, opId: '' }, 'INVALID_INPUT'],
    [{ ...base, opId: 'has space' }, 'INVALID_INPUT'],
    [{ ...base, opId: 'x'.repeat(129) }, 'INVALID_INPUT'],
    [{ ...base, name: '   ' }, 'INVALID_INPUT'],
    [{ ...base, body: 123 }, 'INVALID_INPUT'],
    [{ ...base, evidence: [] }, 'INVALID_INPUT'],
    [{ ...base, origin: 'other' }, 'INVALID_INPUT'],
    [{ ...base, parent: 0 }, 'INVALID_INPUT'],
    [{ ...base, parent: 1.5 }, 'INVALID_INPUT'],
    [{ ...base, delivery: 'push' }, 'INVALID_INPUT'],
    [{ ...base, version: 1 }, 'INVALID_INPUT'],
    [{ ...base, extra: true }, 'INVALID_INPUT'],
    [{ ...base, action: 'list' }, 'INVALID_INPUT'],
    [{ action: 'list', limit: 0 }, 'INVALID_INPUT'],
    [{ action: 'list', limit: 1.5 }, 'INVALID_INPUT'],
    [{ action: 'list', offset: -1 }, 'INVALID_INPUT'],
    [{ action: 'list', offset: '0' }, 'INVALID_INPUT'],
    [{ action: 'list', opId: 'list-op' }, 'INVALID_INPUT'],
    [{ action: 'open' }, 'INVALID_INPUT'],
    [{ action: 'open', version: 1 }, 'INVALID_INPUT'],
    [{ action: 'open', name: 'demo', version: 0 }, 'INVALID_INPUT'],
    [{ action: 'open', name: 'demo', purpose: 'apply' }, 'INVALID_INPUT'],
    [{ action: 'open', id: 'skill:demo@1', opId: 'x' }, 'INVALID_INPUT'],
    [{ action: 'open', name: 'demo', version: 1, taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'open', name: 'demo', version: 1, purpose: 'inspect', taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'list', taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'list', limit: 51 }, 'INVALID_INPUT'],
    [{ ...base, taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'feedback', usageId: 'u', text: 't', opId: 'fb', taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'retire', name: 'demo', version: 1, reason: 'r', opId: 'r', taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'delivery', name: 'demo', delivery: 'catalog', opId: 'd', taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'diff', name: 'demo', version: 1, otherVersion: 2, taskId: 't-1' }, 'INVALID_INPUT'],
    [{ action: 'feedback', usageId: 'u', text: 't' }, 'INVALID_INPUT'],
    [{ action: 'feedback', text: 't', opId: 'fb' }, 'INVALID_INPUT'],
    [{ action: 'feedback', usageId: 'u', opId: 'fb' }, 'INVALID_INPUT'],
    [{ action: 'retire', name: 'demo', version: 1, opId: 'r' }, 'INVALID_INPUT'],
    [{ action: 'retire', name: 'demo', reason: 'x', opId: 'r' }, 'INVALID_INPUT'],
    [{ action: 'retire', name: 'demo', version: 1, reason: 'x' }, 'INVALID_INPUT'],
    [{ action: 'delivery', name: 'demo', opId: 'd' }, 'INVALID_INPUT'],
    [{ action: 'delivery', name: 'demo', delivery: 'x', opId: 'd' }, 'INVALID_INPUT'],
    [{ action: 'delivery', delivery: 'catalog', opId: 'd' }, 'INVALID_INPUT'],
    [{ action: 'diff', name: 'demo', version: 1 }, 'INVALID_INPUT'],
    [{ action: 'diff', name: 'demo', otherVersion: 2 }, 'INVALID_INPUT'],
    [{ action: 'diff', version: 1, otherVersion: 2 }, 'INVALID_INPUT'],
  ]
  for (const [args, expectedCode] of badCases) {
    let called = 0
    const tool = makeSkillTool(async () => { called++; return { ok: true } })
    const out = await tool.execute(args, {})
    assert.equal(called, 0, `非法输入不应调用 run: ${JSON.stringify(args)}`)
    assert.equal(out.ok, false)
    assert.equal(out.code, expectedCode, JSON.stringify(args))
    assert.equal(typeof out.reason, 'string')
    assert.ok(out.reason.length > 0)
    assert.equal(checkDeclaredOutput(tool.name, tool.output.schema, out).ok, true, '失败回执也必须符合输出 schema')
  }
})

test('render 完整无截断：长正文、长证据、列表与 diff 全部原样可见', () => {
  const hugeBody = '正文段落-'.repeat(20000)
  const hugeEvidence = '证据-'.repeat(10000)
  const value = {
    ok: true, action: 'open', id: 'skill:demo@3', name: 'demo', version: 3, status: 'formal',
    body: hugeBody, evidence: hugeEvidence, description: '描述', reason: '原因', purpose: 'use',
    origin: 'single-event', parent: 2, delivery: 'catalog', usageId: 'use-xyz', feedbackId: 'fb-xyz',
    total: 1, nextOffset: 20, otherVersion: 2,
    versions: [version1, version2],
    items: [skillItem],
    rows: [skillItem],
    changes: { left: { version: 1, body: 'a' }, right: { version: 2, body: 'b' } },
  }
  const tool = makeSkillTool(async () => value)
  const blocks = tool.output.render({ action: 'open' }, value)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  const text = blocks[0].text
  assert.ok(text.length > hugeBody.length + hugeEvidence.length)
  assert.ok(text.includes(hugeBody))
  assert.ok(text.includes(hugeEvidence))
  assert.deepEqual(JSON.parse(text), value)
  assert.deepEqual(checkDeclaredOutput(tool.name, tool.output.schema, value), { ok: true, errors: [] })
  if (host) assert.deepEqual(host.validateJsonSchemaValue(tool.output.schema, value, 'value'), [])
})

test('输出 schema 接受各动作回执，并拒绝缺字段/错类型的值', () => {
  const tool = makeSkillTool(async () => ({ ok: true }))
  const good = [
    { ok: true, action: 'save', id: 'skill:demo@1', name: 'demo', version: 1, status: 'pending', delivery: 'reference' },
    { ok: false, code: 'NOT_FOUND', reason: '没有这个技能' },
    { ok: true, action: 'list', items: [skillItem], rows: [skillItem], versions: [version1], total: 2, nextOffset: 10, hasMore: true },
    { ok: true, action: 'open', id: 'skill:demo@1', name: 'demo', version: 1, status: 'formal', body: '正文', evidence: '证据', purpose: 'inspect', origin: 'single-event', parent: 2, createdAt: 123, delivery: 'catalog' },
    { ok: true, action: 'feedback', feedbackId: 'fb-1', usageId: 'use-1', name: 'demo', version: 1 },
    { ok: true, action: 'retire', name: 'demo', version: 1, status: 'retired', reason: '作废原因' },
    { ok: true, action: 'delivery', name: 'demo', delivery: 'catalog' },
    { ok: true, action: 'diff', name: 'demo', version: 1, otherVersion: 2, changes: { left: version1, right: version2 } },
  ]
  for (const value of good) {
    assert.deepEqual(checkDeclaredOutput(tool.name, tool.output.schema, value), { ok: true, errors: [] })
    if (host) assert.deepEqual(host.validateJsonSchemaValue(tool.output.schema, value, 'value'), [])
  }
  const bad = [
    { code: 'MISSING_OK' },
    { ok: 'yes' },
    { ok: true, version: '1' },
    { ok: true, items: [{ name: 'demo', versions: [] }] },
    { ok: true, versions: [{ status: 'formal' }] },
    { ok: true, changes: { left: { version: '1' } } },
    { ok: true, parent: null },
  ]
  for (const value of bad) {
    assert.equal(checkDeclaredOutput(tool.name, tool.output.schema, value).ok, false, JSON.stringify(value))
    if (host) assert.ok(host.validateJsonSchemaValue(tool.output.schema, value, 'value').length > 0, JSON.stringify(value))
  }
})

test('外层 withToolOutputGate：省略 null 字段并原样返回，形状不符只告警（fail-open）', async () => {
  const warnings = []
  const gateItem = { name: 'demo', delivery: 'catalog', versions: [{ version: 1, status: 'formal', parent: null }] }
  const value = { ok: true, action: 'list', items: [gateItem], total: 1 }
  const tool = makeSkillTool(async () => value)
  const gated = withToolOutputGate(tool, { onWarn: warning => warnings.push(warning) })
  const out = await gated.execute({ action: 'list' }, {})
  assert.deepEqual(out, { ok: true, action: 'list', items: [{ name: 'demo', delivery: 'catalog', versions: [{ version: 1, status: 'formal' }] }], total: 1 })
  assert.equal(Object.hasOwn(out.items[0].versions[0], 'parent'), false)
  assert.deepEqual(warnings, [])
  const bad = makeSkillTool(async () => ({ code: 'MISSING_OK' }))
  const gatedBad = withToolOutputGate(bad, { onWarn: warning => warnings.push(warning) })
  const outBad = await gatedBad.execute({ action: 'list' }, {})
  assert.deepEqual(outBad, { code: 'MISSING_OK' })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /mnemos_skill/)
})
