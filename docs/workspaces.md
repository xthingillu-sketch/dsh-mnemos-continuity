# 工作空间（workspaces）

`src/workspaces.js` 管理会话和工作段。见[会话上下文](context.md)与[派工](work-agent.md)。

## 目标与边界

- **按会话归属工作**：一个 Mnemos 库（同一个 `memory.json`）里，各会话可以有自己的工作；工作号是 UUID，归属会话（owner）明确。
- **同库跨会话可读**：任何会话都能 list / detail / discussion。读不改变状态（`current` 例外：它保证本会话有当前工作，可能建默认工作）。
- **所有者单写**：只有 owner 会话能切工作状态（suspend / resume / end）、授权 / 撤权、继续 / 改主状态。
- **显式授权才可写**：`grant(owner, workId, childId, write)` 只有显式 `write === true` 才给写权（追加/退回引用、switch）；省略或 false 是 **受邀只读**：可以追加常设讨论（本人记忆引用），但不能改主状态、不能加/退引用、不能切换。
- **撤权即失效**：权限在写入事务内重新核验；撤权后子会话的迟到提交被拒（`FORBIDDEN`），不会进入主状态。撤权也剥夺受邀只读的讨论权。
- **常设讨论脱离任务图**：不是 `ptr:task/.../discussion`，没有任务图也能讨论；只追加本人 sessionId 写入的记忆 UUID，不改不删。
- **工作引用分有效与历史**：引用目标可以是记忆 UUID、`ptr:` 指针、任务号；`retire` 只把状态改成 retired，记录保留在历史里。详情同时给出实时有效性（`valid / missing / deprecated / closed / changed / unresolved / unknown`）。
- **不写 MemoryStore 的 JSON**：本模块只写自己的 SQLite 侧车，不修改记忆记录；因此不与 store 的 JSON 合并写竞争。
- **不做的事**：不创建/修改任务图，不改 pointer 记录，不读宿主原始对话日志，不代 context 做重置，不认领真实用户会话。

## 接入与接口

```js
import { createWorkspaces, workspaceFileFor } from './workspaces.js'

const work = createWorkspaces({ store, pointerStore }) // store = MemoryStore 实例；pointerStore 可选
// work = { tool, current, segments, at, access, grant, revoke, switch, suspend, resume, end,
//          create, continueWork, list, detail, addReference, retireReference, discussion, discuss, file }
```

- `work.tool` 由 `src/index.js` 装配为 `mnemos_work`。改变工作边界后，清理该会话的旧联想。
- 工具会话身份只取宿主注入的 `exec.agent.session.id`，不接收调用方传的 `self` / `sessionId`（`sessionId` 字段仅 grant/revoke 表示子会话号）。未知字段（含伪造的 sessionId、seq）返回 `INVALID_ARGS`。
- **工具不接收模型传的 seq**：切段边界只取宿主 `exec.agent.session.seq`（下一个 seq，即会话已发生事件总数；DSH 0.4.0-rc.2 的 live Session 字段，`work-context.js` 同样据此读原始事件）。current/create/switch/suspend/resume/end/continue 若宿主未给出合法非负整数 seq，返回 `UNAVAILABLE`，不猜 0、不采用模型传值。底层方法（`work.switch(sessionId, workId, seq)` 等）仍保留 seq 参数，供 context/集成程序传宿主序号。
- 侧车文件：`workspaceFileFor(memoryFile) = resolve(memoryFile) + '.workspaces.sqlite'`。

### 供 context / agents 直接调用的同步/异步方法

- `await work.current(sessionId, seq?)` → `{ ok:true, workId, sessionId, title, state, ownerSessionId, sourceWorkId, seq, segment, isOwner, canWrite, canDiscuss, historical }`。
  - 给了非负整数 `seq`：先按**事件段**查找覆盖 `seq` 的段，命中则返回该段所属工作（`historical:true`）；若命中的是本会话当前段且 `seq` 大于会话最后已知序号，同步更新 `session_current.seq`（供以后跨会话关闭段用）。负数按未给处理。
  - 未命中 / 未给 seq：返回本会话当前工作；没有则按下列规则建默认工作。不会返回 null；参数非法/存储错返回 `{ ok:false, code }`。
  - 挂起状态的当前工作照实返回 `state:'suspended'`（不新开段）；已结束的会话当前会被清掉。
- `work.segments(sessionId, workId)` → `[{ start, end }]`，按 start 升序；`end === null` 为开放段。同步返回数组，无记录 `[]`。
- `work.at(sessionId, seq)` → `{ workId, sessionId, seq, segment } | null`：只做段查找，不建默认工作、不改状态（适合 ops 归属）。
- `work.access(readerSessionId, workId)` → `{ ok:true, workId, ownerSessionId, title, state, sourceWorkId, isOwner, invited, canWrite, writeGrant, canDiscuss, ... } | { ok:false, code:'WORK_NOT_FOUND' }`。可用于尚未出现的 child 会话号（isOwner:false / canWrite:false / writeGrant:false / invited:false / canDiscuss:false）。
- `work.grant(ownerSessionId, workId, childSessionId, write = false)` → 同步 `{ ok:true, workId, sessionId, ownerSessionId, write, readOnly } | { ok:false, code }`。
  - `write === true` 才给写权；省略/false/undefined 为 invited read-only（可讨论）。同一 child 重复 grant 幂等并更新权限（写→只读、只读→写、撤权后恢复都按本次 write）。owner 不能授权自己；ended 工作不可授权。
- `work.revoke(ownerSessionId, workId, childSessionId)` → `{ ok:true, workId, sessionId, already } | { ok:false, code }`。
  - 撤销邀请或写权；关闭 child 在该工作的开放段时**只用 child 自己的最后序号**（child 的 `session_current.seq`，绝不用 owner/父会话传入的序号），若 child 当前工作正是它则清除，child 下次 current 会按边界建新默认。
- `work.switch(sessionId, workId, seq?)` / `work.suspend(actor, workId, seq?)` / `work.resume(actor, workId, seq?)` / `work.end(actor, workId, seq?)`：见下节。switch 的 seq 省略时用 `max(会话最后序号, 已有最大边界)`（仅程序化调用；工具必传宿主 seq）。
- `work.create(sessionId, { title?, seq? })`、`work.continueWork(sessionId, sourceWorkId, { title?, seq? })`。
- `work.list(sessionId, { state?, limit? })`、`await work.detail(readerSessionId, workId)`。
- `await work.addReference(sessionId, workId, { kind, target, note? })`、`work.retireReference(sessionId, workId, refId, reason?)`（需写权）。
- `work.discussion(workId, { after?, limit? })`、`await work.discuss(sessionId, workId, { memoryId, note?, replyTo? })`（owner、写权成员、受邀只读成员都可讨论）。

### mnemos_work 工具动作

工具参数里没有 seq；切段边界由宿主 `exec.agent.session.seq` 提供。

| action | 字段 | 谁可调用 | 说明 |
| --- | --- | --- | --- |
| current | — | 任意会话 | 取/建本会话当前工作（用宿主 seq 记最后已知序号；首次从 0 起段） |
| create | title? | 任意会话 | 新建并切为当前；首次交互先留下默认工作覆盖 [0, hostSeq) |
| list | state?, limit? (1–200, 默认 50) | 任意会话 | 同库全部工作（按 updatedAt 倒序） |
| detail | workId | 任意会话 | 工作、成员、有效引用+有效性、历史引用、最近 20 条讨论、各会话工作段 |
| switch | workId | owner 或获写权子会话 | 切到 active 工作；在宿主 seq 处关闭当前开放段并开新段 |
| suspend | workId | owner | active → suspended；关闭该工作全部开放段：owner 会话用宿主 seq，其他会话用各自最后序号 |
| resume | workId | owner | suspended → active；把 owner 会话切回该工作并开新段（对 active 也执行切回，用宿主 seq） |
| end | workId | owner | → ended；关闭全部开放段（owner 用宿主 seq，其他会话用各自最后序号）、清空指向它的 session_current；之后只读 |
| continue | workId, title? | 任意会话 | 为调用会话新建工作，sourceWorkId=来源；来源不变、不授权；首次交互先留默认工作 |
| grant | workId, sessionId, write? | owner | 只有 write=true 才给写权；省略/false 为受邀只读（可讨论） |
| revoke | workId, sessionId | owner | 撤邀请/写权；关闭 child 段时只用 child 自己的最后序号 |
| add_ref | workId, kind(memory/pointer/task), target, note? | owner 或获写权子会话 | 引用须存在且未废弃；pointer 会在 add 时按调用会话解析并记下 resolvedId |
| retire_ref | workId, refId, reason? | owner 或获写权子会话 | active → retired，保留历史；重复 retire 幂等 |
| discussion | workId, after?, limit?(1–50, 默认 10) | 任意会话 | 按 seq 升序分页，返回 total/hasMore/nextAfter |
| discuss | workId, memoryId, note?, replyTo? | owner、写权成员、受邀只读成员 | 只能引用本人 sessionId 写入且未废弃的记忆；replyTo 必须指向本工作已有讨论序号 |

输出统一为带 `ok:boolean` 的对象；失败是 `{ ok:false, code }`。常见 code：
`INVALID_ARGS`、`WORK_NOT_FOUND`、`NOT_OWNER`、`FORBIDDEN`、`NOT_GRANTED`、`WORK_ENDED`、`WORK_SUSPENDED`、`SEQ_OUT_OF_ORDER`、`REF_NOT_FOUND`、`INVALID_TARGET`、`MEMORY_NOT_FOUND`、`MEMORY_DEPRECATED`、`NOT_AUTHOR`、`REPLY_NOT_FOUND`、`STORE_UNAVAILABLE`、`BUSY`、`UNAVAILABLE`（工具无宿主会话/无宿主 seq）。

## 工作状态与事件段

```
active ──suspend──▶ suspended ──resume──▶ active
active/suspended ──end──▶ ended（终态，只读）
```

- 段是半开区间 `[start, end)`，单位是事件序号（session event seq）。`end=null` 为开放段；每个会话同时最多一个开放段（SQLite 部分唯一索引兜底）。
- **会话首次工作状态**（首个 current / create / switch / continue / resume）：
  - 首个 `current` 在宿主 seq=N 调用：建默认工作 A，段为 `[0, null)`（从会话首段起追溯，覆盖 0..N 和以后），`session_current.seq=N`。
  - 首个动作是 `create` / `switch` / `continue` / `resume` 在宿主 seq=N：先建默认工作 A 并开 `[0, null)`，再在 N 处关闭为 `[0, N)`，目标工作开 `[N, null)`。所以"先 create"也留下默认工作和 N 之前的历史。
- **后续切换**：`switch` / `create` / `continue` / `resume` 在宿主 seq=N 处关闭本会话旧开放段（若其起点 > N 则夹到起点），在 N 处打开新工作的段。因此 seq=N 的事件归新工作，旧段不包含 N。显式 seq 小于该会话已有最大边界 -> `SEQ_OUT_OF_ORDER` 拒绝，段不重叠。
- **end 之后**：`end` 关闭所有开放段、清空指向它的 `session_current`。之后若直接 `current`（无当前）：建**新**默认工作，起点取该会话已有最大边界（不是 0、不落进上一个工作的段内），例如上段结束于 8 → 新默认段 `[8, null)`（即使宿主下一个 seq 是 9）。旧工作段不变、不被重开、不被复用为新默认。旧段内的 seq（如 0..7）历史查询仍返回旧工作；边界 seq 8 及之后属于新默认。
- **revoke 之后**：child 的当前若指向该工作则清除；child 下次 current 建新默认，起点取 child 自己的最大边界（不落进旧工作的段内）。
- 例：`A=[0,5)`、`B=[5,9)`、`A=[9,null)`；`work.segments(s,A)` = `[{start:0,end:5},{start:9,end:null}]`。
- `suspend` / `end` 关闭该工作所有会话的开放段，不删除已有段：owner（调用者）会话用传入的宿主 seq；**其他会话一律用自己的最后已知序号**（`session_current.seq`，由它们自己的 switch/current 推进），绝不把 owner/父会话的 seq 当子会话 seq。
- `revoke` 关闭 child 段时同样只用 child 自己的最后序号（child 的 `session_current.seq`，且仅当它当前就在该工作），并用它清除 child 的 session_current；owner 传的 seq 不参与。
- 如果同一 seq 反复切换产生零长度段 `[s,s)`，它不覆盖任何 seq，保留为历史；再切回同工作同起点时复用该行开段。
- 段的归属校验：`work.current(s, seq)` 用 `start <= seq < end`（开放段只看 `start <= seq`）。

## 权限矩阵

| 操作 | 同库任意会话 | 受邀只读（grant 未给 true） | 获写权子会话（grant true，active/suspended） | owner | 备注 |
| --- | --- | --- | --- | --- | --- |
| current / list / detail / discussion / segments / at / access | 可 | 可 | 可 | 可 | 读 |
| discuss（追加常设讨论） | 否 | 可（仅本人记忆） | 可 | 可 | ended 拒绝 |
| switch | 否 | 否 | 可（目标须 active） | 可 | 需写权 |
| add_ref / retire_ref | 否 | 否 | 可 | 可 | 挂起仍可写证据；ended 拒绝 |
| suspend / resume / end | 否 | 否 | 否 | 可 | 主状态仅 owner |
| grant / revoke | 否 | 否 | 否 | 可 | `NOT_OWNER` |
| continue | 可（建自己的新工作） | 可 | 可 | 可 | 不改来源 |

- 写权只在 `grant(...,true)` 后生效；`grant(...,false)` 或省略是受邀只读，只能追加讨论，不能切换/加引用/退引用/改主状态。
- 受邀只读的讨论不需要 switch 到该工作（discuss 显式传 workId）；它的 `access` 显示 `invited:true, canDiscuss:true, canWrite:false, writeGrant:false`。
- 所有写操作在 SQLite 写事务内重新读取成员状态再决定，因此与撤权并发时以事务提交顺序为准：撤权提交后的任何写入都失败。
- `ended` 工作对引用/讨论/切换都只读；读与详情不受限。

## 引用与讨论细节

- 引用 `kind`：
  - `memory`：目标必须是存在的记忆 UUID，且未 `source='deprecated'`、无 `supersededBy`；
  - `task`：目标 taskId，须能在当前 MemoryStore 找到任务图（open 或 closed），`resolvedId` 记任务图记忆 UUID；
  - `pointer`：按添加者身份解析。`ptr:session/` 写入时转为 `ptr:session-id/<pointerId>`，保留指定修订与键，并重新核对目标。无法共享的旧地址拒绝加入。
- 有效性按读时快照计算，不回写。指针换目标显示 `changed`；无法解析显示 `unresolved`。主库快照失败时标 `unknown`，不凭旧缓存新增引用或讨论。
- 讨论条目：`{ seq, memoryId, authorSessionId, replyTo, note, createdAt }`；seq 按工作从 1 递增，只在事务内取 `MAX(seq)+1`，并发安全。
- 讨论只追加：没有修改/删除动作；没有对外的删除 API。
- 讨论的"本人记忆"指 `rec.sessionId === 调用会话`；不属于自己的、已废弃的、不存在的都拒绝。

## 续接（continue）

- 新工作归调用会话所有，`sourceWorkId` 指向来源；新工作初始无引用、无讨论、是否可写只取决于新 owner。
- 来源工作的标题、状态、引用、讨论、更新时间都不变；调用会话对来源没有额外写权（除非之前被 grant）。
- 跨会话续接就是让另一会话 `continue` 来源工作后在自己的新工作里继续；原工作仍是可读来源。
- 同一会话"切回挂起工作"用 `resume`/`switch`，不新建工作。

## 存储与并发

- 侧车：`<memoryFile>.workspaces.sqlite`，`application_id = 0x4d4e5753`，`user_version = 1`，全部表 `STRICT`。
- 表：`works`（工作与状态）、`members`（owner/collab 与授权/撤权信息）、`session_current`（会话当前工作与最后序号）、`segments`（事件段）、`refs`（引用与历史）、`discussion`（常设讨论）。
- 每次操作打开一个 `DatabaseSync` 连接，写用 `BEGIN IMMEDIATE`，读用 `BEGIN`；`busy_timeout` + 同步重试（上限 `busyMs+1000`，默认 busyMs=1500）处理跨进程竞争，忙超时报 `BUSY`。
- 首次写在一个事务内建表并写 `application_id/user_version/pragma`；空库（appId=0 且无表）才初始化；其他 app id 或版本不匹配报 `STORE_UNAVAILABLE`，不误碰别家数据库。
- 不获取 MemoryStore 的 `store-lock.js` 文件锁；侧车与 JSON 写入互不修改，故无锁序问题。读取记忆有效性前会 `store.refreshFromDisk()` 一次。
- 依赖 Node ≥ 22.3 的 `process.getBuiltinModule('node:sqlite')`（按需加载，不支持时返回 `STORE_UNAVAILABLE`，不影响插件加载）。

## 测试与证据

在源码根目录运行：

```
node --test test/work-workspaces.test.js
node --test test/work-concurrency.test.js
```

覆盖范围：
- 默认工作懒建、跨实例持久、同库列表/隔离；
- **真实 seq 回归（错例）**：模型传 seq 被 `INVALID_ARGS` 拒绝；宿主缺 seq 时 create/switch 等返回 `UNAVAILABLE` 且状态不变；host seq=4 首次 create 留下默认 A=[0,4)、B 从 4 起，`current(s,0/3)` 归 A；host seq 7/9 两次切换得到 7/9 边界而非 0；
- 首次 current 在 host seq=5 仍从 0 起段，之后 current(s,0/4) 与 at 都归它；
- end 在 8 结束 B 后，新默认 C 从边界 8 起段（不是 0、不是 9）；旧 A/B 段不变；seq 6 历史仍归 B、seq 8 归 C；之后 create 只切 C；
- **跨会话错例**：owner 在 seq 100 挂起、110 恢复、200 结束、999 撤权，child 自己的 seq 4/7/6 不被父序号覆盖（child 段分别止于 4、7、6）；child 自增 seq 只来自它自己的 switch/current；
- grant 省略/false 为只读邀请：可 discuss 本人记忆，但 switch/add_ref/suspend/end 被拒；撤邀请后 discuss 被拒；显式 true 才可写；工具 grant 省略 write 同样只读；
- A→B→A 三段（A 两段、B 一段）、`current(seq)`/`at(seq)` 按段命中、乱序 seq 拒绝、省略 seq 切段（程序化）；
- 跨会话读允许、未授权写（switch/add_ref/discuss/grant/revoke/suspend/end）逐个拒绝；
- 写权子会话写证据/讨论、撤权后迟到写入拒绝并关段、重授权恢复；
- 挂起仍可写证据、恢复开新段、结束只读、结束后 current 建新工作；
- memory/pointer/task 引用与 validity、retire 保留历史、目标废弃后 validity 变 deprecated；
- 讨论分页、replyTo 校验、非法 limit；
- continue 新建并保留来源只读；
- 工具定义形状、宿主身份缺失、未知字段伪造拒绝、渲染与 schema；
- 并发：6 个独立 Node 进程同时 `current()` 只建 1 个工作；6 个已授权子进程并发讨论得到 seq 1..6 无丢失无重复；父进程撤权后子进程写入立即 `FORBIDDEN`。

负对照（临时变异后运行，再恢复）：
- 删除 `#switchInTx` 的写权检查 → "cross-session read is allowed" 用例失败（返回 undefined 而非 `FORBIDDEN`），恢复后通过；
- 令 `#closeWorkSegments` 对所有会话都用传入 seq → "tool-level suspend/end/revoke..." 用例失败（child 段止于 100 而非 4），恢复后通过；
- 令 `grant` 的 write 默认值为 true → "grant is read-only unless..." 用例失败（省略 write 返回 write:true），恢复后通过。

## 已知限制 / 未验证边界

- 隔离加载 DSH 0.4.0-rc.2 的 Session 和 PTC，已验证 A→B→A、首注与原话回查。不接受模型自报序号。需要切段却缺少宿主 `exec.agent.session.seq` 时返回 `UNAVAILABLE`。
- 工具只在 seq 动作上要求 host seq；grant/revoke/list/detail/discussion/discuss/add_ref/retire_ref 不改变切段边界，不强制 seq。
- **未在真实多用户/大库上压测**；并发测试用 6 个独立进程，单机临时目录。
- 未验证同一会话跨多个宿主同时写入。
- 用独立的会话共享地址避免同名路径串线；旧私有指针不会自动开放。
- 未做 rename/改标题、未做引用去重、未做跨工作批量检索；这些可后续按需求扩展。
- `workspaceFileFor` 用 `resolve(memoryFile)`，未做 symlink realpath 归一化（与 pointer 侧车的 realpath 处理不同）；同一文件经不同别名路径访问会得到不同侧车。
- 历史 seq 落在已结束工作段内时，`current(s, seq)` 仍返回该旧工作（归因需要）；"新默认工作"只从边界起算，不会接管旧段内的历史 seq。
