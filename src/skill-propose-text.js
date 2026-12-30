/**
 * `mnemos_propose_skill` 的**面向模型的文本**（工具描述 + 回执）。
 *
 * 为什么单独一个模块（而不是写在 index.js 里）：
 *   · F-9 的验收是「工具描述**不再含劝退表述**」—— 而 `index.js` 顶层 import 了宿主注入的
 *     peerDependency `@deepseek-ai/schemastery`（本机插件目录没有 node_modules）→
 *     纯 node 下**根本加载不了**（实测 `ERR_MODULE_NOT_FOUND`），描述文本就断言不到、
 *     只能靠"我记得改过"。所以正文放在无依赖的模块里，index.js 只负责消费它。
 *   · F-11 的验收是「达上限时回执要说明、不静默」—— 回执文本同理必须可断言。
 *   · 纪律层的教训：**凡"靠模型自觉/靠人记得"的地方都会以同一方式失败**，
 *     所以把"描述写了什么"从"我记得写过"下沉成"测试能扫到"。
 */
import { SOURCE_REF_FORMAT_HINT } from './skill-source-ref.js'

/**
 * 工具描述只说明旧入口的兼容参数与去向：内部来源转存技能体 pending，
 * 外部改写仍先暂存到 skill-proposals/。新任务应优先使用技能体入口。
 */
export const PROPOSE_SKILL_DESCRIPTION =
  '旧版技能提案兼容入口。何时该用：旧调用或脚本仍依赖旧参数时；新任务优先用 mnemos_skill 的 save/list/open。' +
  '保留参数：name、description、body、origin、events、source、counterexample（反例）、positiveCase（正例）、why。' +
  '内部来源 failure-fixed / memory-recurring 会转存为技能体 pending 版本，不直接转正；回执看 verdict:"saved"、id、version、status。' +
  'memory-recurring 现在只需至少 1 个真实事件，不要求跨会话。' +
  'external-rewrite 仍先落 skill-proposals/ 暂存，保留前需用户同意，不自动进入技能目录。' +
  'createWriteBack=false 禁止新接口创建，旧提案仍可暂存；maxSkills 只限制投递上限，不限制保存。' +
  '旧参数的反例来源格式仍按 ' + SOURCE_REF_FORMAT_HINT + ' 兼容；新入口走技能体保存与异步评审。'

/**
 * 回执文本（工具结果给模型看的那几行）。★ 每个分支都必须**说明去向与原因** ——
 * "没进目录"却不说为什么，是这一层最容易出现的静默失败。
 */
export function renderProposeSkillResult(v) {
  const lines = []
  const verdict = v?.verdict
  if (verdict === 'saved') {
    const id = v.id || (v.name && Number.isSafeInteger(v.version) ? `skill:${v.name}@${v.version}` : '')
    lines.push(`已转为技能体待评审版本${id ? `：${id}` : ''}`)
    const meta = []
    if (Number.isSafeInteger(v.version)) meta.push(`版本 ${v.version}`)
    if (v.status) meta.push(`状态 ${v.status}`)
    if (meta.length) lines.push(`（${meta.join('，')}；保存后即可按名和版本引用，保存不等于转正）`)
  } else if (verdict === 'created') {
    lines.push(`已创建技能：${v.path}`)
    lines.push('（历史回执：曾写入目录；当前可用性请另行核对；下一次同名的提议会被直接拒，修订请走评审流程）')
  } else if (verdict === 'proposed') {
    if (v.requiresUserConsent) {
      lines.push(`外部来源：已验证并暂存，但**未进技能目录**：${v.path}`)
      lines.push(
        '（保留需用户确认；请先问用户，不要自己移入技能根。用户同意后再由维护者核对来源并处理，配置开关不代替许可）'
      )
    } else {
      lines.push(`验证通过，但写回关闭 → 已暂存：${v.path}`)
      lines.push('（未进技能目录，暂不影响行为；确认后把 createWriteBack 设为 true，或手动移入技能根）')
    }
  } else if (verdict === 'capped') {
    lines.push(`验证通过，但技能目录已达上限 ${v.capLimit} 个 → 已暂存：${v.path}`)
    lines.push(
      `（未入目录，暂不影响行为；请人工清理技能目录里的 ${v.existingCount} 个技能后再重提，` +
        '或调大 maxSkills 配置。本条提议没有丢，就一直放在暂存区）'
    )
  } else {
    lines.push(`未创建：${v.reason || ''}`)
  }
  if (v?.origin) lines.push(`来源类型：${v.origin}`)
  if (v?.externalSource) lines.push(`外部来源：${v.externalSource.kind} · ${v.externalSource.ref}`)
  if (v?.origin === 'memory-recurring' && Number.isFinite(v.eventsCount)) {
    lines.push(`记忆事件：${v.eventsCount} 个（已按记忆 id 解析）`)
  }
  if (v?.missing && v.missing.length) lines.push(`缺少：${v.missing.join('、')}`)
  if (verdict !== 'rejected' && v?.reason) lines.push(`验证意见：${v.reason}`)
  if (v?.sourceNotVerified) lines.push(`来源未核实（已降级通过）：${v.sourceNotVerified}`)
  return lines
}
