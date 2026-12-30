# mnemos_agent 派工

> 适用版本：Mnemos 1.10.0。入口由 `src/index.js` 注册，派工模块、策略、台账和测试见下表。

## 1. 交付物与入口

| 文件 | 作用 |
|---|---|
| `src/work-agent.js` | 导出 `createWorkAgent({ctx, store, work, now?, providerName?})`，返回普通工具定义 `mnemos_agent`（不自行注册）；含 create/reuse/list/models 四动作、时序、失败补偿、输出渲染 |
| `src/agent-policy.js` | 宿主 API 门槛、模型路由授权与查询、原生工具作用域/守卫核查、确定失败的 code 白名单 |
| `src/tool-policy.js` | 组合入口共用原名执行前策略与守卫，按本次调用隔离 |
| `src/agent-ledger.js` | 派工台账侧车 `<store.dataFile>.agents.json`：文件锁 + 原子替换写 + 父会话/单号去重 |
| `test/agent-ledger.test.js` | 台账：路径、原子占位、并发写入、同单号锁、损坏/未知单拒绝 |
| `test/agent-policy.test.js` | 策略：宿主门槛、provider/深度、模型白名单、默认路由、预检、模型查询、原生工具门禁 |
| `test/agent-tool.test.js` | 真实 `MemoryStore` + 真实 `createWorkspaces` + 假 subagents/llm/tools 的时序、超时、复用、名单、只读邀讨论、补偿与门禁 |

工具定义形状沿用现有普通工具：`{name, description, parameters, output:{schema, render}, timeoutMs, execute(args, exec)}`。`output.schema` 在本模块定义（`AGENT_OUTPUT_SCHEMA`），只有 `ok` 必填，其余字段按动作出现。

**真实/假数据边界**：`agent-*.test.js` 不调用真实模型、网络、账号或真实会话；子代理宿主、LLM、tools 注册表都是注入 fixture，但 MemoryStore 与工作空间（`createWorkspaces`/SQLite）是真实实现。真实宿主门禁用例见 §8（lab 的 `test/state-host-agent-gate.test.mjs`）。

## 2. 本机宿主依据（DSH 0.4.0-rc.2）

以下均在本机安装的 DSH 0.4.0-rc.2 包源码中核对（2026-12-30）：

- `dsh-subagent/src/index.ts:234-272,352-475`：`ctx.subagents.startActivation(spec)` 支持本地 continuable 后端预留 `childId`；成功返回 `{childId, name, messageId, result, dispose}`；`spec` 可带 `agentOptions`、`maxDepth`、`delivery`、`signal`；启动失败清理半成品后拒绝。
- `dsh-subagent/src/types.ts:36-73,150-195`：`SubagentActivationSpec`、`SubagentStartRequest`；`agentOptions` 是 `{provider, model, reasoningEffort, maxTokens?}`。
- `dsh-subagent/src/manager.ts:376-475`：预留 `childId` 必须不存在；`assertChildIdAvailable` 同时查 resident agents、sessions、持久化；`startLocalNamed` 在 `submitMaterialized` 成功后才写父级 catalog。
- `dsh-subagent/src/index.ts:344-440`：`sendMessage(sender, targetId, content, {signal})`、`rootOf`、`resolveName`、`listDescendants`、`capacityOf`、`resolveMaxDepth`。
- `dsh-tool-subagent/src/model-selection.ts:126-175`：显式选模必须 `provider`+`model` 成对；`subagentModelSelection` 启用时只允许 `allowedRoutes()` 的精确路由，禁用/缺失时只允许父会话当前路由；`defaultRoute()` 在未给路由字段时替代父继承并清空 effort。
- `dsh-tool-subagent/src/list-models.ts:39-95`：模型查询按同一授权策略过滤，选择禁用时只展示父会话当前模型。
- `dsh-tools/src/index.ts:333-358,584-597`：`getRegistration(name, scope)` 会按作用域解析并让被 `restrict` 的原生工具返回 `undefined`；`checkGuards(execution)` 按同一作用域链执行已注册的单调守卫。
- `dsh-tools/lib/types/pipeline.js` 的 prepare 与 dispatch 分别发出 `tools/pre-execute` 和 `tools/execute`；`dsh-scope/lib/index.js` 生成作用域载体。Cordis 的 waterfall 保留事件接收者。
- `dsh-subagent/src/error.ts:13-88`：`SubagentErrorCode` 闭集；`src/index.ts:249-272` 的 `startActivation` 先校验 provider/能力/父代理存活再进入 manager。

### `providerName` 与实际宿主后端名

- 默认 `providerName = 'spawn'`。
- 本机 desktop profile 的 `cordis.patch.yml`（只读核对，722-737、855-875、1067-1086 行）把 `@deepseek-ai/dsh-tool-subagent` 配成 `provider: spawn` / `toolName: subagent`，另配 `provider: fork` / `toolName: subagent_fork`。
- `dsh-subagent-spawn-in-process/src/index.ts:17-42` 默认 `providerName: 'spawn'`；`dsh-subagent-fork-in-process` 默认 `'fork'`。
- 运行期 `resolveBackend(ctx)` 用 `ctx.subagents.getProvider(providerName)` 再核一次；`spawn` 缺失、不是 continuable、缺 `depthLimit`、或读不到数值 `resolveMaxDepth()` 都返回明确错误，**不静默换用其他后端**。create 动作的原生工具门禁也按 `providerName` 映射：`'fork'` 检查 `subagent_fork`，其余检查 `subagent`。

## 3. `mnemos_agent` 动作与参数

`action`: `create` | `reuse` | `list` | `models`。

| 参数 | 适用 | 说明 |
|---|---|---|
| `action` | 全部 | 必填 |
| `orderId` | create/reuse | 派工单号；按「父会话 + 单号」去重。create 缺省依次按 `taskId:assign`、`name`、description 摘要派生；reuse 缺省按 `target`+`prompt` 摘要派生。超时重试必须同内容并用同一单号 |
| `description` | create | 子代理短标签（去空白后 1-200 字符） |
| `name` | create | 可选；小写字母开头，字母/数字/连字符，≤32，不能是 `lead`（宿主同规则） |
| `prompt` | create/reuse | 交给子代理的自包含正文；原样进入子代理任务（前面只加 Mnemos 上下文块） |
| `target` | reuse | 子代理 id 或当前树中的名字/路径 |
| `workId` | create/reuse | 工作空间 UUID。create 省略时取父会话当前工作（`work.current(parentId)`，会懒建默认工作）；reuse 省略时沿用该子代理最近一次已启动 create 单记录的 workId |
| `write` | create/reuse | **默认 false**。false = 只读受邀（记录邀请，可 `discuss` 追加讨论，但不能 `switch`/`add_ref`/改主状态）；显式 true 才在放行/发送前授写。**false 不撤销已有写权**，已有写权的复用保持原样 |
| `retry` | create | 默认 false。仅当同单上一尝试超时/结果未定、且已核实宿主没有该子代理时，显式 `retry:true` 才允许用原 `childId` 再放行；时间流逝本身不会触发重发 |
| `taskId` + `assign` | create/reuse | 成对。create：预先把预留 childId 绑定为该任务图分工的 `workerSessionId`（只有任务图创建者会话可绑；分工须未绑定且 pending）。reuse：给出的分工必须已绑定到该子代理，不代绑、不改绑 |
| `provider` + `model` | create | 成对。受 `subagentModelSelection.allowedRoutes()` 或（设置禁用/缺失时）父会话当前路由限制；空串按宿主的 hasText 语义视为未给 |
| `reasoning_effort` | create | 需要同时给 `provider`+`model`；省略用模型默认；在绑定前用 `llm.resolveCallConfig()` 预检 |

### 返回与渲染

- create 成功：`{action:'create', ok:true, status:'started', orderId, childId, name, label, reused, workId?, write?, taskId?, assign?, provider?, model?, reasoningEffort?, messageId?, reconciled?}`。
- create 结果未定：`{action:'create', ok:true, status:'starting', orderId, childId, name?, label, workId?, write?, taskId?, assign?, note}` —— 未重派，调用方不应拿新单号猜一个平行代理。
- create 明确失败：`{action:'create', ok:false, code, reason, orderId?, childId?}`。
- reuse 成功：`{action:'reuse', ok:true, status:'sent', orderId, childId, name, messageId, reused, workId?, taskId?, assign?}`。
- reuse 结果未定：`{action:'reuse', ok:false, code:'SEND_UNCONFIRMED', status:'sending', orderId, childId, reason}`（绝不自动重发）。
- list：`{action:'list', ok:true, running, limit, agents:[...], orders?:[...]}`；agents 含根 `lead`、可续聊后代（id/name/status/description/root/workId/write/taskId/assign/orderId）与目录诊断行；`orders` 只列未决单（reserved/bound/bind_failed/starting/sending/failed，最近 20 条）。
- models：无 provider 返回 `providers`；有 provider 返回 `models`；provider+model 返回 `modelInfo`（含 `efforts`，默认项带 `default:true`）。
- render 输出简短文本；错误行是 `mnemos_agent <action> 失败：<code> — <reason>`。

## 4. 创建时序：先绑定再放行

`create`（同一 `父会话+单号` 在进程内串行，台账写用跨进程文件锁）：

1. 解析并校验参数。先对 `subagent` 和原文核对当前作用域、执行前策略和守卫（§8）。
2. 同单先核请求和状态。新单在内存拟定 `childId`，只读确认工作和分工。连同自动补入的正文、邀请或授写、正式绑定逐项预检。通过后才原子占位 `reserved`；预检期间单号被占用则拒绝。
3. 绑定前检查存活父代理、后端能力、模型白名单与默认路由，调用 `llm.resolveCallConfig` 校验选路。未通过不绑定。默认工作若尚不存在，先只读拟号；写入时遇到并发切换不改绑。
4. 记录解析后的工作空间与模型字段；先调用工作空间 `grant`：`write:true → grant(owner, workId, childId, true)`；`write:false → grant(owner, workId, childId, false)`（只读受邀）。回执核 `ok/workId/sessionId/ownerSessionId/write/readOnly`，再用 `work.access(childId, workId)` 复核：写权要求 `canWrite=true`；只读邀请要求 `invited=true && canDiscuss=true && canWrite=false`。失败则不放行。
5. 再调用 `store.updateTask({taskId, assign, status:'pending', workerSessionId: childId, sessionId: parentId})`；回执核 `ok`，再 `findOpenTask` 复核 `workerSessionId===childId`。若失败：**只回滚本次新授予/升级的权限**（见 §6），台账记 `bind_failed`，不放行。
6. 台账记 `bound`。使用已检查的完整正文，不在授权后再拼接。
7. 台账先写 `status:'starting', attempts+1`，再调用 `ctx.subagents.startActivation({provider: providerName, label, name?, childId, parent, prompt:[{type:'text',text}], signal, delivery:'parent', agentOptions?, maxDepth})`。`maxDepth` 来自 `ctx.subagents.resolveMaxDepth()`（数值；不省略宿主深度限制）。
8. 返回后核 `started.childId === 预留 childId` 且 `started.messageId` 是非空字符串；不满足则调用 `started.dispose()`、台账 `failed`/`HOST_UNSUPPORTED` 并拒单。满足则台账 `started`，记录 name/messageId。

测试用 `work.grant`/`store.updateTask`/`host.start` 顺序记录验证 `['grant','taskBind','start']`，且在 `start` 时刻读取真实 work/store 确认绑定已存在。

## 5. 状态、超时与「不明确不重发」

### 台账状态

`reserved`（已预占 childId，未绑定/未启动）→ `bound`（绑定完成，尚未调用 start）→ `starting`（已调用/正在调用 start，回执未确认）→ `started`；旁支 `bind_failed`（任务图绑定失败，无子代理）与 `failed`（预检失败或 start 明确拒绝，无已发布子代理）。reuse 单为 `reserved` → `sending` → `sent` / `failed`（另有 `SEND_UNCONFIRMED` 结果码，状态保持 `sending`）。

### 已绑定但未启动（`bound` / `bind_failed` / 预检 `failed`）

- **处理方式**：同 `orderId` 原样重试；允许重试预检类 `failed` 与 `bind_failed`（重新核验/补齐绑定）。`ensureWorkGrant` 对已满足的邀请/写权不重复修改；`precheckTask` 若发现分工已绑定到同一 childId 则视为已满足，**不调用 updateTask、不改绑**；随后继续 `startActivation`。
- **注意**：任务图 `workerSessionId` 已写入时，放弃该单**不会自动解绑**（现有 store 无 unbind 接口）。此时该分工仍指向预留 childId；未经所有者处理，不能把同一分工再绑给另一个 childId（`ASSIGNMENT_ALREADY_BOUND`）。
- 若 `startActivation` 明确失败，状态 `failed`；任务图绑定保留给同单重试，不会创建第二个 childId。

### `starting`（超时/结果未定）——不自动重发

- 同 `orderId` 再次调用时先核宿主：`probeChild` 依次读 `ctx.agents.get(childId)`、`sessions.get`、`sessionPersistence.stat`、`listDescendants(rootId)`。
  - catalog/存活/会话/持久化任一证实存在：只回报 `status:'starting'`（或 catalog 命中时记 `started`），**不再调用 startActivation**。
  - 完全无法核实（`probe.known=false`）：回报 `starting`，不重派。
  - 核实不存在（`probe.known=true && probe.exists=false`）：默认仍回报 `starting`；**只有请求显式带 `retry:true`** 才允许用同一 childId 再调用 `startActivation`。时间过去多久都不会自动重试（`staleMs` 参数已移除）。
- **什么证明已失败**：只有 `DEFINITE_START_FAILURE_CODES` 中的 code，且非 AbortError、`signal` 未中止、`probe` 未看到存在，才把 `starting` 记为 `failed`，同单重试才在无 `retry:true` 时也能重新 start。白名单（`src/agent-policy.js`）：
  - 能力/注册/预设：`UNSUPPORTED_CAPABILITY`, `DUPLICATE_PROVIDER`, `NO_PROVIDER`, `PROVIDER_CHANGED`, `PRESET_UNAVAILABLE`, `PRESET_SELECTION_DISABLED`, `PRESET_NOT_ALLOWED`
  - 模型/路由：`MODEL_SELECTION_DISABLED`, `INVALID_MODEL_SELECTION_SETTINGS`, `MODEL_ROUTE_NOT_ALLOWED`, `MODEL_UNAVAILABLE`, `LLM_PROVIDER_NOT_FOUND`, `MODEL_DOES_NOT_SUPPORT_IMAGES`, `UNSUPPORTED_REASONING_EFFORT`, `UNKNOWN_MODEL`, `MODEL_UNSUPPORTED`, `NO_ADAPTER`, `INVALID_CONFIG`
  - 深度/目录/父代理：`DEPTH_EXCEEDED`, `INVALID_DEPTH`, `INVALID_CWD`, `WORKING_DIRECTORY_UNAVAILABLE`, `EXEC_HOSTS_UNAVAILABLE`, `EXEC_HOST_CWD_UNSUPPORTED`, `UNAUTHORIZED`
  - 容量/生命周期/持久化：`ACTIVATION_LIMIT_REACHED`, `ACTIVATION_CLOSING`, `DRAINING`, `NOT_RESUMABLE`, `NOT_CONTINUABLE`, `CONTINUATION_UNAVAILABLE`, `PERSISTENCE_UNAVAILABLE`
  - 名字/目录查询：`INVALID_AGENT_NAME`, `DUPLICATE_AGENT_NAME`, `AGENT_NAME_NOT_FOUND`, `SUBAGENT_CONTROL_QUERY_UNAVAILABLE`, `SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE`, `SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE`
  - **不列入**：`CANCELLED`, `ABORTED`, `ACTIVATION_TEARDOWN_FAILED`, `PERSISTENCE_UNCONFIRMED`, `DUPLICATE_CHILD`, `TIMEOUT`, 未知/无 code 错误；这些一律视为不确定，保留 `starting`，不自动重发。
  依据是宿主契约：`SubagentErrorCode` 闭集与 README「Creation failures ... startup failures clean up partial resources」。`DUPLICATE_CHILD` 只证明「这个 childId 已存在」，不证明「本次没启动」，所以归入不确定并先 probe。
- 说明：`retry:true` 仍需 process 内同单锁与宿主 `startLocal` 的 childId/名字锁兜底；进程崩溃或跨进程同时重试时本模块不承诺跨进程恰好一次（见 §11）。

### `reuse` 的 `sending` / `SEND_UNCONFIRMED`

- 复用只有拿到 `messageId` 才确认投递。超时（含 `TIMEOUT`）、中止、未知错误码、无码或缺回执均保持 `sending`，返回 `SEND_UNCONFIRMED`。先核对原单。
- 同单号重试只返回 `SEND_UNCONFIRMED`，**绝不再次 sendMessage**；要再发必须显式给新 `orderId`（同 target+prompt 但新单）——这样重复发送是调用方的明确决定。
- 仅 `NOT_RESUMABLE`、`NOT_CONTINUABLE` 或 `UNAUTHORIZED` 且没有中止信号才视作明确拒收，写 `failed`，按 §6 补偿本次新增或升级的授权。

## 6. 工作空间邀请 / 写权（工作空间接口）

- 工作号由 `planCurrent` 只读确认，必要时用 `commitDefault` 创建。调用 `access` 确认成员权限。派工的 `grant` 与失败补偿在 SQLite 事务中比较授权版本；版本来自按成员单调递增的 `granted_at`，不是业务时间排序依据。无需公开传入。
- `write:false`（默认）：`grant(..., false)` → `{ok:true, write:false, readOnly:true}`；`access` 必须 `invited===true && canDiscuss===true && canWrite===false`。只读受邀可以读工作/讨论并用本人记忆 `discuss` 追加常设讨论；不能 `switch`、`add_ref`、`suspend/end` 或改主状态（这些由 work 事务检查）。
- `write:true`：`grant(..., true)` → `{ok:true, write:true, readOnly:false}`；`access` 必须 `canWrite===true`。可 switch、add_ref、讨论。
- `reuse`：默认 `write:false` 时，若目标还未受邀且父会话是所有者，会先 `grant(false)` 邀请只读再发送；若目标已有写权，**不降级**；显式 `write:true` 才升级写权。目标已是受邀可讨论/已可写时不再调用 grant，也不因父会话不是所有者而失败（无需变更权限）。
- **失败补偿精确到「本次改变」**：`ensureWorkGrant` 返回 `grantedNow` 与 `previous`（invited/canWrite/canDiscuss 快照）。任务图绑定失败时：
  - 本次新邀请（原本无成员）→ `revoke`；
  - 本次把原本的只读受邀升级成写权 → `grant(..., false)` 降回只读受邀（不撤销整条邀请）；
  - 原本已有写权（`grantedNow=false`）→ **不调用 revoke/grant**，绝不误撤已有权限；
  - 回滚失败则台账 `rollbackFailed:true`，错误文案提示所有者手动核对。 若所有者期间撤权或重新授权，以新决定为准；版本不符时跳过补偿，记 `superseded`。
- reuse 发送明确失败时同样按此回滚本次新授/升级；结果未定（`sending`）时**不回滚**，因为消息可能已送达，子代理需要权限继续工作。
- 测试证据：真实 `createWorkspaces` 下，默认 create 的 child 可 `work.discuss` 写入本人记忆引用并被 `work.discussion` 读到，但 `work.addReference` 与 `work.switch` 均返回 `{ok:false, code:'FORBIDDEN'}`；`write:true` 后 `access.canWrite=true`。补偿测试覆盖「回滚失败后已有写权保留、第二次失败不再 revoke、第三次成功」与「复用失败只回滚本次邀请」。

## 7. 模型授权与查询（不弱化宿主限制）

- `provider`/`model`/`reasoning_effort` 由 `normalizeModelRequest` 归一化：空串视为未给；`provider`+`model` 必须成对；`reasoning_effort` 需要二者。
- 显式路由：读取 `ctx.get('subagentModelSelection')?.allowedRoutes()`（启用时）并按精确 `provider/model` 匹配；服务缺失/禁用时只允许父会话 `agent.model.current()` 的精确路由。不允许时在绑定前拒绝 `MODEL_ROUTE_NOT_ALLOWED`。
- 未显式给路由：先看 `provider.agentRouteDefaults`；否则若 `subagentModelSelection.defaultRoute()` 有值则作为子代理路由并清空 effort（模型默认）；否则不传 `agentOptions`，继承父会话模型/effort。
- 预检：当得到 `agentOptions` 时，要求 `provider.capabilities.agentOptions===true` 并调用 `llm.resolveCallConfig({provider, model, reasoningEffort?}, signal)`；没有 `llm` 服务则 `LLM_UNAVAILABLE`。校验失败（如 `UNSUPPORTED_REASONING_EFFORT`）在任何工作空间/任务图绑定前返回。
- `models` 动作：无 provider 列允许的供应商；有 provider 列允许的模型（设置禁用时只返回父会话当前模型，不暴露整个模型目录）；provider+model 用 `llm.resolveModelInfo` 返回模型信息与 efforts（标默认项）。设置读取异常原样带 code 返回（如 `INVALID_MODEL_SELECTION_SETTINGS`）。
- 不修改用户默认模型、不写 `model/selection` 到父会话；子代理模型选择由 `startActivation` 的 `agentOptions` 交给宿主记录。

## 8. 原名、作用域和执行前策略

组合工具不能成为绕过原生工具禁止的后门。每个动作先调用 `assertNativeToolAllowed({ctx, exec, name, args})`：

| 动作 | 原生工具名 |
|---|---|
| create | `subagent`（`providerName==='fork'` 时 `subagent_fork`） |
| reuse | `send_message` |
| list | `list_agents` |
| models | `list_subagent_models` |

- 用 `ctx.tools.getRegistration(name, exec.agent)` 按当前代理作用域解析；返回 `undefined` → `NATIVE_TOOL_RESTRICTED`（`restrict({deny})` 隐藏或原生工具未装载）。
- `src/tool-policy.js` 只在外层 `tools/execute` 期间按执行对象保存 Cordis 作用域载体。核同一 agent，按原名、原定义、冻结参数副本和独立令牌调用同作用域 `tools/pre-execute`。PTC 同时重建原名契约。
- 只接受 `allow`。拒绝、取消、需审批分别返回 `TOOL_POLICY_DENIED`、`TOOL_POLICY_CANCELLED`、`TOOL_APPROVAL_REQUIRED`。异常、无接收者或注册失效时拒绝。组合入口不代发审批，也不会把外层许可视为内层许可。
- 然后调用 `checkGuards`；只有 `undefined` 放行。拒绝为 `NATIVE_TOOL_GUARDED`。提交前复核注册、守卫和工作权限。工作操作还检查 `mnemos_work` 的 `current`（隐式工作）、`grant`（有变更时）；绑定检查 `mnemos_task` 的 `update` 和 `mnemos_task_update`。
- 原文与补全后的投递内容不同时，两者都核。复用时先查正式分工是否已绑定该目标，再授写。预检拒绝时不创建新单、不授权、不绑定、不投递。授予后、发布前确认撤权时，尝试按版本补偿本次新增权限；已经写入的任务绑定不能自动解除。
- `test/state-host-agent-gate.test.mjs` 从实际插件入口加载，走真实 Cordis、NativeToolRegistry 和执行管线。用四个原生工具定义替身，核允许、restrict、guard、原名策略、最终消息、隐含授写及正式绑定。代理、账号和模型服务为替身。PTC 的合并写动作另见 `test/state-host-new-plugin.test.mjs`。

## 9. 明确拒绝不能安全绑定的宿主

以下任一不满足即返回明确错误、不进入绑定/启动：

- `ctx.subagents` 缺 `CREATE_HOST_METHODS` 中任一：`startActivation, sendMessage, getProvider, resolveMaxDepth, resolveName, selectModel, namesOf, rootOf, listDescendants, capacityOf` → `HOST_UNSUPPORTED`。
- 后端未注册 / 非 continuable / 缺 `depthLimit` / 宿主 `resolveMaxDepth()` 不是非负安全整数 → `SUBAGENT_PROVIDER_UNAVAILABLE` / `SUBAGENT_PROVIDER_UNSUPPORTED` / `UNSUPPORTED_CAPABILITY` / `DEPTH_POLICY_UNAVAILABLE`。
- `ctx.agents` 缺失或 `agents.get(parent.id) !== parent` → `HOST_UNSUPPORTED` / `UNAUTHORIZED`（在绑定前）。
- 工作空间：`work.access/current/grant/revoke` 缺方法、`access` 非 ok、父会话非所有者、工作 ended → `HOST_UNSUPPORTED` / `WORK_*` / `NOT_OWNER`。
- 任务图：`store.findOpenTask/updateTask` 缺失 → `HOST_UNSUPPORTED`；图不存在、非创建者、分工不存在/已绑定他人/非 pending → `TASK_NOT_OPEN` / `NOT_GRAPH_OWNER` / `ASSIGNMENT_*`。
- 模型：`llm`/`resolveCallConfig`/模型查询方法缺失 → `LLM_UNAVAILABLE`；设置服务存在但缺 `allowedRoutes`/`defaultRoute` → `HOST_UNSUPPORTED`。
- 台账：`store.dataFile` 缺失 → `LEDGER_PATH_UNAVAILABLE`；台账损坏/锁不可用 → `LEDGER_CORRUPT` / `LEDGER_LOCK_FAILED`。
- 调用方缺 `exec.agent` → `NO_PARENT_AGENT`。
- 原生工具被 restrict/guard 拒绝或 tools 服务缺失 → `NATIVE_TOOL_RESTRICTED` / `NATIVE_TOOL_GUARDED` / `HOST_UNSUPPORTED`。 旧名执行前策略拒绝见 §8。
- 宿主返回的启动回执与预留 childId 不符或缺 `messageId` → 尝试 `dispose()` 该实例，台账 `failed`，返回 `HOST_UNSUPPORTED`；**任务图绑定可能已存在，需人工核对**（当前接口无 unbind）。

## 10. 台账与隐私

- 文件：`<store.dataFile>.agents.json`。修改在锁内进行，原子替换前再核对锁。
- 以父会话和单号为键。存标识、标签、状态、绑定、模型、`promptDigest`、时间和错误摘要，不存提示正文。派工前拒绝疑似凭据；错误摘要去敏。不要把检测当作泄密保证。
- 损坏台账 fail-closed（`LEDGER_CORRUPT`）；未知单 patch 抛 `ORDER_NOT_FOUND`。
- 注意：`label` 会显示/存台账；不要把它当秘密容器。

## 11. 已知限制与未验证边界

1. **没有任务图解绑接口**：已绑定但未启动/放弃的单，`workerSessionId` 保留；同一分工不能另绑其他 childId。
2. **跨进程/崩溃恰好一次未证明**：同进程同单号串行有测试；跨进程靠台账原子占位 + 宿主 childId 锁；若进程在绑定与启动之间崩溃，或两个进程同时处理同单，仍可能出现「已绑定但未启动」或启动失败需人工核对，不应宣称严格 exactly-once。
3. **真实启动超时未在真机复现**：`AbortError`/`TIMEOUT`/无 code 等不确定路径与 `retry:true` 由 fake host 单测覆盖；真机 `dsh-subagent` 的异步启动超时、取消回落未用真实模型/子代理验证。
4. **检查范围**：不另发一轮原名 `tools/execute` / `tools/post-execute`，不执行原生主体。只在这些包装器内生效的额外限制，应同时覆盖组合入口或禁用它。依赖本机 DSH 版本的事件和作用域语义。
5. **原生工具名按本机固定名**：`subagent` / `send_message` / `list_agents` / `list_subagent_models`；若自定义 preset 改了 toolName（非本机默认），门禁会按这些名字找不到原生工具而拒绝（保守）。
6. **工作及策略并发**：投递前复核，不能与宿主发出消息构成同一事务。投递后权限变化以工作工具实时检查为准。不保证线上运行中更换策略立即中止已受理操作。
7. **`defaultModel` 与显式路由**：按宿主语义，默认路由替代父继承（带 effort 清空），但显式路由仍受 `allowedRoutes()` 限制；未修改宿主的策略服务。
8. **LLM 错误白名单**：只列了发布前校验类 code；其他 LLM/运行期错误按不确定处理。
9. **尚未测试真实模型/网络/账号/真实子代理进程**：按任务约束全程未联网、未调用真实模型、未创建真实子代理、未改宿主/预设/真实库。
10. **复用目标**：只接受当前派工树内 `mode==='continuable'` 的后代；不能发给自己或根 `lead`；显式给出的 `taskId`+`assign` 必须已绑定到目标，否则拒绝。

## 12. 需求对照

| 需求 | 落点 / 证据 |
|---|---|
| 创建/复用/名单/模型查询 | `mnemos_agent` 四动作；`test/agent-tool.test.js`、`test/agent-policy.test.js` |
| 工作空间与可选图正式分工绑定 | §4 步骤 4/5；`ensureWorkGrant`、`precheckTask/applyTaskBinding`；时序测试 `['grant','taskBind','start']` |
| 传讨论区入口、模型供应商/思考强度 | `buildPrompt` 注入 workId + `mnemos_work` switch/discuss/discussion/detail（不传 seq）；`agentOptions` 含 provider/model/reasoningEffort；§7 |
| 轻量写权 | §6：默认只读受邀可讨论；显式 true 才写；不降级已有写权；精确补偿 |
| 预留真实 childId、先绑定再放行 | randomUUID 占位；startActivation 带同一 childId；绑定前不启动；返回回执核 childId/messageId |
| 避免超时重派/串单 | §5：starting 永不自动重发；同单不同内容 `ORDER_CONFLICT`；reuse 未确认不重发；任务分工绑定他人拒绝 |
| 宿主授权/限制不弱化 | §7 模型白名单/默认路由/预检；`maxDepth` 不省略；`providerName` 存在性与能力核对；§8 原生工具门禁 |
| 不能安全绑定显式拒绝 | §9 门槛与错误码；`resolveBackend` 方法/能力检查；`probeChild` unknown 不放行 |
| 插件接入 | `src/index.js` 注册，台账单独保存，绑定用 `updateTask`，无解绑接口 |
| 时序和错误注入 | `agent-tool.test.js`、`agent-policy.test.js`、`agent-ledger.test.js`，使用真实 MemoryStore 和工作空间，代理与模型用替身 |
| 真实宿主实测 | `test/state-host-agent-gate.test.mjs` 和 `test/state-host-new-plugin.test.mjs`（原生与 PTC 管线；业务服务与 PTC 执行器为替身） |

## 13. 复现命令

```powershell
# 在源码根目录运行
node --test test/agent-ledger.test.js test/agent-policy.test.js test/agent-tool.test.js
npm --offline run test:host   # 在源码包中运行，另需已安装的 DSH 与 1.8.3 对照源码
```

宿主集成测试由 `npm run test:host` 统一准备环境并运行。
