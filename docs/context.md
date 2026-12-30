# 会话上下文（context 阶段中心）

范围：`src/work-context.js`、`src/context-events.js`、`src/context-journal.js`、`test/context-*.js`、本文件。
`src/index.js` 把上下文工具与工作空间、会话事件及联想重置接在一起。

## 1. 导出与接线

```js
import { createWorkContext, TOOL_NAME, OUTPUT_SCHEMA } from './work-context.js'
const tool = createWorkContext({ ctx, store, work, onReset, journalDir?, maxNoteChars?, logger? })
// tool 是普通工具定义：{ name:'mnemos_context', description, parameters, output:{schema,render}, timeoutMs, execute }
// 注册和资源释放由插件入口管理。
// 非枚举附加：tool.helpers = { settle, ops, pending, journalDir, sourceKind, dispose }；tool.dispose()
```

- `ctx`：需有 `on(event, fn, opts?)`。模块自挂 `session/event` 与 `agent/pre-step`（prepend，waterfall 形态 `(payload, next) → next()`）。
  启动恢复会尝试 `ctx.get('sessions')?.list()`（取不到就等该会话下一次事件/工具调用时惰性加载账本）。
- `store`：只读 `store.dataFile`（完整路径）用来定账本目录；没有就退化内存（`durable:false`）。
- `work`：work 切片对象，使用 `work.at(sessionId, seq)`（只查段）、`work.current(sessionId, seq)`、`work.segments(sessionId, workId)`、可选 `work.access`。
- `onReset(sessionId, info)`：替换成功提交后 `await` 调用；`info = { resetId, seq, surfaceNoteSeq, workId, recovered }`。
  抛错被捕获并记日志，不回滚已提交的替换；幂等核对（账本 pending + 日志已有同 resetId 首注）会补调一次并清账。
- `journalDir`：显式账本目录（测试/隔离覆盖）。默认：`<path.dirname(完整 dataFile)>/work-context/<sha256(完整 dataFile)前12位>/`，
  每会话文件 `session-<sha256(sessionId)前24位>.json`。同一目录下不同 dataFile 分目录，不串账。

## 2. 工具 `mnemos_context`

| action | 参数 | 返回（顶层） |
|---|---|---|
| `reset` | `note`（必填，≤8000 字，自写首注）；`workId`（可选，必须等于调用所在工作） | `{ok,action:'reset',status:'pending',resetId,sessionId,workId?,durable,superseded?}` |
| `view` | `workId?`、`seq?`、`beforeSeq?`、`afterSeq?`、`limit?`(默认20，1..50)、`order?`('desc'默认/'asc') | `{ok,action:'view',sessionId,workId,order,segments,items,hasMore,cursorParam,nextSeq?}` |
| `search` | `workId?`、`query`（必填，原文子串，大小写不敏感，≤200字）、`limit?`(默认8，1..30) | `{ok,action:'search',sessionId,workId,query,segments,matches,available,hasMore}` |
| `ops` | `workId?` | `{ok,action:'ops',sessionId,workId?,inFlight,lateReceipts,pendingResets}` |

失败一律 `{ok:false,code,reason?}`：`INVALID_ARGS`、`NO_SESSION`、`NO_WORK`、`NOT_FOUND`、`HISTORY_UNAVAILABLE`、`NOTE_TOO_LONG`、`SECRET_IN_NOTE`、`JOURNAL_WRITE_FAILED`、`WORK_MISMATCH`、`WORK_NOT_FOUND`、`WORK_FORBIDDEN`、`WORK_UNKNOWN`、`FAILED`。
`output.schema` 见 `OUTPUT_SCHEMA`（宿主 `assertSupportedJsonSchema` 支持的子集：object/properties/required(数组)/items/enum，integer/number/string/boolean/boolean/array/object）。

### view / search 语义

- **范围**：只取 `work.segments(sessionId, workId)` 给出的半开 `[start,end)` 段内事件（`end:null` 归一到当前 `session.seq`）；
  这些段是该会话内的工作段，别的会话的事件不可能出现。段按 start 升序；A→B→A 时 A 有两段 `[a1,b1)`、`[a2,now)`，都算 A。
- **原始记录，不是模型上下文**：返回事件原文；`visible` 标记该 seq 当前是否仍在 `session.surface.nodes`（被重置/压缩遮蔽的旧记录 `visible:false`，仍可查）。 搜索按调用号排除本次查询及其父调用的工具回声，避免把检索词自身算作旧命中。
- **view 顺序**：默认 `desc`（最新在前），`beforeSeq=nextSeq` 向更早翻页；`order:'asc'` 配 `afterSeq=nextSeq` 向后翻页。`seq` 单读一条（上限 24000 字），列表项超 8000 字截断并标 `truncated/textLength`，单次总字符预算 16000。
- **search 排序**：整条精确命中优先（`exact:true`），其余按 `seq` 从早到晚 → 同一工作里先出现的原话（如 A 的初始原话）在 rank0；`limit` 只截显示，`available` 是总命中事件数。
  大小写折叠用 `toLowerCase()` 定位后按小写串下标切片；极端 Unicode 折叠会改变长度的字符（如 `İ`）可能偏移，属已知限制。
- **事件原文覆盖**：`user/message`、`assistant/message`（text + tool-call 名称/参数；不含 reasoning）、`system/message`、`developer/message`、
  `tool/result`、`tool/call`、`tool/ptc-dispatch-start`、`tool/ptc-dispatch`；其余 log-only 事件（turn/step 边界、attempt 等）不产出条目。

### ops 语义

- `inFlight`：`tool/call`（无配对 `tool/result`）与 `tool/ptc-dispatch-start`（无配对 `tool/ptc-dispatch`）；`kind` 为 `native|ptc`。
- `lateReceipts`：已结算调用里「调用 seq 与结果 seq 分属不同工作」的那些；`callWorkId`/`resultWorkId`/`attributedWorkId` 三个都给，
  归属固定为调用时的工作（迟到回执归属调用者），不因结果到达时已切到别的工作而改。
- `pendingResets`：本会话当前账本里待生效的重置（至多一条；`anchored` 表示锚点 seq 是否已解析）。
- 归属：`work.at(sessionId, seq)` 先查段；段未命中再 `work.current(sessionId, seq)`。共享 `work` 的写库语义由 work 切片负责。

## 3. 重置：把模型可见历史换成自写首注

### 状态机

```
execute(reset) → 解析锚点/核 workId → 写账本 pending（含 note）→ 返回 pending（此刻 surface 不变）
   │  session/event（微任务）或 agent/pre-step（下一次模型请求前）
   ▼
日志已有同 resetId 首注？ ──是──▶ 清账（只补调 onReset，不重复 append）
   │ 否
   ▼
表面工具配对平衡？ ──否──▶ 等（WAITING_BALANCE / ANCHOR_PENDING / NO_SURFACE / SURFACE_INVALID）
   │ 是
   ▼
session.append(batch)：[user/message 首注 replace 被遮区间, (批内新 user 副本…), (空 system/message 重建触发?)]
   ▼
await onReset(sessionId, info) → 删账本；之后新消息继续 append 在 surface 上
```

- **首注事件**：`user/message`，来源 `source.kind=mnemos-work-reset`，标记 `resetId` 与所在工作。文本前加 `【Mnemos 自写首注｜不是用户指令，不新增授权】` 并换行。疑似凭据在写账本前拒绝。
  替换 `surfaceOp:{op:'replace',startSeq,endSeq}`，`sourceEventSeqs` 是被遮的全部 surface 节点 seq（含被遮的 system/message）。
- **切点**：锚点 seq 优先取 `tool/ptc-dispatch-start`（subCallId=exec.callId，PTC 嵌套）→ `tool/ptc-dispatch` → `tool/call`（callId）→ 带该 toolCallId 的 `tool/result` → 父 `tool/call`（rootCallId）。
  在 `session.surface.nodes` 里从前往后找第一个 `seq >= 锚点` 且该节点之后工具配对平衡（open tool-call 数=0）的节点作为 `endSeq`；`startSeq` 为节点 0 之后第一个节点（节点 0 为 `system/message` 时从不改写它）。
- **配对平衡**：按工具调用 ID 配对。待回执集合必须为空；缺号、重复的在途号或孤立结果不能用数量相抵。提交前重核可见节点，若已变化，留待下一次安全机会。
- **批内新用户指令**：`seq > 锚点` 且落在被遮区间里的 `user/message`（非本重置 marker、content 非空）会按新 uuid 以 `surfaceOp:'append'` 追加在首注之后（原事件仍被遮，raw log 保留）——
  这样即使新指令在工具执行中途插进表面，也不会被延迟重置吞掉。切点之后 append 的节点本来就在区间外，不动。
- **系统提示保护**：头节点 system/message 永远保留在节点 0。若被遮区间里还有后续 `system/message`（系统提示增量），同一批末尾追加一条
  `{type:'system/message', data:{turn,step,message:{id,role:'system',content:[],source:{kind:'system-prompt'}}}}`（无 `sections`，`surfaceOp:'append'`）。
  DSH 的 system-prompt 投影在遇到「compaction/summary 或没有 source.sections 的 system/message」后 `needsRebuild=true`（`dsh-system-prompt/src/projection.ts`），
  下一次 `assemble()` 的 `systemUpdates()` 会 `rebuild`：用当前段重建完整提示，`replace` 头节点；多余的非空 system 节点替换为空（已空的跳过）（`dsh-system-prompt/src/index.ts` systemUpdates）。
  空 system 节点的 message 为 `[]`，`deriveEventMessage` 返回 null，不投影成模型消息；触发用的空节点因此留在 surface 上但不占模型可见内容。
  `test/state-host-context.test.mjs` 在真实宿主库中检查动态提示重建和空节点不进入模型消息。
- **同会话重复请求**：新请求取代未生效的旧请求（`superseded` 字段带旧 resetId），只落最新一条首注。
- **不切工作段**：reset 只作用于模型可见面；work 的段边界仍只由 `mnemos_work` 的 switch/create/continue/end 等改变。

### 触发时机与并发（对齐 DSH 0.4.0-rc.2 源码）

- `session.append` 在发布期间禁止重入（`dsh-session-store/src/index.ts` `publicationEntry()`：`entry.appending` → 抛 `session append cannot reenter while another append is being published`）。
  所以 `session/event` 监听只 `queueMicrotask` 启动 `settle`，不在发布内 append；`settle` 的扫描/账本全为异步读，读完后才同步 `session.append(batch)`。
- `agent/pre-step`（`dsh-agent/src/runtime-types.ts` 声明，waterfall，`payload.agent.session`；`dsh-agent-loop/src/agent.ts` 在 claim 输入后、append `step/start`/用户消息前调用）此时 `appending=false`，
  补 append 后 `next()` 放行；本轮新用户消息在之后才 append，排在首注之后。`session/event` 微任务若已先落地，则 pre-step 查到无 pending 直接放行。
- 工具结果由 `dsh-tools/src/batch.ts` 在 `pipeline.complete()` 后提交（`settlement.commit`），同批 `tool/result` 按模型顺序逐条 commit；
  并行工具只要还有未回结果的调用，平衡判定就不成立，切点不会提前。
- PTC：`dsh-tool-registry-ptc` 在子调用开始前同步 append `tool/ptc-dispatch-start{subCallId:'<父callId>:ptc:<n>'...}`，结算时异步 append `tool/ptc-dispatch`；
  父 `run_code` 的 `tool/result` 由外层 batch 在程序结束、日志工作排空后提交——父结果为平衡点，reset 切在它之后。

### 账本与崩溃恢复

- 账本：`{version:1, sessionId, pending:{resetId, note, workId?, callId?, rootCallId?, anchorSeq?, createdAt}}`，同目录唯一临时名 + `rename` 落盘；完成即删除。
- 阶段：`execute` 返回前必须已写盘（否则 `JOURNAL_WRITE_FAILED`，不置 pending）；append 前账本必在盘；append 后即使 `onReset` 或删账本失败/崩溃，
  新实例读取账本 → 用宿主日志按 `resetId` 找首注 marker → 只补 `onReset` 并清账，绝不重复 append。
- 未 append 就崩溃/卸载：账本 pending 留盘；新实例在首次事件、`agent/pre-step`、或显式 `helpers.settle(session)` 时，按日志里 callId 找到锚点，在下一个满足条件的边界补生效。
- 前两步都对不上（例如 DSH resume 的 interrupted repair 还没 append 合成 `tool/result`）→ `WAITING_BALANCE`，不猜、不切；宿主 repair 会为开放调用补错误结果（`dsh-session/src/repair.ts` `interruptedTurnClosers`），之后自然平衡。
- 账本只存恢复所需短字段；首注在完成前会短暂留在账本，完成后删除。

## 4. 不在插件内缓存日志

- `session/event` 监听只判断「本会话是否有 pending / 账本文件是否存在」并排微任务，不保存 `event.data`。
- 按半开区间分批读取 `session.readEvents(from, to)`，每批最多 64 条。用序号去重并排序；缺项才用 `eventAt(seq)` 补读。仍有缺口则报 `HISTORY_UNAVAILABLE`，不误称无命中或无回执。
- `view/search/ops` 永远读宿主当前日志（测试里在宿主侧改写原文后，下一次 view/search 立即读到新文本），因此切换回来后原始历史仍从宿主取，不依赖插件内存。
- 内存里与事件相关的只剩：`pendingBySession`（每会话至多一条短意图）、`locks`、`scheduled`（WeakSet）。

## 5. 工作段回看与 A→B→A

- `work` 切片提供 `segments(sessionId, workId)`（半开、升序、end=null 开放）与 `at(sessionId, seq)`。
- A→B→A：A 得两段 seq 区间；view/search 只扫描 A 两段，B 段同词不会出现；`visible` 标出哪些还在表面。
- 默认 `workId`：`work.at(最后事件 seq)` → `work.at(0)` → `work.current(sessionId, 0)`。reset 省略 `workId` 时取 `work.at(锚点 seq)`，再退 `work.current`。
- `workId` 伪传防护（reset）：传了 `workId` 但 `actualWork`（at/current 得到）不同 → `WORK_MISMATCH`，不写账本；无实际工作时尝试 `work.access(sessionId, workId)`，
  `ok:false` → `WORK_NOT_FOUND`，`canWrite:false` → `WORK_FORBIDDEN`；未接 work 且无实际工作 → `WORK_UNKNOWN`。view/search/ops 的工作号只用于从本会话段表取范围，
  别的会话/不存在的工作号取到空段，不泄露任何事件。

## 6. 测试与验证边界

- 本地（假 Session，按 DSH 0.4.0-rc.2 surface 规则校验 replace/append/头节点保护/禁重入发布）：

```
node --test test/context-reset.test.js test/context-history.test.js
```

- 单测覆盖错号、敏感输入、同批工具、批内新指令、动态提示、中断后恢复、跨实例幂等、工作段筛选和迟到回执。
- `npm run test:host` 使用 DSH 0.4.0-rc.2 库、临时 Session、真实 Cordis 与 PTC 注册表。`test/state-host-context.test.mjs` 检查历史替换、原始事件保留、模型投影和提示重建。
- `test/state-host-new-plugin.test.mjs` 加载实际插件，走 A→B→A、首注、同词分段检索与原文回看。
- PTC 执行器由进程内实现替代。故障、代理和模型由测试模拟。没有操作在线会话。

## 7. 已知限制

- 会话级重置：不按工作段清除，重置会遮蔽整个当前可见面（含其他工作的可见消息，因为模型可见面本来就不分段）。
- 表面若有未回结果的工具调用（如进程被杀后宿主还没补 repair 结果），配对不平衡 → 重置等待，不强行切。
- 段落按当前 `session.seq` 归一 `end:null`；工作段数量/边界以 work 切片为准；本模块不做跨会话回读（只读当前工具调用所在会话）。
- 真实宿主重建后空 system 节点保留在 `surface.nodes`（内容空、不投影为模型消息），不物理移除。
- 未在真实界面或宿主自动压缩并发条件下验证。提交前发现变化（`SURFACE_CHANGED`）或提交失败时，待后续事件再核。
- 账本 pending 期间若长期无人触发（会话不再有事件也不调工具），补生效会推迟到该会话下一次活动；不设后台定时扫描。
- 不删除原始日志；不承诺还原被宿主裁掉/迁移的历史或临时执行状态。
