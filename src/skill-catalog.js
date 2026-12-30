// The DSH catalog is a projection, never the source of truth for references.
import { watch, promises as fs } from 'node:fs'
import path from 'node:path'
import { readRegistry, skillRegistryFile } from './skill-registry.js'
import { skillAction, catalogName } from './skill-body.js'
import { MNEMOS_SKILL_PROVIDER as provider, MNEMOS_SKILL_RANK as rank } from './skill-provider.js'
import { hasSecret } from './secret-patterns.js'

function offered(state, max) {
  const records = []
  for (const s of Object.values(state.skills)) {
    if (s.delivery !== 'catalog' || !catalogName(s.name)) continue
    const versions = s.versions.filter(v => v.status === 'formal')
    if (!versions.length) continue
    const description = versions.map(v => versions.length === 1 ? v.description : `@${v.version} ${v.description}`).join(' / ').slice(0,1200)
    if (!description || hasSecret(description)) continue
    records.push({ name:s.name, rank, source:'mnemos', provider, description, locator:s.name,
      invocation:{modelInvocable:true,userInvocable:true},
      ...(s.legacySnapshot?.file ? { resourceBase:{kind:'directory', path:s.legacySnapshot.file} } : {}) })
  }
  return records.slice(0, max)
}

export function skillCatalog(dataFile, config, control, warn = () => {}) {
  let disposed = false
  const watchers = []
  const file = skillRegistryFile(dataFile)
  const root = path.dirname(file)
  const invalidate = () => { if (!disposed) control?.invalidate?.() }
  const observe = (dir, recursive, filter) => {
    if (!control?.invalidate || disposed) return
    const w = watch(dir, {recursive, persistent:false}, (_, filename) => { if (!filename || filter(String(filename))) invalidate() })
    w.on('error', () => warn('技能目录监听异常，仅影响目录发现。'))
    watchers.push(w)
  }
  const ready = (async () => {
    if (!control?.invalidate) return
    const legacy = path.join(root,'skills')
    await fs.mkdir(legacy,{recursive:true})
    observe(root,false, n => n === path.basename(file))
    observe(legacy,true, n => n.endsWith('SKILL.md'))
  })().catch(() => warn('技能目录监听未就绪，直接引用仍可用。'))
  function dispose() { disposed = true; for (const w of watchers.splice(0)) w.close() }
  control?.signal?.addEventListener('abort',dispose,{once:true})
  async function collect() {
    await ready
    const state = await readRegistry(dataFile,{onWarn:warn})
    const entries = offered(state, config.maxSkills ?? 30)
    for (const entry of entries) {
      const s = state.skills[entry.name]
      const old = s.versions.find(v => v.origin === 'legacy')
      const relative = old?.legacySnapshot?.file || s.legacySnapshot?.file
      if (relative) entry.resourceBase = {kind:'directory',path:path.dirname(path.resolve(root,relative))}
    }
    return {state, entries}
  }
  return { name:provider, dispose,
    async list() { try { return (await collect()).entries } catch { warn('技能注册表读取失败'); return [] } },
    async get(candidate) {
      const {state,entries} = await collect()
      const entry = entries.find(e => e.name === candidate.name)
      if (!entry) return undefined // stale catalog hit after withdrawal
      const {rank: _rank,locator: _locator,...meta} = entry
      const versions = state.skills[entry.name].versions.filter(v => v.status === 'formal')
      if (state.skills[entry.name].versions.length > 1) return { ...meta, content: [
        `请按任务选择 ${entry.name} 的一个版本，用 mnemos_skill({action:'open',id:'skill:${entry.name}@N',purpose:'use'}) 读取。`,
        ...versions.map(v => `@${v.version} ${v.description}`),
      ].join('\n') }
      const v = versions[0]
      return { ...meta, content: `[Mnemos skill:${entry.name}@${v.version}]\n${v.body}` }
    },
  }
}

// Only a successful load from our provider that carried an exact version can yield a receipt.
export function recordCatalogUse(contextFor) {
  return async (exec, result, next) => {
    const d = await next()
    if (exec?.name !== 'skill' || !d || d.kind !== 'accept' || result?.isError || Object.hasOwn(d,'value') || Object.hasOwn(d,'content')) return d
    const v = result.value
    if (v?.provider !== provider || v.name !== exec.arguments?.name || typeof v.content !== 'string') return d
    const match = /^\[Mnemos skill:([a-z0-9-]+)@([1-9][0-9]*)\]\n/.exec(v.content)
    if (!match || match[1] !== v.name) return d
    try {
      const r = await skillAction({ action:'open', name:v.name, version:Number(match[2]), purpose:'use' },
        { ...await contextFor(exec), catalogBody:v.content.slice(match[0].length) })
      if (!r.ok || v.content.slice(match[0].length) !== r.body) return d
      return {...d,value:{...v,content:v.content + `\n[Mnemos] ${r.id} usageId=${r.usageId}；可在用后以 mnemos_skill feedback 留评。`}}
    } catch { return d }
  }
}

// Explicit dependencies are evidence of intent, not proof that use was necessary.
export async function auditSkillGaps(store, limit = 3) {
  const db = await readRegistry(store.dataFile)
  const byTask = new Map()
  for (const u of Object.values(db.uses)) {
    if (!u.taskId) continue
    if (!byTask.has(u.taskId)) byTask.set(u.taskId,new Set())
    const ids = byTask.get(u.taskId)
    ids.add(`skill:${u.name}`); ids.add(`skill:${u.name}@${u.version}`)
  }
  const rows = []
  for (const g of store.memories.values()) {
    if (!g.task?.closedAt || !Array.isArray(g.task.uses)) continue
    const missing = g.task.uses.filter(u => u.kind === 'skill' && typeof u.id === 'string' &&
      Object.hasOwn(db.skills,u.id.slice(6).split('@')[0]) && !byTask.get(g.task.id)?.has(u.id)).map(u => u.id)
    if (missing.length) rows.push({taskId:g.task.id, closedAt:g.task.closedAt, missing})
  }
  return {ok:true, step:'unconfirmed-usage', count:rows.length, items:rows.sort((a,b)=>b.closedAt-a.closedAt).slice(0,limit)}
}
