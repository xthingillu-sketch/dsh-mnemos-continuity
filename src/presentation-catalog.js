/**
 * 按需呈现的工具目录：哪些旧名/低频工具不再常驻 PTC SDK 声明，以及按用途搜索用的短注。
 *
 * 只做“展示面”的名单与用途文字。没有删除注册、没有限制调用、没有改权限；
 * 工具是否可用始终由当前作用域的注册表（ctx.tools.getRegistration）决定。
 */

/** Mnemos 低频维护入口：只从常驻声明移出，仍注册可调。 */
export const LOW_FREQUENCY_TOOLS = Object.freeze([
  'mnemos_constitution',
  'mnemos_curate',
  'mnemos_maintenance_list',
  'mnemos_heartbeat',
  'mnemos_heartbeat_toggle',
  'mnemos_propose_skill', 'mnemos_skill',
])

/** 旧别名：新入口已承接（mnemos_task / mnemos_recall），仍注册但不主动展示。 */
export const OLD_NAME_ALIASES = Object.freeze([
  'mnemos_dormant',
  'mnemos_delete',
  'mnemos_task_open',
  'mnemos_task_update',
  'mnemos_task_cite',
  'mnemos_task_done',
  'mnemos_task_close',
])

/** 宿主低频入口：定时任务、插件管理与原生 fork；隐藏但可用 discover/describe 查到。 */
export const HOST_DEFERRED_TOOLS = Object.freeze([
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'plugin_manager',
  'subagent_fork',
])

/** 已被 mnemos_agent 承接的宿主派工入口：隐藏且不主动列入索引；按名 describe 仍可取真实契约。 */
export const HOST_REPLACED_TOOLS = Object.freeze([
  'subagent',
  'list_agents',
  'list_subagent_models',
])

/** 默认从 tools:sdk 常驻声明中移除的名字（注册、权限与调用链保持原样）。 */
export const DEFAULT_HIDDEN_TOOLS = Object.freeze([
  ...LOW_FREQUENCY_TOOLS,
  ...OLD_NAME_ALIASES,
  ...HOST_DEFERRED_TOOLS,
  ...HOST_REPLACED_TOOLS,
])

/** 合并后的稳定入口：即使没有 setTools 分类，也按用途收录（实际可见性仍实时查询作用域）。 */
const ENTRY_TOOLS = Object.freeze([
  'mnemos_task',
  'mnemos_task_gate',
  'mnemos_task_handoff',
  'mnemos_agent',
  'mnemos_work',
])

/** 常驻用途提示，接在 mnemos_service 描述末尾；不写任何隐藏工具名。 */
export const GATEWAY_INDEX_NOTE = '网关索引：用 action:"discover" 按用途找工具，action:"describe" 取当前作用域真实调用契约；契约只返回、不执行，查到后按原工具名调用，权限不变。可按用途：读取宪法、整理身份与经验、把可复用的方法提议为新技能、查看维护清单、运行心跳维护、创建和管理定时任务（创建或修改须用户明确授权，委派子代理不能用）、管理插件、从已有上下文分叉、派工与查看子代理及模型、推进与收尾任务图、会话降权与真删、写入和召回记忆等。旧名仍可调用，不主动展示。'

const PURPOSE_ROWS = {
  mnemos_constitution: ['读取宪法：身份、边界、红线（只读）', ['宪法', '红线', '身份', '边界', '只读']],
  mnemos_curate: ['整理身份或经验摘要，可能应用变更', ['整理', '身份', '经验', '摘要', 'curation']],
  mnemos_maintenance_list: ['查看维护清单：只读列出启用的心跳维护项', ['查看维护清单', '维护清单', '心跳', '维护项', 'maintenance']],
  mnemos_heartbeat: ['立即运行已启用的心跳维护（会改写存储，非查询）', ['心跳', '维护', '运行', 'heartbeat']],
  mnemos_heartbeat_toggle: ['查看心跳开关；传 enabled 打开或休眠', ['心跳', '开关', '休眠', 'heartbeat']],
  mnemos_skill: ['技能体：保存、选版、引用、评价、作废与投递', ['技能体','版本链','保存技能','技能评价','技能引用','skill']],
  mnemos_propose_skill: ['把可复用的方法提议为新技能（旧接口）', ['把可复用的方法提议为新技能', '技能提案', '技能', '提案', 'propose_skill']],
  schedule_create: ['创建和管理定时任务：新建（需用户明确授权；委派子代理不能用）', ['创建和管理定时任务', '定时任务', '定时', '提醒', 'schedule']],
  schedule_edit: ['修改、暂停、恢复或删除定时任务', ['创建和管理定时任务', '定时任务', '定时', '修改', '暂停', '恢复', '删除', 'schedule']],
  schedule_list: ['列出定时任务（含其他会话创建的）', ['创建和管理定时任务', '定时任务', '定时', '列表', 'schedule']],
  schedule_view: ['查看单个定时任务', ['创建和管理定时任务', '定时任务', '定时', '详情', 'schedule']],
  plugin_manager: ['管理插件与包：列表、启停、安装、移除（需危险权限）', ['插件管理', '插件', '安装', '移除', 'bundle']],
  subagent_fork: ['从已有上下文分叉出子代理（原生 fork 契约；mnemos_agent 的 fork 不可靠时用）', ['从已有上下文分叉', '分叉', 'fork', '子代理', '已有上下文', '上下文']],
  mnemos_task: ['整合任务图入口：open/update/cite/done/close', ['任务图', '开图', '里程碑', '收尾', 'task']],
  mnemos_task_gate: ['任务评审闸门：指派评审、提交、裁决', ['任务图', '评审', '闸门', 'gate']],
  mnemos_task_handoff: ['执行者签名交接，返回 handoffId', ['任务图', '交接', '签名', 'handoff']],
  mnemos_agent: ['创建或复用子代理、查名单与模型', ['派工', '子代理', '名单', '模型', 'agent']],
  mnemos_work: ['工作空间：按会话建、切换、挂起、恢复、结束、续接', ['工作空间', '会话', '切换', '续接']],
  mnemos_recall: ['召回记忆；整合会话降权与真删（dormant/delete）', ['召回', '检索', '降权', '删除', 'dormant', 'delete']],
  mnemos_remember: ['写入或挂接记忆', ['记忆', '写入', '保存', 'remember']],
  mnemos_open: ['打开记忆、指针或任务图详情', ['打开', '详情', '记忆', '任务图']],
  mnemos_pointer: ['维护指针 Ref/Map/Log 地址', ['指针', '地址', '地图', '讨论']],
  mnemos_consolidate: ['归档本会话短时记录为长期摘要', ['归档', '合并', '摘要', 'consolidate']],
  mnemos_validate: ['用无工具独立模型核对材料', ['验证', '核对', '外部', 'validate']],
  mnemos_service: ['用法手册、外部服务网关与工具发现', ['网关', '帮助', '发现', '服务', 'service']],
  mnemos_deprecate: ['作废旧记忆（保留历史，不删除）', ['作废', '废弃', '记忆', 'deprecate']],
}

/** 目录中的静态发现名单（不含旧别名与被替代宿主名）。 */
export const STATIC_DISCOVERABLE_TOOLS = Object.freeze([
  ...ENTRY_TOOLS,
  ...LOW_FREQUENCY_TOOLS,
  ...HOST_DEFERRED_TOOLS,
])

export function foldText(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

/** 从工具描述取一个短用途；仅作索引，完整契约由 describe 返回真实注册定义。 */
export function derivePurpose(description, name) {
  const text = String(description ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return String(name)
  const cut = text.search(/[。.;；!?！？]/)
  const head = cut > 0 ? text.slice(0, cut) : text
  return head.length > 80 ? head.slice(0, 79) + '…' : head
}

/** 用途与检索别名；未知工具用当前实测描述兜底。 */
export function purposeFor(name, description) {
  const row = PURPOSE_ROWS[name]
  if (row) return { purpose: row[0], aliases: row[1] }
  return { purpose: derivePurpose(description, name), aliases: [] }
}

/** 给出某个名字在目录中的检索语料（名字、用途、别名、实测描述）。 */
export function searchableEntry(name, description) {
  const mapped = purposeFor(name, description)
  return {
    name,
    purpose: mapped.purpose,
    aliases: mapped.aliases,
    description: String(description ?? ''),
  }
}

/** 是否被排除在主动索引之外（旧别名、被替代宿主名）；describe(tool) 不受此限制。 */
export function isHiddenFromDiscover(name) {
  return OLD_NAME_ALIASES.includes(name) || HOST_REPLACED_TOOLS.includes(name)
}
