// Legacy proposal adapter: internal methods enter the same registry. External drafts stay staged.
import { createHash } from 'node:crypto'
import { parseSourceRef, resolveSourceRef } from './skill-source-ref.js'
import { hasSecret } from './secret-patterns.js'
import { createSkill } from './skill-review.js'
import { skillAction, skillName } from './skill-body.js'

const reject = reason => ({ok:false, verdict:'rejected', reason})
export async function submitLegacy(a, ctx, legacy) {
  if (!ctx?.sessionId || ctx.canWrite === false) return reject('无写入权限')
  if (!skillName(a?.name) || typeof a.body !== 'string' || typeof a.description !== 'string') return reject('无效名称或正文')
  if (hasSecret(JSON.stringify(a))) return reject('疑似含凭据，请脱敏')
  const origin = a.origin ?? 'failure-fixed'
  if (!['failure-fixed','memory-recurring','external-rewrite'].includes(origin)) return reject('未知来源')
  if (a.source && origin !== 'external-rewrite') return reject('外部来源需单独审核')
  if (origin === 'external-rewrite' || !ctx.createWriteBack) {
    // Never turn an external draft into an executable by a configuration shortcut.
    return createSkill({...legacy, writeBack:false, externalWriteBack:false}, a)
  }
  const evidence = []
  if (origin === 'memory-recurring') {
    if (!Array.isArray(a.events) || !a.events.length || a.events.length > 30) return reject('至少提供一条可追溯事件')
    await ctx.store.ensureLoaded()
    for (const id of new Set(a.events)) {
      const m = ctx.store.memories.get(id)
      if (!m || m.supersededBy || ['deprecated','external'].includes(m.source)) return reject('事件不存在、已作废或为外部来源')
      evidence.push('内部事件：' + id)
    }
  } else {
    const ref = parseSourceRef(a.counterexample || '')
    if (!ref.ok || !a.positiveCase?.trim()) return reject('失败修复需要可追溯的反例和正例')
    const source = await resolveSourceRef(ref,{session:ctx.session})
    if (!source.verified || source.exists !== true) return reject('无法找到失败事件')
  }
  if (a.counterexample) evidence.push('反例：'+a.counterexample)
  if (a.positiveCase) evidence.push('正例：'+a.positiveCase)
  const opId = 'legacy-' + createHash('sha256').update(JSON.stringify(a)).digest('hex')
  const r = await skillAction({action:'save',name:a.name,description:a.description,body:a.body,
    ...(a.why ? {why:a.why} : {}),evidence:evidence.join('\n'),opId}, {...ctx,compatOrigin:origin})
  return r.ok ? {ok:true,verdict:'saved',id:r.id,version:r.version,status:r.status,origin} : reject(r.reason)
}
