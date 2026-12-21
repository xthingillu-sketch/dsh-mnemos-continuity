# 单目标指针（Ref）｜1.8.3

一条窗口地址可以反复使用。固定提示写 `open:ptr:global/window/current`，读取时再解析目标。**不会把版本、当前 UUID 或未选条数写进提示。** `identity-pointer` 是旧有的身份标签，不等同于 Ref。现有 UUID 入口不用改。

多个目标请看[目录、固定证据和升级边界](maps.md)。升级前停止共用写入并整套备份。旧全局名单和单键授权不再限制写入。首次新建会话指针会将指针库升至 v3；新建讨论会将讨论库升至 v2。旧客户端不能使用升级后的对应库；回退前先核实当前 UUID，保留新库与配套日志。

## 从两个已存在的记录开始

先从 `mnemos_remember` 的回执取得两条真实记忆 ID。下面只用会话地址；演示时把 A、B 换成实际 UUID。`open:` 只用于正文，不传入工具。

```js
const id = 'ptr:session/window/demo'
const made = await tools.mnemos_pointer({ action: 'create', type: 'ref', id, target: A, opId: 'demo-init' })
if (!made.ok) throw new Error(made.code)
const moved = await tools.mnemos_pointer({ action: 'set', id, expectedRev: made.rev, target: B, opId: 'demo-v2' })
if (!moved.ok) throw new Error(moved.code)
const current = await tools.mnemos_open({ id })
const original = await tools.mnemos_open({ id: id + '@1' })
if (!current.found || current.id !== B || !original.found || original.id !== A) throw new Error('未确认切换')
```

单目标成功仍返回记忆的 `id`、正文及来源，另附 `resolution`：不复用的 `pointerId`、`rev`、`mode` 和 `targetId`。普通 UUID 不附这个字段。`@1` 固定第 1 次映射，**不冻结正文**。历史目标作废后仍显示作废状态；硬删后不恢复正文。活读遇到作废不会追到替代记录。Ref 展开沿用原投影，标记实际展开的记录已读，不回写记忆文件的访问时间。

## 管理与写入

| 操作 | 输入及注意事项 |
|---|---|
| `create` | 基础地址、`type:"ref"`、有效 UUID、唯一 `opId`。首版 `rev` 为 1。 |
| `set` | 新目标、从 `inspect` 读到的 `expectedRev`、新 `opId`。回滚同样产生新修订。 |
| `inspect` | 只传基础地址，核对当前目标和修订。 |
| `history` | 从新到旧的近期记录。`limit` 默认 10、最多 30。没有分页和批量正文。 |
| `close` | `expectedRev` 和新 `opId`。停用名称，不删除记忆；不能重新创建同名入口。 |

管理操作只接受基础地址。路径区分大小写、按 NFC 规范化；最多 512 个 UTF-16 码元，单段最多 128。不得含空段、`.`、`..`、保留分隔符或控制字符。纯文本中的裸地址用空白、中文分号或句号收尾；名字本身有这些标点时，用反引号明确界定整段 `open:ptr:…`。目录和证据另见 [Map](maps.md)。任务域只支持[公共讨论日志](task-logs.md)。需要同时保存和换址时见[复合写入](attachments.md)。

写请求可附短 `reason`。同一作用域内，同一会话的操作号不能跨地址复用。结果未知时用原参数和原操作号重试；`OP_REUSED` 表示参数不一致。重放回执是原提交的元数据，不证明今天仍可读。`CONFLICT` 不覆盖，先重读。`BUSY` 不降级为无锁写。遇 `STORE_UNAVAILABLE` 停止修改，排查运行时、文件状态和备份，不要删库重建。

## 谁能操作

- `ptr:global/…` 是默认跨会话入口。同库有有效宿主会话身份的读者均可写入、改指和关闭，包括子代理。无需配置 `pointerMaintainerSessions` 或 `pointerKeyGrants`；旧值不会继续限制全局写入。未识别会话仍拒绝。
- `ptr:session/…` 是本会话的读写短名。其他会话的同名地址指向各自的记录。新会话指针用 `ptr:session-id/<pointerId>` 给同库会话只读访问；填入创建、检查或解析结果的 `pointerId`（小写 UUID），不是会话 ID 或目标 ID。可 `open`、`inspect`、`history`，目录可 `list`；`open` 可带 `@修订` 和 `#键`。任何会话都不能写这个别名。
- 分享地址按 ID 精确读取，不会反查其他人的同名短地址。旧会话私有指针不对应分享地址；更新或重放旧指针不会改变这个边界。首次创建新会话指针与写入共享标记在一个事务内完成。
- 新任务讨论见[任务作用域](task-logs.md)。身份钩子用全局 Ref，写前核对当前目标和版本，不把敏感信息写进地址、原因或操作号。
- 指针限制的是映射，不替底层记忆增加保密性。原 UUID 仍可按原规则读取；不要用它实现盲评或私密讨论。

## 存储、检查与回退

普通 UUID 读取方式不变。Ref 使用独立磁盘快照，不把合并缓存当作已持久化的目标。展开时复查一次主库和删除表。代价是额外的文件读取和内存占用；SQLite 事务与完整性检查也会占用主线程。本版未在真实大库做吞吐评估。

映射库与实际记忆文件同目录，文件名追加 `.pointers.sqlite`。首写需要支持硬链接的本地文件系统。加载使用内置 `node:sqlite`；没有该模块的旧运行时不能使用 Ref，原 UUID 和普通记忆工具仍独立工作。建议使用已验证的 Node 24。只读检查不负责 SQLite 热日志恢复。进程中断后如有未决写，保留完整数据和日志，先确认锁与主库，再由原有授权会话使用原请求重放。

只在静止的数据副本上检查，明确给出记忆文件路径。检查器不默认读取任何真实 profile，不假冒会话所有者。

```sh
node scripts/memory-integrity-check.mjs /path/to/copy/memory.json --json
```

退出码 0 表示没有失败项，1 表示不变量失败，2 表示无法检查。检查器按 UUID、全局 Ref 和全局 Map 校验活跃入口。真实窗口改用 Ref 前，应保证所有读者理解新地址。先用旧 UUID 与 Ref 并行核查，再人工批准单个切换；不要全库替换。

记忆文件和指针库不是一个事务。先写新卡，再换址并回读，最后决定是否退役旧卡。备份时停止所有写入者，保留记忆、墓碑、指针库和仍存在的配套日志。退回旧客户端前先把在用钩子还原成已验证的当前 UUID，确认旧读者可以打开，再停用 Ref。不要用旧快照覆盖后续记忆。

需要按同一操作号恢复两步时，见[保存并挂接](attachments.md)。不要先作废旧入口；备份要包含操作日志和预约见证。
