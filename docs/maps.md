# 目录 Map 与固定证据｜1.8.3

**升级会影响共用同一指针库的所有实例。** 已有 Ref 的读取和换址不升级。首次创建全局 Map 时，v1 升至 v2；首次新建会话 Ref 或 Map 时，v1/v2 升至 v3。只读不会升级。旧客户端拒绝不支持的版本，仍能按 UUID 读记忆。先用副本验证。

## 一个入口，多个键

Ref 指向一个目标。Map 下的每个键各自指向一个目标。目录名及键区分大小写、按 NFC 规范化，目标只能是已有记录的 UUID，不支持相互嵌套。不要用相同的名称把 Ref 改成 Map。

以下示例在同一会话的新目录执行。`A`、`B`、`C` 是三条已落盘记忆的实际 UUID。每次全新演示都换一个地址和操作号前缀。

```js
const id = 'ptr:session/示例/线程'
const apply = async args => {
  const r = await tools.mnemos_pointer({id, ...args})
  if (!r.ok) throw new Error(r.code)
  return r
}
await apply({action:'create',type:'map',opId:'demo-init'})
const one = await apply({action:'put',key:'视频',target:A,expectedKeyRev:0,opId:'demo-v'})
const two = await apply({action:'put',key:'数学',target:B,expectedKeyRev:0,opId:'demo-m'})
await apply({action:'put',key:'视频',target:C,expectedKeyRev:one.keyRev,opId:'demo-v2'})
const current = await tools.mnemos_open({id:id+'#视频'})
const earlier = await tools.mnemos_open({id:id+'@'+two.rev+'#视频'})
if (current.id !== C || earlier.id !== A) throw new Error('未确认')
```

两次写“视频”之间有人更新了“数学”。`one.keyRev` 仍可用于更新“视频”，因为另一个键没有消耗这个键的版本。`two.rev` 固定的是整张目录当时的状态。

| 操作 | 必要输入 | 结果或失败处理 |
|---|---|---|
| `create` | `type:"map"`，`opId` | 空表从 `rev:1` 开始，无 `target`。 |
| `inspect` | 基础名，可带 `key` | 查询当前状态。键缺失时，`KEY_MISSING` 和 `currentKeyRev` 区分未出现与已删除。 |
| `put` | `key`，`target`，`expectedKeyRev`，`opId` | 首写用 0。`CONFLICT` 先检查当前内容，再决定是否以新操作号重做。 |
| `remove` | `key`，`expectedKeyRev`，`opId` | 只解除映射，不删正文。重建用删除后的键版本，不能重置为 0。 |
| `history` | 基础名，可带 `limit` | 最近的已提交事件，不是正文副本。 |
| `close` | `expectedRev`，`opId` | 整体停用，地址不复用；旧修订仍按现有权限和目标状态核验。 |

校验比较的是提交时的状态。丢回执时，用**同主体、同操作号和原参数**重试。不要把冲突当成上一次已成功，也不要为未知结果直接换操作号。

## 浏览和翻页

`mnemos_open({id,limit:10})` 或 `mnemos_pointer({action:"list",id,limit:10})` 返回 `kind:"collection"`。目录按键的最近变动由新到旧排列。`rev` 是目录快照修订，`items[].rev` 是这一键最后一次写入对应的目录修订，`items[].keyRev` 是独立键版本。

翻下一页时保留原始 `id`，传 `cursor:上一页.nextCursor`。默认 10 项，最多 30 项。按 `hasMore` 判断是否继续，不能只看 `truncated`。后者表示受摘要或字符预算影响。若游标失效，从首屏重新开始；不能把两轮结果拼成同一版本。

目录页固定的是映射，不保证正文或权限不变。已删除的键不列出。目标作废、硬删等状态须按项检查。摘要不等于原文；用 `@修订#键` 查看该页所指的实际记忆。外部来源不因改指而升级。

## 权限与任务取证

- 全局目录的所有键都允许同库已识别会话读写，无需配置名单。会话目录的短名只由所属会话解析、写入。新建会话目录通过 `ptr:session-id/<pointerId>` 提供只读访问，包括目录、历史、翻页及 `@修订#键`。旧会话目录仍不公开。
- 指针不是保密机制。不要在键名、操作号、原因或摘要里放秘密。任务域只支持[公共讨论日志](task-logs.md)，不支持任务目录。可以[保存并挂接](attachments.md)到已有目录键或讨论区。
- `mnemos_task_cite({taskId,ids:["ptr:global/资料@8#定义"]})` 或 `mnemos_task_done({taskId,text,memoryId:"ptr:global/成果@2"})`。这里的修订是示例。Ref 要指明修订；目录可选现行键或固定键，不能提交整表或会话地址。里程碑仍需目标属于本任务。
- 图中固定当时的映射、目标 UUID、版本和正文校验值。目录以后改指不会替换这份证据。打开图时检查 `TARGET_CHANGED`、`TARGET_DEPRECATED` 或 `TARGET_MISSING`。保留校验值不等于归档正文；要保留原件，单独保存经授权的不可变记录。

## 试点与回退

1. 停止所有共用该库的写入者，备份主库、墓碑、指针库和配套日志。只在副本上确认全部客户端可以识别新格式。
2. 新建目录，按线程写入保留会话来源、下一步和验收标准的卡片。用固定修订逐项核对，确认没有遗漏或重复。旧 Ref 暂留，切换身份入口另行审批。
3. 检查副本时运行 `node scripts/memory-integrity-check.mjs <记忆副本路径> --json`。全局窗口入口必须是现行映射，不能是空目录、固定旧版本或有坏项的目录。
4. 回退时停止新写，在仍能读当前格式的环境中固定当前目录修订。将所有线程的最新 UUID 和来源写入普通窗口卡并逐一核对。切回旧入口之前，先用仅支持 UUID 的客户端核对这张卡。旧客户端可能拒读新版库，不要改版本号、删除库或用旧备份覆盖后续写入。

与旧版相同，主记忆和映射不是联合事务。目录不是消息队列；严格快照会多读主库，实际大库开销仍需单独评估。

## 运行和回收边界

- 先让主库正常初始化。主记忆文件缺失或损坏时，即使要建空目录也会拒绝。
- 活读的原目标失效即停止。获准的单键历史读取可显示仍可见的已作废记录，但不能把它作为新任务证据。目录页不为失效目标返回 UUID 或摘要。
- 图中固定引用同时保留 `targetVersion` 和 `digest`。校验忽略访问时间及冷热层，正文等业务字段变化仍会报警。任务图读取采用只读投影，不再因访问时间更新而回写旧图。
- 自动清扫临时卡和验证记录前，会在主库写锁内核对所有任务图。已固定的目标不会因普通清扫而删掉。显式硬删仍然生效；缺少权限或记录时不能恢复正文。
- 保留历史和检查事件连续性会增大库和校验开销。指针数据与主记忆仍是两个文件；遇到并发冲突时重新读取，不要盲目重试写入。
