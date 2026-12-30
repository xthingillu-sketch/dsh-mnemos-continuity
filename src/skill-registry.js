/**
 * 技能体（skill registry）的持久化层。
 *
 * 设计要点
 * - 只存一份 JSON 侧车：`<dataFile>.skills.json`（与 store-lock / agent-ledger 的侧车同思路），
 *   绝不动 memory.json，也绝不改写旧的 `<数据目录>/skills/<name>/SKILL.md`。
 * - 并发安全分两层：同进程按文件排队（promise 链），跨进程用 store-lock 的文件锁；
 *   拿到锁后总是重新读盘，回调同步改草稿，最后用随机名临时文件 + rename 原子替换。
 *   回调抛错、返回 Promise、或写盘失败 → 旧文件保持原样。
 * - 旧库懒导入：旧目录里已有 `<数据目录>/skills/<name>/SKILL.md` 的，在 registry 没有同名条目时
 *   作为 version 1 只读导入：status='formal'（旧目录里本来就在用），origin='legacy'，
 *   legacy=true，并附上现行文件的原文快照（raw + sha256 + mtime）。不伪造新评审结论，
 *   不伪造 reviewedAt；旧 `versions/` 下的历史文件只做哈希清点、原样留在磁盘，不猜父子链。
 * - 防原型污染：四个顶层字典（skills/uses/feedback/ops）一律是 null-prototype 对象，
 *   JSON 解析后也重建；任意键（含 __proto__ / constructor / prototype）都只当普通数据键。
 * - 不 import skill-provider.js 的静态依赖：旧文件解析默认惰性 import 它的 parseSkillFile，
 *   也可由调用方通过 options.parseSkillFile 注入，避免和旧 provider 形成环。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { acquireLock, releaseLock, assertLockHeld, atomicWriteFile } from './store-lock.js'
import { hasSecret } from './secret-patterns.js'
import { skillsRootFor } from './paths.js'

export class SkillRegistryError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'SkillRegistryError'
    this.code = code
  }
}

const CONTAINERS = ['skills', 'uses', 'feedback', 'ops']
const DEFAULT_LOCK_OPTIONS = {
  retries: 30,
  backoffMs: [10, 20, 40, 80, 120, 200, 300, 500],
}

/** 注册表侧车路径：`<dataFile>.skills.json`（绝对路径）。 */
export function skillRegistryFile(dataFile) {
  requireDataFile(dataFile)
  return path.resolve(dataFile) + '.skills.json'
}

function requireDataFile(dataFile) {
  if (typeof dataFile !== 'string' || !dataFile.trim()) {
    throw new SkillRegistryError('REGISTRY_PATH_UNAVAILABLE', '缺少记忆库路径，无法定位技能注册表')
  }
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** null-prototype 字典：任意字符串键（包括 __proto__ / constructor）都只是自有数据键。 */
const dictionary = () => Object.create(null)

function copyInto(target, source) {
  for (const key of Object.keys(source)) {
    Object.defineProperty(target, key, {
      value: source[key], enumerable: true, writable: true, configurable: true,
    })
  }
  return target
}

/** 空状态：字段与任务约定一致，四个字典均为 null-prototype。 */
export function emptyRegistry() {
  return { skills: dictionary(), uses: dictionary(), feedback: dictionary(), ops: dictionary() }
}

function corrupt(message) {
  return new SkillRegistryError('REGISTRY_CORRUPT', `技能注册表损坏：${message}`)
}

/** 把任意对象规范成合法状态（拒绝未知顶层字段，四个容器重建为 null-prototype）。 */
function normalizeState(value) {
  if (!isRecord(value)) throw corrupt('顶层不是对象')
  if (Object.keys(value).some(k => !CONTAINERS.includes(k))) throw corrupt('未知存储格式')
  const out = emptyRegistry()
  for (const key of CONTAINERS) {
    if (!Object.hasOwn(value, key)) throw corrupt('缺少存储区')
    const src = value[key]
    if (!isRecord(src)) throw corrupt(`${key} 不是对象`)
    copyInto(out[key], src)
  }
  for (const name of Object.keys(out.skills)) {
    const skill = out.skills[name]
    if (!isRecord(skill)) throw corrupt(`技能 ${name} 的记录不是对象`)
    if (!Array.isArray(skill.versions)) {
      throw corrupt(`技能 ${name} 的 versions 不是数组`)
    }
    if (skill.name !== name || !['catalog','reference'].includes(skill.delivery)) throw corrupt('技能名或投递属性不匹配')
    const versions = new Set()
    for (const v of skill.versions) {
      if (!isRecord(v) || !Number.isSafeInteger(v.version) || v.version < 1 || versions.has(v.version) ||
          typeof v.body !== 'string' || typeof v.description !== 'string' ||
          !['formal','pending','rejected','retired'].includes(v.status)) throw corrupt('版本重复或字段无效')
      versions.add(v.version)
    }
  }
  return out
}

async function readStateFile(file) {
  let raw
  try {
    if (!(await fs.lstat(file)).isFile()) throw corrupt('拒绝非普通文件')
    raw = await fs.readFile(file, 'utf8')
  } catch (e) {
    if (e?.code === 'ENOENT') return emptyRegistry()
    throw new SkillRegistryError('REGISTRY_READ_FAILED', `技能注册表读取失败（${e?.code || e?.message || 'UNKNOWN'}）`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw corrupt('不是合法 JSON')
  }
  return normalizeState(parsed)
}

let providerParserPromise = null
async function resolveLegacyParser(options) {
  if (typeof options?.parseSkillFile === 'function') return options.parseSkillFile
  if (!providerParserPromise) providerParserPromise = import('./skill-provider.js')
  const provider = await providerParserPromise
  if (typeof provider.parseSkillFile !== 'function') throw new SkillRegistryError('LEGACY_PARSER_UNAVAILABLE', '旧技能解析器不可用')
  return provider.parseSkillFile
}

const sha256 = (text) => crypto.createHash('sha256').update(String(text ?? '')).digest('hex')

function relPosix(fromDir, file) {
  return path.relative(fromDir, file).split(path.sep).join('/')
}

/** 旧 versions/ 下的历史快照只清点（文件名 + 哈希），不导入成版本、不猜父子链。 */
async function inventoryLegacyHistory(dataDir, skillDir, onWarn) {
  const vdir = path.join(skillDir, 'versions')
  let entries
  try {
    if (!(await fs.lstat(vdir)).isDirectory()) return []
    entries = await fs.readdir(vdir, { withFileTypes: true })
  } catch (e) {
    if (e?.code === 'ENOENT') return []
    onWarn(`旧技能历史目录读取失败（${vdir}）：${e?.message || e}`)
    return []
  }
  const out = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue
    const file = path.join(vdir, entry.name)
    try {
      const [raw, st] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)])
      out.push({ file: relPosix(dataDir, file), sha256: sha256(raw), mtimeMs: Math.floor(st.mtimeMs) })
    } catch (e) {
      onWarn(`旧技能历史快照读取失败（${file}）：${e?.message || e}`)
    }
  }
  return out
}

/** 扫描旧技能目录，返回可导入的技能条目（只读；不写、不覆盖旧文件）。 */
async function scanLegacySkills(dataFile, options, onWarn, existing = null) {
  const dataDir = path.dirname(path.resolve(dataFile))
  const root = skillsRootFor(path.resolve(dataFile))
  let entries
  try {
    if (!(await fs.lstat(root)).isDirectory()) { onWarn('跳过链接或异常技能根目录'); return [] }
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (e) {
    if (e?.code === 'ENOENT') return []
    throw new SkillRegistryError('LEGACY_READ_FAILED', `旧技能目录读取失败（${e?.code || e?.message || 'UNKNOWN'}）`)
  }
  const candidates = entries
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
  const out = []
  const seen = new Set()
  let parse = null
  for (const entry of candidates) {
    const dir = path.join(root, entry.name)
    const file = path.join(dir, 'SKILL.md')
    let raw
    let st
    try {
      st = await fs.lstat(file)
      if (!st.isFile()) { onWarn('跳过非普通旧技能文件'); continue }
      raw = await fs.readFile(file, 'utf8')
      if (hasSecret(raw)) { onWarn('跳过疑似含凭据的旧技能'); continue }
    } catch (e) {
      if (e?.code === 'ENOENT') continue // 目录存在但没有 SKILL.md：与旧 provider 一样跳过
      onWarn(`跳过旧技能 ${file}：${e?.message || e}`)
      continue
    }
    if (!parse) parse = await resolveLegacyParser(options)
    let parsed
    try {
      parsed = parse(raw, file)
    } catch (e) {
      onWarn(`跳过旧技能 ${file}：${e?.message || e}`)
      continue
    }
    const name = parsed?.name
    if (typeof name !== 'string' || !name) { onWarn(`跳过旧技能 ${file}：缺少 name`); continue }
    if (seen.has(name)) { onWarn(`跳过重复的旧技能名 ${name}：${file}`); continue }
    seen.add(name)
    // registry 已有同名条目：不再读它的历史快照（已有条目优先，退役不被复活）
    if (existing && Object.hasOwn(existing, name)) continue
    const historyFiles = await inventoryLegacyHistory(dataDir, dir, onWarn)
    out.push({
      name,
      skill: {
        name,
        delivery: 'catalog',
        legacy: true,
        versions: [{
          version: 1,
          parent: null,
          status: 'formal',
          body: String(parsed.content ?? ''),
          description: String(parsed.description ?? ''),
          reason: 'legacy-directory',
          origin: 'legacy',
          createdAt: Number.isFinite(st.mtimeMs) ? Math.floor(st.mtimeMs) : Date.now(),
          legacy: true,
          legacySnapshot: {
            file: relPosix(dataDir, file),
            raw,
            sha256: sha256(raw),
            mtimeMs: Math.floor(st.mtimeMs),
            historyFiles,
          },
        }],
      },
    })
  }
  return out
}

/** 把旧技能并入状态：只有 registry 里没有同名条目时才导入（已有条目优先，退役不被复活）。 */
async function mergeLegacy(state, dataFile, options, onWarn) {
  const legacy = await scanLegacySkills(dataFile, options, onWarn, state.skills)
  for (const { name, skill } of legacy) {
    if (Object.hasOwn(state.skills, name)) continue
    state.skills[name] = skill
  }
  return state
}

/**
 * 读注册表（不加锁：写方用原子替换，读到的总是完整旧版或新版）。
 * 缺失 = 空状态；损坏 = 抛 REGISTRY_CORRUPT（绝不替用户重置未知状态）。
 * 旧技能在内存里惰性并入，本函数不写盘。
 *
 * @param {string} dataFile 记忆库路径（registry 侧车 = dataFile + '.skills.json'）
 * @param {{parseSkillFile?: Function, onWarn?: Function}} [options]
 */
export async function readRegistry(dataFile, options = {}) {
  requireDataFile(dataFile)
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : () => {}
  const state = await readStateFile(skillRegistryFile(dataFile))
  return mergeLegacy(state, dataFile, options, onWarn)
}

/** 同进程按 registry 文件排队：否则同进程的并发写会各自抢同一把文件锁。 */
const tails = new Map()
async function withProcessQueue(key, fn) {
  const previous = tails.get(key) ?? Promise.resolve()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const tail = previous.catch(() => {}).then(() => gate)
  tails.set(key, tail)
  await previous.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }
}

/**
 * 唯一写入口：加锁 → 重新读盘（含旧技能惰性并入）→ 同步回调改草稿 → 原子写盘。
 * - syncFn 必须是同步函数；返回 Promise / 抛异常 → 不写盘并抛错。
 * - 成功返回 syncFn 的返回值；写后 readRegistry 可读回（含 legacy 快照固化）。
 * - 锁拿不到不降级：抛 REGISTRY_LOCK_FAILED，绝不无锁覆盖。
 *
 * @param {string} dataFile
 * @param {(draft: object) => unknown} syncFn
 * @param {{parseSkillFile?: Function, onWarn?: Function, lockOptions?: object}} [options]
 */
export async function changeRegistry(dataFile, syncFn, options = {}) {
  requireDataFile(dataFile)
  if (typeof syncFn !== 'function') {
    throw new SkillRegistryError('REGISTRY_BAD_CALLBACK', 'changeRegistry 需要同步回调函数')
  }
  const file = skillRegistryFile(dataFile)
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : () => {}
  return withProcessQueue(file, async () => {
    const lock = await acquireLock(file, { ...DEFAULT_LOCK_OPTIONS, ...(options.lockOptions || {}), onWarn })
    if (!lock.ok) {
      throw new SkillRegistryError('REGISTRY_LOCK_FAILED', `技能注册表被占用或锁不可用（${lock.reason || 'LOCK'}）`)
    }
    try {
      const state = await readStateFile(file)
      const draft = await mergeLegacy(state, dataFile, options, onWarn)
      const result = syncFn(draft)
      if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
        throw new SkillRegistryError('REGISTRY_ASYNC_CALLBACK', 'changeRegistry 的回调必须同步：不支持返回 Promise，未写盘')
      }
      const next = normalizeState(draft)
      try {
        await atomicWriteFile(file, JSON.stringify(next, null, 2) + '\n', () => assertLockHeld(lock))
      } catch (e) {
        throw new SkillRegistryError('REGISTRY_WRITE_FAILED', `技能注册表写入失败（${e?.code || e?.message || 'UNKNOWN'}）`)
      }
      return result
    } finally {
      await releaseLock(file, lock)
    }
  })
}
