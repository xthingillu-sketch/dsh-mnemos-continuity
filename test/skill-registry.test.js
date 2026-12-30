import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readRegistry, changeRegistry, skillRegistryFile, emptyRegistry, SkillRegistryError } from '../src/skill-registry.js'
import { acquireLock, releaseLock } from '../src/store-lock.js'

const WORKER = fileURLToPath(new URL('./skill-registry-worker.mjs', import.meta.url))
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex')
const exists = async (p) => { try { await fs.access(p); return true } catch { return false } }
async function tmpDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mnemos-skill-registry-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}
async function putLegacy(dir, name, raw, subdir = name) {
  const skillDir = path.join(dir, 'skills', subdir)
  await fs.mkdir(skillDir, { recursive: true })
  const file = path.join(skillDir, 'SKILL.md')
  await fs.writeFile(file, raw, 'utf8')
  return { skillDir, file }
}
const legacyRaw = (name, desc, body) => `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`

test('缺失注册表返回四字典空状态，读不写盘', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const s = await readRegistry(dataFile)
  assert.deepEqual(Object.keys(s), ['skills', 'uses', 'feedback', 'ops'])
  for (const k of ['skills', 'uses', 'feedback', 'ops']) {
    assert.equal(Object.getPrototypeOf(s[k]), null)
    assert.deepEqual(Object.keys(s[k]), [])
  }
  assert.equal(await exists(skillRegistryFile(dataFile)), false)
  assert.equal(skillRegistryFile(dataFile), path.resolve(dataFile) + '.skills.json')
})

test('changeRegistry 创建、返回回调结果、写后可读，且只留 JSON 侧车', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const result = await changeRegistry(dataFile, (draft) => {
    draft.skills.demo = {
      name: 'demo', delivery: 'reference',
      versions: [{ version: 1, parent: null, status: 'formal', body: '正文', description: '描述', reason: 'ok', origin: 'single-event', createdAt: 123 }],
    }
    return { ok: true, name: 'demo', version: 1 }
  })
  assert.deepEqual(result, { ok: true, name: 'demo', version: 1 })
  const s = await readRegistry(dataFile)
  assert.equal(s.skills.demo.versions[0].body, '正文')
  const raw = await fs.readFile(skillRegistryFile(dataFile), 'utf8')
  const onDisk = JSON.parse(raw)
  assert.deepEqual(Object.keys(onDisk), ['skills', 'uses', 'feedback', 'ops'])
  assert.equal(onDisk.skills.demo.delivery, 'reference')
  const names = await fs.readdir(dir)
  assert.deepEqual(names, ['memory.json.skills.json']) // 无 .lock / .tmp 残留
})

test('回调抛错不写盘、不留锁，已有内容保持原样', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  await changeRegistry(dataFile, (draft) => { draft.uses.u1 = { n: 1 } })
  const before = await fs.readFile(skillRegistryFile(dataFile), 'utf8')
  await assert.rejects(
    changeRegistry(dataFile, (draft) => { draft.uses.u1.n = 99; draft.uses.u2 = { n: 2 }; throw new Error('boom') }),
    /boom/
  )
  const after = await fs.readFile(skillRegistryFile(dataFile), 'utf8')
  assert.equal(after, before)
  assert.equal(await exists(skillRegistryFile(dataFile) + '.lock'), false)
  const s = await readRegistry(dataFile)
  assert.equal(s.uses.u1.n, 1)
  assert.equal(Object.hasOwn(s.uses, 'u2'), false)
})

test('回调返回 Promise 被拒绝且不写盘', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  await assert.rejects(
    changeRegistry(dataFile, (draft) => { draft.uses.x = 1; return Promise.resolve('later') }),
    (e) => e instanceof SkillRegistryError && e.code === 'REGISTRY_ASYNC_CALLBACK'
  )
  const s = await readRegistry(dataFile)
  assert.deepEqual(Object.keys(s.uses), [])
  assert.equal(await exists(skillRegistryFile(dataFile)), false)
  assert.equal(await exists(skillRegistryFile(dataFile) + '.lock'), false)
})

test('同进程并发 changeRegistry 串行化，增量不丢', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  await Promise.all(Array.from({ length: 20 }, (_, i) => changeRegistry(dataFile, (draft) => {
    draft.uses.counter = (draft.uses.counter ?? 0) + 1
    draft.uses['k' + i] = i
  })))
  const s = await readRegistry(dataFile)
  assert.equal(s.uses.counter, 20)
  assert.equal(Object.keys(s.uses).length, 21)
})

test('跨进程并发 changeRegistry 互斥，计数不丢', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const workers = 5
  const loops = 4
  const codes = await Promise.all(Array.from({ length: workers }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, dataFile, 'w' + i, String(loops)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, err }))
  })))
  for (const c of codes) assert.equal(c.code, 0, c.err)
  const s = await readRegistry(dataFile)
  assert.equal(s.ops.counter.n, workers * loops)
})

test('锁被活动持有者占用时拒绝写入，不降级覆盖', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const file = skillRegistryFile(dataFile)
  const lock = await acquireLock(file, { retries: 2, backoffMs: [5] })
  assert.equal(lock.ok, true)
  try {
    await assert.rejects(
      changeRegistry(dataFile, (draft) => { draft.uses.x = 1 }, { lockOptions: { retries: 1, backoffMs: [5] } }),
      (e) => e instanceof SkillRegistryError && e.code === 'REGISTRY_LOCK_FAILED'
    )
    assert.equal(await exists(file), false)
  } finally {
    await releaseLock(file, lock)
  }
  const s = await readRegistry(dataFile)
  assert.deepEqual(Object.keys(s.uses), [])
})

test('陈旧锁可被安全回收后写入', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const file = skillRegistryFile(dataFile)
  const lockPath = file + '.lock'
  const old = new Date(Date.now() - 60000)
  await fs.writeFile(lockPath, JSON.stringify({ pid: 999999, host: os.hostname(), at: old.getTime(), lease: 'dead-owner' }), 'utf8')
  await fs.utimes(lockPath, old, old)
  const r = await changeRegistry(dataFile, (draft) => { draft.uses.ok = 1; return 'done' }, { lockOptions: { staleMs: 50, retries: 3, backoffMs: [10, 20, 30] } })
  assert.equal(r, 'done')
  const s = await readRegistry(dataFile)
  assert.equal(s.uses.ok, 1)
  assert.equal(await exists(lockPath), false)
})

test('__proto__ / constructor 等键只作普通数据，不污染原型', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const skill = (name) => ({ name, delivery: 'reference', versions: [{ version: 1, parent: null, status: 'formal', body: 'b', description: 'd', reason: 'r', origin: 'single-event', createdAt: 1 }] })
  await changeRegistry(dataFile, (draft) => {
    draft.skills['constructor'] = skill('constructor')
    draft.skills['__proto__'] = skill('__proto__')
    draft.skills['toString'] = skill('toString')
    draft.uses['__proto__'] = { n: 1 }
    draft.uses['constructor'] = { n: 2 }
    draft.ops['prototype'] = { n: 3 }
  })
  assert.equal(({}).n, undefined)
  assert.equal(Object.prototype.n, undefined)
  const raw = await fs.readFile(skillRegistryFile(dataFile), 'utf8')
  assert.ok(raw.includes('"__proto__"'))
  const s = await readRegistry(dataFile)
  assert.equal(Object.getPrototypeOf(s.skills), null)
  assert.equal(Object.hasOwn(s.skills, 'constructor'), true)
  assert.equal(s.skills['constructor'].name, 'constructor')
  assert.equal(Object.hasOwn(s.skills, '__proto__'), true)
  assert.equal(s.skills['__proto__'].name, '__proto__')
  assert.equal(s.skills.toString.name, 'toString')
  assert.equal(Object.hasOwn(s.uses, '__proto__'), true)
  assert.equal(Object.hasOwn(s.uses, 'constructor'), true)
  assert.equal(s.uses.constructor.n, 2)
  assert.equal(Object.hasOwn(s.ops, 'prototype'), true)
  // 回调把字典替换成普通对象也必须被规范化成 null-prototype
  await changeRegistry(dataFile, (draft) => { draft.uses = { ['__proto__']: { n: 9 }, constructor: { n: 8 } } })
  const s2 = await readRegistry(dataFile)
  assert.equal(Object.getPrototypeOf(s2.uses), null)
  assert.equal(Object.hasOwn(s2.uses, '__proto__'), true)
  assert.equal(s2.uses.constructor.n, 8)
  // 磁盘上原本就带 __proto__ 键的手写 JSON 也得安全读入
  const evil = '{"skills":{"__proto__":{"name":"__proto__","delivery":"reference","versions":[]},"polluted":{"name":"polluted","delivery":"reference","versions":[]}},"uses":{"__proto__":1},"feedback":{},"ops":{}}'
  await fs.writeFile(skillRegistryFile(dataFile), evil, 'utf8')
  const s3 = await readRegistry(dataFile)
  assert.equal(Object.getPrototypeOf(s3.skills), null)
  assert.equal(Object.hasOwn(s3.skills, '__proto__'), true)
  assert.equal(Object.hasOwn(s3.uses, '__proto__'), true)
  assert.equal(({}).polluted, undefined)
})

test('损坏的注册表拒绝读取也拒绝覆盖，原文件保留', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const file = skillRegistryFile(dataFile)
  await fs.writeFile(file, '{ broken', 'utf8')
  await assert.rejects(readRegistry(dataFile), (e) => e.code === 'REGISTRY_CORRUPT')
  await assert.rejects(changeRegistry(dataFile, (d) => { d.uses.x = 1 }), (e) => e.code === 'REGISTRY_CORRUPT')
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken')
  assert.equal(await exists(file + '.lock'), false)
})

test('旧目录 SKILL.md 只读懒导入：v1 formal + legacy 标记 + 原文快照，历史不动', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  const raw = legacyRaw('legacy-skill', '"旧技能描述"', '旧正文第一行\n规则点')
  const { skillDir, file } = await putLegacy(dir, 'legacy-skill', raw)
  const oldVersion = legacyRaw('legacy-skill', '旧描述', '更旧正文')
  await fs.mkdir(path.join(skillDir, 'versions'), { recursive: true })
  const oldFile = path.join(skillDir, 'versions', 'abc123def456.md')
  await fs.writeFile(oldFile, oldVersion, 'utf8')
  const st = await fs.stat(file)
  const beforeOld = await fs.readFile(oldFile, 'utf8')

  const s = await readRegistry(dataFile)
  const entry = s.skills['legacy-skill']
  assert.ok(entry, '旧技能应被导入')
  assert.equal(entry.legacy, true)
  assert.equal(entry.delivery, 'catalog')
  assert.equal(entry.versions.length, 1) // versions/ 历史不编成版本
  const v = entry.versions[0]
  assert.equal(v.version, 1)
  assert.equal(v.parent, null)
  assert.equal(v.status, 'formal')
  assert.equal(v.origin, 'legacy')
  assert.equal(v.legacy, true)
  assert.equal(v.reason, 'legacy-directory')
  assert.equal(v.body, '旧正文第一行\n规则点')
  assert.equal(v.description, '旧技能描述')
  assert.equal(v.createdAt, Math.floor(st.mtimeMs))
  assert.equal(Object.hasOwn(v, 'reviewedAt'), false)
  assert.equal(Object.hasOwn(v, 'review'), false)
  assert.equal(v.legacySnapshot.file, 'skills/legacy-skill/SKILL.md')
  assert.equal(v.legacySnapshot.raw, raw)
  assert.equal(v.legacySnapshot.sha256, sha256(raw))
  assert.equal(v.legacySnapshot.mtimeMs, Math.floor(st.mtimeMs))
  assert.deepEqual(v.legacySnapshot.historyFiles, [{ file: 'skills/legacy-skill/versions/abc123def456.md', sha256: sha256(oldVersion), mtimeMs: Math.floor((await fs.stat(oldFile)).mtimeMs) }])
  assert.equal(await exists(skillRegistryFile(dataFile)), false, 'readRegistry 不写盘')

  // 首次写盘把 legacy 条目与快照固化，旧文件绝不被覆盖
  await changeRegistry(dataFile, (draft) => { draft.uses.u = 1 })
  const onDisk = JSON.parse(await fs.readFile(skillRegistryFile(dataFile), 'utf8'))
  assert.equal(onDisk.skills['legacy-skill'].versions[0].legacySnapshot.raw, raw)
  assert.equal(onDisk.skills['legacy-skill'].versions[0].legacySnapshot.historyFiles.length, 1)
  assert.equal(await fs.readFile(file, 'utf8'), raw)
  assert.equal(await fs.readFile(oldFile, 'utf8'), beforeOld)

  // 退役后不再被重新导入成 formal
  await changeRegistry(dataFile, (draft) => { draft.skills['legacy-skill'].versions[0].status = 'retired' })
  const s2 = await readRegistry(dataFile)
  assert.equal(s2.skills['legacy-skill'].versions[0].status, 'retired')
  assert.equal(s2.skills['legacy-skill'].versions.length, 1)
})

test('registry 已有同名条目时旧目录不再覆盖', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  await putLegacy(dir, 'dup', legacyRaw('dup', '旧描述', '旧正文'))
  await changeRegistry(dataFile, (draft) => {
    draft.skills.dup = { name: 'dup', delivery: 'reference', versions: [{ version: 2, parent: 1, status: 'pending', body: '新正文', description: '新描述', reason: 'r', origin: 'single-event', createdAt: 5 }] }
  })
  const s = await readRegistry(dataFile)
  assert.equal(s.skills.dup.versions.length, 1)
  assert.equal(s.skills.dup.versions[0].version, 2)
  assert.equal(s.skills.dup.versions[0].body, '新正文')
  assert.equal(s.skills.dup.legacy, undefined)
})

test('旧目录坏文件跳过并告警，好文件仍导入；parseSkillFile 可注入', async (t) => {
  const dir = await tmpDir(t)
  const dataFile = path.join(dir, 'memory.json')
  await putLegacy(dir, 'good', legacyRaw('good', 'd', 'b'))
  await putLegacy(dir, 'broken', 'no frontmatter here')
  await fs.mkdir(path.join(dir, 'skills', 'empty'), { recursive: true })
  const warns = []
  let injected = null
  const s = await readRegistry(dataFile, {
    onWarn: (m) => warns.push(m),
    parseSkillFile: (raw, file) => {
      injected = file
      const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw)
      if (!m) throw new Error(`${file} 缺少 YAML frontmatter`)
      const name = /^name:\s*(.+)$/m.exec(raw)?.[1]?.trim()
      const description = /^description:\s*(.+)$/m.exec(raw)?.[1]?.trim()
      return { name, description, content: raw.slice(m[0].length).trim() }
    },
  })
  assert.deepEqual(Object.keys(s.skills), ['good'])
  assert.ok(injected && injected.endsWith('SKILL.md'))
  assert.ok(warns.some((w) => w.includes('broken')))
})

test('拒绝重复版本号、缺损技能和未知顶层，拒绝写回且保留原始字节',async t=>{
  const dir=await tmpDir(t),dataFile=path.join(dir,'memory.json'),file=skillRegistryFile(dataFile)
  const v={version:1,body:'one',description:'d',status:'formal'}, s={name:'x',delivery:'catalog',versions:[v]}
  const state={skills:{x:s},uses:{},feedback:{},ops:{}}
  for(const sample of [{...state,skills:{x:{...s,versions:[v,{...v,body:'changed'}]}}},{...state,skills:{x:{name:'x'}}},{...state,unexpected:true}]){
    const raw=JSON.stringify(sample)
    await fs.writeFile(file,raw)
    await assert.rejects(changeRegistry(dataFile,d=>{ d.ops.probe=true }),{code:'REGISTRY_CORRUPT'})
    assert.equal(await fs.readFile(file,'utf8'),raw)
  }
})
