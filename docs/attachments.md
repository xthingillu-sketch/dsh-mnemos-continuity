# 保存并挂接：中断后从哪里继续

适用：Mnemos 1.8.3。`mnemos_remember` 新增可选 `attach`。**只有 `ok:true` 才确认复合请求完成。** 不传 `attach` 的写入沿用旧回执，不建立复合日志。`attach:null` 是非法请求，不会退回普通写入。

## 入口没有更新，先判断上次发了哪种请求

- **普通保存，还没发过换址请求**：用已确认的记录 UUID，读取现有入口的修订，以新操作号执行 `set` 并回读。不要再次创建记录。
- **带 `attach` 的请求中断**：不要另发 `set`。先核对记录、现行地址和原操作回执。断线重试只用原会话、原 `opId`、原参数。不能确认时保留待处理状态。
- **不清楚是哪种情况**：先找原始请求或向发起人确认，不要只凭入口仍指向旧卡就判断未执行。

## 第一次使用

先在副本试用。保存的是一条新记忆；目标 UUID 由工具预留。不要填 `target`、会话、作者或权限。已有记忆直接用 `mnemos_pointer`，不要再复制一条。

```js
const request = {
  summary: "导出流程的当前验证结果",
  content: "用合成样本检查日期列；下次先复测跨月样本。",
  tags: ["导出", "复测"],
  attach: {
    action: "create", type: "ref", id: "ptr:session/试验/当前",
    opId: "export-check-1"
  }
}
const result = await tools.mnemos_remember(request)
if (result.ok === true) {
  const current = await tools.mnemos_open({id: request.attach.id})
  // 核实 current.found 和 current.id === result.memoryId 后再考虑停用旧入口。
}
```

这是会话地址示例。换成下表中的 `attach` 时，同步调整会话权限、操作号和前置版本。`T` 表示当前任务号。管理地址只填基础名，不带 `@` 或 `#`。

| 动作 | `attach` 示例 | 先核实 |
|---|---|---|
| 新建 [Ref](pointers.md) | `{action:"create",type:"ref",id:"ptr:session/试验/当前",opId:"export-check-1"}` | 地址未占用 |
| 更新 Ref | `{action:"set",id:"ptr:session/试验/当前",expectedRev:1,opId:"export-check-2"}` | 读取当前修订；不要猜版本 |
| 写 [Map](maps.md) 的一个键 | `{action:"put",id:"ptr:global/目录",key:"导出",expectedKeyRev:0,opId:"export-note-1"}` | 目录已建立，0 只用于从未写过的键 |
| 追加[任务讨论](task-logs.md) | `{action:"append",id:"ptr:task/T/discussion",opId:"reply-1",replyTo:1}` | 讨论区已建立；顶层还要 `taskId:"T",tags:["task:T"]`。非回复省略 `replyTo` |

Ref 和 Map 可加 `reason`。地址和键按 NFC 校验。外部材料用 `source:"external"` 并保留出处；还可用默认 `internal` 或 `validation`。`summary` 和 `content` 都须非空。`salience` 仍是 `low`、`normal` 或 `high`。不要把凭据写进摘要、正文、标签、路径、操作号或变更原因。

不允许身份、自传、事件字段或 `supersedes`，也不能伪造图、评审事件或签名交接。**新卡没挂上前不能作废唯一旧入口。** 真正的纠错仍走普通纠错流程。新讨论同库可读，不改变签名交接。全局同库可写；会话写一律用自己的短名，不能挂接到只读分享地址。

## 断线或收到错误

1. 保存原会话和完整请求。重试同一个 `request`，不要重算时间戳、改正文、换操作号或把旧请求投给另一会话。无后台重发。作用域为 `global`、`session` 或 `task:T`；同一作用域内，操作号按宿主会话区分，并与普通指针写入共享。不同请求必须另取操作号，**但先查清上一次是否已经生效**。
2. 成功时 `id`、`memoryId`、`attachment.targetId` 相同。`attachment` 是原操作回执，含 `pointerId`、`opId`、`rev`，按动作还可能有 `previousTarget`、`key/keyRev`、`seq/replyTo`。已经提交的旧动作可以在封写或改指后返回当时回执；不重写当前版本。用 `mnemos_open` 回读现行地址，必要时查看历史。
3. `ok:false, attachmentPending:true` 表示有可识别的预留。按 `memoryId` 回读。`memorySaved:true` 表示当时读到记录，**不等于记录有效或已挂接**。`false` 表示未确认，不能据此另写。错误不返回旧摘要或正文。
4. `ok:false, attachmentPending:false` 没有可披露的预留。可能是首次校验失败，也可能是锁忙、库损坏、权限变化或用错参数。不能推断旧操作一定没有执行。

| 代码或情形 | 下一步 |
|---|---|
| `BUSY`、等待超时、进程退出 | 等实际持锁者完成，再以同会话、同号、同参重试。不要手动删锁。 |
| `OP_REUSED` | 查原请求，包括目标地址、键、版本、来源和正文；不按新请求解释旧回执。 |
| `CONFLICT`、`CLOSED` | 先查当前对象、历史及是否封写。新卡留在原 UUID。若仍要切换且获授权，使用现存 UUID 走普通版本写，不再创建新卡。 |
| `TARGET_MISSING`、`TARGET_DEPRECATED`、`TARGET_CHANGED` | 停下，核对原 ID、墓碑、正文与来源。不能恢复删除或作废过的记录，不能自动改挂别的记录。 |
| `UNAVAILABLE` | 检查宿主会话、地址是否只读、是否有当前图发言资格。不能靠参数声明身份。全局写入无需单独授权。 |
| `STORE_UNAVAILABLE` | 停止复合写入，检查同批备份、文件完整性和本地 SQLite/硬链接支持。不要用空库替代旧库。 |

## 为什么有的中断要人工核实

流程不是跨库原子事务。持主库租约，在磁盘快照上复核授权和现有回执。预检通过才 `reserved`：固定记忆 UUID、操作主体、请求指纹和初始指针身份。发布预约见证后进入 `writing`，只允许本次首次尝试写这条记忆。锁内原子替换并回读主库，确认目标后转 `saved`。

在原生事务校验回执和版本后，先向操作日志写入 `publishing` 和候选回执。已有数据库在提交前执行此步；首个 Ref 数据库在公开链接前执行。只有回读到原生库的完整同号回执，才能写 `done` 并答复成功。

**`publishing` 不等于已生效。** 如果主机此时退出，可能刚好还没有提交，也可能已经公开但原库缺失。恢复时只核实原回执。如果单独丢库、回退旧副本或缺少原生回执，保留待处理状态；不创建第二个指针、不重发。停写，保留现场，在副本对照同批备份。不要仅凭候选回执判断成功。

如果恢复时处于 `writing` 且找不到目标，可能从未写成，也可能写成后被硬删。即使墓碑已经到期也无法区分。此时保留原号和 UUID，报待处理，不自动重建。已保存但挂接失败的卡仍可能被普通 UUID 或召回读到；不要把两步当成全有或全无。

## 备份、回退与边界

- 停止所有写入者。将主库、墓碑、`.pointers.sqlite`、`.task-logs.sqlite`、`.attachments.sqlite`、`.attachments.sqlite.guard` 及仍存在的 SQLite 配套日志作为一套保存。后缀追加在完整 `dataFile` 后。`.guard` 仅保存预约数与首尾 UUID；不能把它当回执或正文备份。首次尚未准备写目标时可只有预留。不要删除、裁剪或手工压缩日志。
- 日志保存操作身份、请求指纹、预留信息、阶段和必要回执，不备份正文或原因。仍要保护操作元数据。见证可发现单独移走日志、已覆盖的预约行缺失或较早的预约快照。不能识别整套旧备份同时替换、两件都丢失或人为构造的一致假库。不要混用备份批次。
- 降级前先停新写、核清待处理项，回读当前入口并记下普通 UUID。不要向不理解 `attach` 的版本重放。旧客户端可能拒读新建会话指针的 v3 库或新讨论的 v2 库。保留整套文件，见[目录回退](maps.md)。
- 复合日志仍采用格式 2。实验期格式 1 没有发布凭证，拒绝复用，禁止将未验候选的实验数据带入新包。未使用过复合请求的旧版主库和指针库无须迁移。 旧版已预约但未发布的会话 Ref 按原请求恢复后仍保持私有；新版新建的会话 Ref 才有分享地址。
- 只验证本机合成库和进程退出，不承诺断电、网络盘、恶意文件替换或跨库事务。日志、见证和主库复查增加了等待与磁盘开销。无复合恢复需求的任务沿用普通写入。

快速查询：`mnemos_service({action:"help",topic:"memory.attach"})`。
