# 工具按需呈现（tool-presentation）

1.10.0 新增低频 `mnemos_skill`。按「技能体」发现，不常驻展开。

范围：`src/tool-presentation.js`、`src/presentation-catalog.js`、`src/presentation-sdk.js`、`test/presentation-*.test.js`。
呈现模块只负责**展示面**：把部分工具从 PTC 的 `tools:sdk` 常驻声明里移出，并提供按用途搜索、按名取真实契约的 `lookup`。
不取消注册、不改变执行链与权限、不代理执行，过滤器不改独立纪律段。

## 1. 接入接口

```js
import { createToolPresentation, LOW_FREQUENCY_TOOLS, OLD_NAME_ALIASES } from './tool-presentation.js'

const presentation = createToolPresentation({ ctx, config })
presentation.setTools(toolDefs)        // 可选；通常注册工具后调用一次
// presentation.description -> 常驻用途短注，接在 mnemos_service 描述末尾
// presentation.lookup(args, exec) -> 在 mnemos_service.execute 中响应 action=discover|describe
```

- `createToolPresentation({ctx, config, hiddenTools?, setTools?, tools?})` 返回 `{description, lookup, setTools, hiddenTools}`（`hiddenTools` 是请求名单，不是作用域生效名单）。
- 构造时自动注册 `ctx.on('system-prompt/assemble', listener)`。
- `setTools(defs)` 接受工具定义数组，只读取 `name`/`description` 作为索引候选；再次调用会替换索引。`setTools`/`tools` 也可作为构造参数传入数组。
- `config.hiddenTools`（或直接 `hiddenTools` 参数）可覆盖默认隐藏名单；但裁剪仍受下面“过滤门禁”与“替代入口门禁”约束。
- 导出：`LOW_FREQUENCY_TOOLS`、`OLD_NAME_ALIASES`、`HOST_DEFERRED_TOOLS`、`HOST_REPLACED_TOOLS`、`DEFAULT_HIDDEN_TOOLS`、`GATEWAY_INDEX_NOTE`，以及 `filterToolsSdk(text, hidden)`、`parseToolsSdk(text)`。

## 2. 列表与默认行为

| 集合 | 内容 | 是否进 tools:sdk（满足门禁时） | 是否进 discover 索引 |
| --- | --- | --- | --- |
| `LOW_FREQUENCY_TOOLS` | mnemos_constitution / curate / maintenance_list / heartbeat / heartbeat_toggle / propose_skill / skill | 否 | 是（用途可查） |
| `OLD_NAME_ALIASES` | mnemos_dormant / mnemos_delete / mnemos_task_open / update / cite / done / close | 否；对应替代入口可见时 | 否（旧名兼容：describe(tool) 仍可取当前契约） |
| `HOST_DEFERRED_TOOLS` | schedule_create / edit / list / view、plugin_manager、subagent_fork | 否 | 是；`subagent_fork` 用途含“从已有上下文分叉” |
| `HOST_REPLACED_TOOLS` | subagent / list_agents / list_subagent_models | 否；mnemos_agent 可见时 | 否（由 mnemos_agent 承接；按名 describe 仍可取契约） |

`DEFAULT_HIDDEN_TOOLS` 是以上四组的并集。未被列入的常驻入口（如 `mnemos_task`、`mnemos_task_gate`、`mnemos_task_handoff`、`mnemos_agent`、`mnemos_recall`）不裁剪；它们是否出现在 `setTools` 索引里由调用方决定，且始终受当前作用域实测可见性约束。

## 3. PTC `tools:sdk` 裁剪（只改提示文本）

依据本机 DSH **0.4.0-rc.2** 源码（`dsh-tool-registry-ptc`、`dsh-system-prompt`、`dsh-tools`）：

- PTC 根注册 `tools:sdk` section，文本由 `renderToolsSdk(bindings(toolStep))` 生成：固定说明 + 公共 TS 头 + 每工具一块 `Available \`run_code\` tool \`<name>\`:`、可选单行描述、`\`\`\`ts` 签名块。
- `systemPrompt.assemble()` 在收集 provider 后运行 `system-prompt/assemble` waterfall；返回的 sections 文本生效（complete section 仍会被宿主恢复为唯一段），而 `tools` 声明由 provider 拥有，waterfall 改不了。
- `run_code` 执行时，PTC 运行时从 `entry.bindings(exec)`（`ptc.ts:778`）用 `projectBindingSchema` 重新构造内层绑定，与本段提示文本独立。

因此本模块：

1. `await next()` 后用 `filterToolsSdk` 只处理 `name === 'tools:sdk'` 的 section；其他 sections/contexts/variables/`tools` 原样返回。
2. 只删除生效名单内工具块；公共头与保留块**逐字节不变**，不会整段替换成用途短注，也不改任何独立提示段（例如 `tool:schedule` 的“创建/修改定时任务须用户明确授权”授权提示原样保留，审批与授权语义由原入口继续约束）。
3. 严格识别规范格式：首块前必须含 `Program-only SDK bindings:`、恰有一组 `\`\`\`ts` 围栏并以围栏结束；每个工具块必须匹配 `Available \`run_code\` tool \`<name>\`:` + 可选单行描述 + `\`\`\`ts` 签名块，签名以 `tools.` 或 `tools[` 开头且含 `: (args:`、`=> Promise<`，签名内不得再含工具标题或空行；**SDK 标题名必须与签名里的绑定名一致**（`tools.<ident>` 或 JSON 字符串的 bracket 形式），解析/比对不上判为结构不可信。
4. **识别失败原样**：结构不符、标题与签名不对应、名单为空、没命中或任何异常都返回原文本/原 presentation；`parseToolsSdk` 对失败返回 `null`。
5. `filterToolsSdk` 纯函数在名单覆盖全部工具时返回的文本等于宿主 `renderToolsSdk([])`（测试覆盖 `function-body`/`repl`/`script` 三种格式）。

### 过滤门禁：宁可不省，不让工具不可找

钩子先看当前组装上下文，任一条件不满足就**整段不过滤**：

- 组装上下文必须能确定当前作用域：`context.scope ?? context.toolStep?.agent`；无作用域不裁剪（不默读全局）。
- `ctx.tools.getRegistration` 必须是函数；不支持就不裁剪。
- 当前作用域必须能查到网关入口 `mnemos_service`（`getRegistration('mnemos_service', scope)` 返回定义）；查不到/抛错就不裁剪。网关自身即使被写进 `hiddenTools` 也不裁剪。

在网关可见的前提下，替代入口门禁逐组生效：

- 当前作用域看不到 `mnemos_recall` → `mnemos_dormant`、`mnemos_delete` 保留在 SDK。
- 当前作用域看不到 `mnemos_task` → `mnemos_task_open/update/cite/done/close` 全部保留。
- 当前作用域看不到 `mnemos_agent` → `subagent`、`list_agents`、`list_subagent_models` 保留。
- 其余默认隐藏项（低频工具、schedule_*、plugin_manager、subagent_fork）在网关可见时仍裁剪。

因此 `createToolPresentation` 下网关块永远保留；纯 `filterToolsSdk` 才可能得到空 SDK。

### 边界

- **native 根不压缩**：native 模式的工具声明走 `ctx.systemPrompt.tools()` provider，`system-prompt/assemble` 的 `tools` 数组不可改；本模块不改注册、不改 `restrict`，所以 native 会话仍看到完整声明。这是呈现模块的硬边界，不是遗漏。
- 隐藏工具仍在 PTC 运行时绑定里（注册不变、权限不变）：模型若知道名字/从 discover 取得契约，仍可在程序里调用；`mnemos_service` 的网关只返回契约、不代理执行。
- 组合入口用同一调用作用域核原名注册、`tools/pre-execute` 和守卫。原名被禁、取消、需审批或无法核验时不执行。不是二次调用原工具；若有仅在执行或输出包装器实施的额外限制，须同时覆盖组合入口。 详见[派工策略](work-agent.md)。
- 旧会话历史/提示增量、`complete` 系统提示段由宿主 admission 决定；呈现模块只影响后续 assemble 结果，不重写已入历史的消息。
- 任何 DSH 版本变化导致 `tools:sdk` 文本格式改变时，钩子会原样返回（不裁剪、不报错）；需要按新渲染器重核格式后更新测试。

## 4. `lookup(args, exec)`

返回 Promise；只读、不执行任何工具。作用域只取 `exec.agent ?? exec.toolStep?.agent`；**两者都没有时拒绝** `{ok:false, code:'NO_SCOPE', reason:'缺少当前作用域，拒绝读取全局工具视图'}`，绝不默认读全局。每次都用 `ctx.tools.getRegistration(name, scope)` 实时解析当前可见注册（受 `tools.restrict` 与同名遮蔽影响）。**`setTools` 只提供候选与用途文字，绝不作为可见性或契约缓存。**

### action=discover

- 参数：`action:'discover'`，可选 `query`（1–128 字符，空白分词需全部命中；省略则列索引）、`offset`（非负安全整数）。
- 成功：`{ok:true, items:[{tool, purpose}], nextOffset?}`；每页最多 20 项、约 12000 字符。
- 检索语料：工具名、用途短注、静态别名、当前注册的实时描述；按完全名/别名/用途/描述/子串打分排序。
- 四个指定用途动词可按原词命中：`把可复用的方法提议为新技能`→mnemos_propose_skill；`创建和管理定时任务`→schedule_create/edit/list/view；`从已有上下文分叉`→subagent_fork；`查看维护清单`→mnemos_maintenance_list（均要求该工具在当前作用域实时可见）。
- 旧别名与被 `mnemos_agent` 替代的宿主名不出现在索引里；`subagent_fork` 可出现。

### action=describe

- `{action:'describe', tool}`：单项契约 `{ok:true, result:{name, description, parameters, output?}}`，全部为当前注册定义的副本；当前作用域不可见或不存在时 `{ok:false, code:'UNKNOWN_TOOL'}`（旧名/被替代宿主名只要仍注册仍可这样查到真实契约）。
- `{action:'describe', query, offset?}`：只返回命中的完整契约 `{ok:true, items:[...], nextOffset?}`；每页最多 **3** 个且约 24000 字符（每个均至少放 1 个），避免一次拉回整组定时声明。
- 旧别名虽不在 discover 索引，仍可用 `describe(tool)` 按名取当前契约（兼容）。

### 失败码

`INVALID_INPUT`（参数形状/组合/offset）、`INVALID_QUERY`（空、纯空白、超 128 字符）、`INVALID_ACTION`、`NO_SCOPE`（exec 无作用域）、`TOOLS_UNAVAILABLE`（`ctx.tools.getRegistration` 不可用）、`UNKNOWN_TOOL`、`INVALID_CONTRACT`（契约克隆失败）。返回为 `{ok:false, code}`（`NO_SCOPE`、`TOOLS_UNAVAILABLE`、`INVALID_CONTRACT` 自带 `reason`；其余通用码由 `serviceResult`/`diagnose` 链路补中文 reason），不带 `service` 标签。

## 5. 常驻用途短注

`GATEWAY_INDEX_NOTE` 位于 `mnemos_service` 描述末尾，保留用途提示：

> 网关索引：用 action:"discover" 按用途找工具，action:"describe" 取当前作用域真实调用契约；契约只返回、不执行，查到后按原工具名调用，权限不变。可按用途：读取宪法、整理身份与经验、把可复用的方法提议为新技能、查看维护清单、运行心跳维护、创建和管理定时任务（创建或修改须用户明确授权，委派子代理不能用）、管理插件、从已有上下文分叉、派工与查看子代理及模型、推进与收尾任务图、会话降权与真删、写入和召回记忆等。旧名仍可调用，不主动展示。

## 6. 测试与证据

```
node --test test/presentation-gateway.test.js test/presentation-sdk.test.js
npm run test:host
npm run test:pack
```

- `test/presentation-gateway.test.js`：导出集合；用途短注只含用途动词/不含工具名且含四个指定短语；钩子只改 `tools:sdk`、其余 section（含 `tool:schedule` 独立授权提示）原样、下游修改保留；识别失败原样；hiddenTools 覆盖；discover 按用途/作用域过滤与四个短语原词命中；describe 取当前作用域契约（B 作用域限制使缓存失效）；describe(query) 限量分页；NO_SCOPE 拒绝且不读全局；lookup 从不调用 execute；过滤门禁（网关不可见/替代缺席/无作用域/无 getRegistration 均不过滤，网关自身不被裁）；setTools 初始化/替换。
- `test/presentation-sdk.test.js`（本机真实渲染）：通过 `DSH_NODE_EXECUTABLE` 以 `ELECTRON_RUN_AS_NODE=1` 导入本机 DSH 的 `renderToolsSdk` 生成基线；先断言未过滤基线包含隐藏声明（负对照），再断言过滤后隐藏块消失、preamble 与保留块逐字节不变、三种格式全隐藏等于 `renderToolsSdk([])`、结构破坏（含标题与签名名不一致；bracket 名如 `weird-name` 的正常对照）一律原样返回。

### 真实宿主集成证据（lab 试验台，本机离线）

```
npm run test:host   # 在源码包运行；另需本机 DSH 及 1.8.3 对照基线
```

- 开发试验台（源码包提供脚本，安装包不含试验台）：`dev-lab/host-harness.mjs` + `test/state-host-ptc.test.mjs`，真实 Cordis 4.3 + `dsh-system-prompt` + `dsh-tools` + `dsh-tool-registry-ptc`（旧 1.8.3 插件 + 假宿主/替代工具，替代 runtime 走真实 `run_code` 执行与嵌套工具 pipeline）。
- 实测 waterfall 按 `(assembly, context, next)` 调用；`await next()` 后只有 `tools:sdk` 的 text 被替换，sections 数量/顺序与其他 section 文本不变，`assembly.tools` 仍只有 `run_code`。
- 宿主替身用例只验证过滤与权限，不用来比较体积。保留的块和前言逐字一致。
- 被隐藏的 `mnemos_maintenance_list` / `schedule_create` 仍能在真实 `run_code` 程序里 `await tools.<name>(...)` 成功执行（注册与执行链未动）。
- 对某 agent 用真实 `ctx.tools.restrict({deny:['mnemos_remember']})` 后：该 agent 的 SDK 无该块、`describe` 返回 `UNKNOWN_TOOL`、程序里绑定为 `undefined` 且调用被拒；未受限 agent 仍可描述并绑定。
- 缺 `mnemos_task` 时旧 task_* 保留；缺 `mnemos_agent` 时 subagent/list_agents 保留；网关不可见时完全不裁剪；仅剩网关块时结果 = 真实基线 preamble + 网关块原文；不可识别文本原样；无命中逐字节同。
- `test/state-host-new-plugin.test.mjs` 另行加载实际插件。`scripts/check-state-size.mjs` 在同一轮组装中量取插件声明过滤前后的块数、UTF-16 码元与 UTF-8 字节，并与 1.8.3 比较。结果随宿主、作用域与版本变化，不代表整个会话或模型 token 数。

未验证边界：complete section 的宿主恢复规则 lab 未实测（本组合无 complete section）；旧会话历史/提示增量的 admission 行为未单独实测；native 根本不压缩。未测试真实会话/账号，未联网、未改原树/宿主/配置/真实库。
