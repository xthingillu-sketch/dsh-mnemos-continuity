import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { filterToolsSdk, parseToolsSdk } from '../src/presentation-sdk.js'

// 用本机已安装 DSH 0.4.0-rc.2 的真实 renderToolsSdk 产生 tools:sdk 文本；
// 只调用纯渲染函数，不启动会话、不联网、不碰真实数据。找不到宿主时跳过宿主用例。
const appDir = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness')
const HOST_EXE = process.env.DSH_NODE_EXECUTABLE || path.join(appDir,'DeepSeek Harness.exe')
const INSTALL_DIR = process.env.DSH_INSTALL_DIR || path.join(appDir, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh')
const PTC_LIB = path.join(path.dirname(INSTALL_DIR), 'dsh-tool-registry-ptc', 'lib', 'index.js')
const HOST_READY = existsSync(HOST_EXE)

const heading = name => 'Available `run_code` tool `' + name + '`:'

function renderHost(schemas, format = 'function-body') {
  const url = pathToFileURL(PTC_LIB).href
  const script = [
    'const host = await import(' + JSON.stringify(url) + ')',
    'const schemas = ' + JSON.stringify(schemas),
    'process.stdout.write(JSON.stringify({ text: host.renderToolsSdk(schemas, ' + JSON.stringify(format) + ') }))',
  ].join(';')
  const run = spawnSync(HOST_EXE, ['--input-type=module', '-e', script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  })
  assert.equal(run.status, 0, String(run.stderr || run.error || ''))
  return JSON.parse(run.stdout).text
}

const object = (properties = {}, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const SCHEMAS = [
  {
    name: 'mnemos_task',
    description: '整合任务图：open/update/cite。\n保留 "引号" 与 {{goal}}。',
    parameters: object({ action: { type: 'string', enum: ['open', 'update'] }, payload: object({ goal: { type: 'string' } }) }, ['action']),
    output: object({ ok: { type: 'boolean' }, items: { type: 'array', items: { type: 'string' } } }, ['ok']),
  },
  {
    name: 'schedule_create',
    description: '创建定时任务。\n需要用户明确授权；支持 `code` 与 {{var}}。',
    parameters: object({ rrule: { type: 'string' }, description: { type: 'string' } }, ['rrule']),
    output: object({ id: { type: 'string' } }, ['id']),
  },
  {
    name: 'mnemos_delete',
    description: '```ts\n删除记忆（不可恢复）。',
    parameters: object({ id: { type: 'string' } }, ['id']),
    output: { type: 'string' },
  },
  { name: 'weird-name', description: '', parameters: object(), output: { type: 'string' } },
  {
    name: 'plugin_manager',
    description: '管理插件与包：list/install/remove。\n含 Unicode 中文。',
    parameters: object({ action: { type: 'string' } }, ['action']),
    output: object({ ok: { type: 'boolean' } }),
  },
]
const ALL = SCHEMAS.map(schema => schema.name)
const HIDDEN = ['mnemos_delete', 'schedule_create', 'plugin_manager']

test('真实宿主渲染基线含隐藏声明；过滤只删隐藏块，前缀与保留块逐字节不变', t => {
  if (!HOST_READY) { t.skip('本机 DSH 可执行文件不在，跳过真实宿主渲染用例'); return }
  const base = renderHost(SCHEMAS)
  for (const name of HIDDEN) assert.ok(base.includes(heading(name)), '负对照：未过滤基线应含 ' + name)
  assert.ok(base.includes(heading('mnemos_task')))
  assert.ok(base.includes(heading('weird-name')))
  const parsed = parseToolsSdk(base)
  assert.ok(parsed, '真实渲染应可识别')
  assert.deepEqual(parsed.blocks.map(block => block.name), [...ALL].sort())

  const filtered = filterToolsSdk(base, HIDDEN)
  for (const name of HIDDEN) assert.ok(!filtered.includes(heading(name)), '已隐藏 ' + name)
  for (const name of ALL.filter(name => !HIDDEN.includes(name))) assert.ok(filtered.includes(heading(name)), '仍保留 ' + name)
  const kept = parsed.blocks.filter(block => !HIDDEN.includes(block.name))
  assert.equal(filtered, parsed.prefix + '\n\n' + kept.map(block => block.raw).join('\n\n'))
  assert.deepEqual(parseToolsSdk(filtered).blocks.map(block => block.raw), kept.map(block => block.raw))
  assert.equal(parseToolsSdk(filtered).prefix, parsed.prefix)
  assert.ok(base.includes('\\```ts 删除记忆（不可恢复）。'), '渲染器转义描述开头的围栏')
  const keepDelete = filterToolsSdk(base, ['schedule_create'])
  assert.ok(keepDelete.includes('\\```ts 删除记忆（不可恢复）。'), '保留块逐字节保留转义')
  assert.ok(filtered.includes('{{goal}}'), '插值关闭的原文保留')
  assert.ok(!filtered.includes('创建定时任务。'), '被隐藏块的描述不留在正文')
})

test('隐藏全部工具时与宿主 renderToolsSdk([]) 逐字节一致（三种程序格式）', t => {
  if (!HOST_READY) { t.skip('本机 DSH 可执行文件不在，跳过') ; return }
  for (const format of ['function-body', 'repl', 'script']) {
    const base = renderHost(SCHEMAS, format)
    const parsed = parseToolsSdk(base)
    assert.ok(parsed, format)
    const kept = parsed.blocks.filter(block => !HIDDEN.includes(block.name))
    const filtered = filterToolsSdk(base, HIDDEN)
    assert.equal(filtered, parsed.prefix + '\n\n' + kept.map(block => block.raw).join('\n\n'), format)
    assert.equal(filterToolsSdk(base, ALL), renderHost([], format), format)
  }
})

test('名单为空、未命中、非字符串或空 SDK 时严格原样返回', t => {
  if (!HOST_READY) { t.skip('本机 DSH 可执行文件不在，跳过'); return }
  const base = renderHost(SCHEMAS)
  assert.strictEqual(filterToolsSdk(base, []), base)
  assert.strictEqual(filterToolsSdk(base, ['not_present']), base)
  assert.strictEqual(filterToolsSdk(base, null), base)
  assert.strictEqual(filterToolsSdk(null, ['x']), null)
  assert.strictEqual(filterToolsSdk(undefined, ['x']), undefined)
  const empty = renderHost([])
  assert.deepEqual(parseToolsSdk(empty), { prefix: empty, blocks: [] })
  assert.strictEqual(filterToolsSdk(empty, HIDDEN), empty)
})

test('结构识别失败（改标题、丢 preamble 标记、多料、缺尾围栏）一律原样返回', t => {
  if (!HOST_READY) { t.skip('本机 DSH 可执行文件不在，跳过'); return }
  const base = renderHost(SCHEMAS)
  const broken = [
    base.replace(heading('mnemos_task'), 'Changed heading'),
    base.replace(heading('weird-name'), 'Changed heading'),
    base.replace('Program-only SDK bindings:', 'Bindings:'),
    base + '\n',
    base.slice(0, -3),
    base.replace(heading('mnemos_task'), heading('mnemos_task_renamed')),
    base.replace('tools.mnemos_task:', 'tools.mnemos_task_other:'),
    base.replace(heading('schedule_create'), heading('plugin_manager')),
    'Available `run_code` tool `schedule_create`:\n\nNo preamble.\n```ts\ntools.schedule_create: (args: {}) => Promise<string>\n```',
  ]
  for (const text of broken) {
    assert.equal(parseToolsSdk(text), null)
    assert.equal(filterToolsSdk(text, HIDDEN), text)
  }
  assert.deepEqual(parseToolsSdk('not an sdk'), { prefix: 'not an sdk', blocks: [] })
  assert.strictEqual(filterToolsSdk('not an sdk', HIDDEN), 'not an sdk')
})
