# 独立整理通道（curation-channel）

适用版本：Mnemos 1.10.0。

## 1. 需求与边界

- 整理有独立的模型和供应商设置，不把自动任务投递给某个会话。
- 心跳直接走无工具模型通道，身份和经验整理不再查找空闲会话。
- 通道规则：未配不发、不默换通道；区分模型尝试、提案保存、应用成功；失败进入短冷却；手动 `mnemos_curate` 保持兼容。
- 本文的离线验证使用临时目录与假模型流。实际启用后会调用配置的提供方，可能发送材料、产生费用并应用修改。

## 2. 配置

新增三个 `Config` 项（均 `.volatile()`，客户端设置页「自动整理」分组可编辑）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `curationProvider` | `''` | 自动整理专用提供方。留空不自动调用；不回退到会话/aux/review/validate 路由 |
| `curationModel` | `''` | 自动整理专用模型。与提供方必须同时填写才生效 |
| `curationFailureCooldownMinutes` | `60`（最小 1） | 自动整理失败（或未应用成功）后的重试冷却，单位分钟 |

已有项语义不变：`curationEnabled` 仍只控制是否自动触发；`identityCandidateTrigger` / `identityFallbackDays` / `experienceIntervalDays` / `identityCooldownHours` 仍驱动 `evaluateCurationDue` 的到期判据。

路由解析（`resolveCurationRoute`）：

1. `curationProvider` 与 `curationModel` 去空白后都非空 → `{ ok:true, provider, model, source:'dedicated' }`。
2. 两者都为空 → `CURATION_ROUTE_UNCONFIGURED`。
3. 只有其一 → `CURATION_ROUTE_INCOMPLETE`。

自动通道只按上述结果行动；未配置时返回 `{ ok:false, skipped:true, code, reason }`，不调用 `llm.stream`、不写台账、不占冷却、不查询任何会话服务。

## 3. 自动整理流程

`src/index.js` 只做薄接线：

- `runAutoCuration(ctx, store, action, cfg)` → `runAutoCurationChannel({ ctx, store, action, config: cfg })`。
- 心跳 `curation_due`：先 `evaluateCurationDue(store, ...)`，`due=false` 直接返回；`due=true` 才调用 `runAutoCuration`。
- `makeCurateTool` 的 `execute` → `curationResult(await runManualCuration(...))`（保留完整工具声明/渲染，满足 F-15 与 teaching-receipts 提取）。

`runAutoCurationChannel` 顺序：

1. 校验 `action ∈ {identity, experience}`。
2. 解析独立路由；未配/只配一半 → skipped，退出。
3. `ctx.get('llm')` 必须是带 `stream` 的对象，否则失败 `CURATION_MODEL_TRANSPORT`（不写台账、不冷却，下个心跳仍会检查）。
4. 台账认领 `claimCurationAttempt`（文件锁 + 原子写），冷却中/运行中 → skipped。
5. `performCurationRequest`：`store.ensureLoaded()` → `refreshFromDisk()` → `generateCurationProposal(llm, {provider, model}, store.memories.values(), action, signal)` → `store.remember(提案, tags:['curation-proposal','curation:<action>'], sessionId:null)` → `store.applyCurationProposal(proposalId, {taskId:null, expectedAction:action, signal, deadline})`。
6. `finishCurationAttempt` 记账并返回结果。

模型调用只经 `readIsolatedJSON`（`src/isolated-stream.js`）：请求体仅 `provider`、`model`、`signal`、`messages`，**不传 `tools`**；回复必须是单个完整 JSON 对象，超长/截断/非 JSON/引用越界等都有固定错误码。

## 4. 尝试台账与冷却

文件：`<dataFile>.curation-channel.json`（与 `memory.json` 同目录），加锁文件 `<上述路径>.lock`。损坏或锁不可用时不调用模型（`CURATION_STATE_UNAVAILABLE`），不让自动整理静默重复。

按 action 独立记录：

```json
{
  "version": 1,
  "actions": {
    "experience": {
      "attempt": { "at": 0, "finishedAt": 0, "outcome": "running|saved|failed", "token": "...", "code": "...", "proposalId": "..." },
      "application": { "at": 0, "ok": true, "proposalId": "...", "revisionId": "..." },
      "lastApplied": { "at": 0, "proposalId": "...", "revisionId": "..." },
      "lastFailure": { "at": 0, "code": "..." },
      "consecutiveFailures": 0
    }
  }
}
```

- `attempt.outcome='running'`：持有认领 token；超过 `CURATION_RUNNING_STALE_MS`（6 分钟，> 300 秒模型截止）仍为 running 视为崩溃/中断，按失败冷却处理。
- `attempt.outcome='saved'`：模型调用与提案保存成功；**不等于应用成功**，必须另看 `application.ok`。
- `application.ok=true` 且 `attempt.outcome='saved'`：最近一次尝试为成功应用；不进入失败冷却（下一次由 `evaluateCurationDue` 的 revision/周期决定）。
- 其它组合（failed、saved 但 application 不 ok、应用被拒、取消、超时、台账写入未确认）：按最近一次失败时间进入失败冷却（默认 60 分钟）。
- `finishCurationAttempt` 必须 token 匹配并处于 running；否则返回 `CURATION_ATTEMPT_MISMATCH`，不覆盖别人的认领。
- 冷却判读为纯函数 `inspectCurationCooldown`，可单测；认领与记账都在文件锁内完成，跨进程/重载共享同一台账。

自动结果约定（供心跳与手动 `mnemos_heartbeat` 观察）：

- `ok:true` 仅当提案保存、应用成功、台账记账都成功；`saved`、`applied`、`proposalId`、`revisionId` 分别给出。
- `ok:false, skipped:true`：未发起模型调用（`CURATION_ROUTE_UNCONFIGURED` / `CURATION_ROUTE_INCOMPLETE` / `CURATION_IN_PROGRESS` / `CURATION_FAILURE_COOLDOWN`）。
- `ok:false, skipped` 缺省：真实失败（`CURATION_MODEL_TRANSPORT`、`CURATION_JSON_INVALID`、`CURATION_MATERIAL_TOO_LARGE`、`APPLY_REJECTED`、`SAVE_UNCONFIRMED`、`APPLY_UNCONFIRMED`、`TIMEOUT` 等）。
- 心跳 `src/heartbeat.js`：`curation_due` 的 `run.ok===false && !run.skipped` 记为维护失败；`skipped` 不算失败；只有非 skipped 的成功尝试才写 `MAINTENANCE_RECOVERED`。

## 5. 手动 `mnemos_curate` 兼容

- 工具名、参数（`action`）、输出 schema/render、超时（`timeoutMs=420000`，内部 300 秒模型截止）保持不变。
- 路由：专用配置完整时优先用专用路由；两个都未配置时沿用调用会话的 `requestHeader().config`（旧行为，兼容既有调用）；只配其中一个时返回 `CURATION_ROUTE_INCOMPLETE`，不猜、不静默切换。
- 手动调用不写自动台账/冷却；它通过 `applyCurationProposal` 产出的 revision 自然影响到期判据。
- 取消/超时/保存后未应用/异常阶段码沿用 1.8.3：`CANCELLED`、`TIMEOUT`、`CURATION_MODEL_TRANSPORT`、`CURATION_JSON_INVALID`、`CURATION_REFERENCES_INVALID`、`SAVE_UNCONFIRMED`、`APPLY_UNCONFIRMED`、`APPLY_REJECTED` 等；不把应用写成 `applied:true`。

旧模块 `src/curation-dispatch.js` 与 `src/curation-trigger.js` 的 `reserveIdentityAttempt` / `reserveExperienceAttempt` 仍保留（兼容旧测试/调用），但自动整理主路径不再使用空闲会话投递，也不再使用旧的投递预约作为冷却。

## 6. 已知边界与未验证项

- 真实宿主模型调用未在本次验证中发生（禁止联网、无真实账号）；只验证了假 `llm.stream`、假 store 与真实 `MemoryStore` 的本地文件往返。
- `mnemos_heartbeat` 工具超时为 360000 ms；自动整理内部截止为 300000 ms。心跳还包含其他维护操作，工具超时不代表某次应用已失败。应先核对台账。
- 失败冷却只影响自动通道；手动整理随时可用。冷却期间不会发模型请求。
- 台账损坏/锁冲突策略是保守拒绝（不调用模型），不会自动删除台账；需要时人工核对 `<dataFile>.curation-channel.json`。

## 7. 测试与复现

```powershell
# 在源码根目录运行
node --test test/curation-channel.test.js test/curation-deadline.test.js test/curation-material.test.js test/curation-trigger.test.js test/settings-live.test.js test/teaching-receipts.test.js
```

覆盖点：

- `curation-channel.test.js`：路由解析（未配/半配/专用优先/会话兼容）、台账跨重载与并发认领、token 失配、崩溃遗留 running 冷却、未配不调用模型也不查会话、专用 provider/model 无 `tools` 直调、`sessionId:null` 保存、失败冷却与到期重试、应用被拒不算成功、手动路由兼容、真实 `MemoryStore` 经验整理往返后到期判据转静、心跳失败/恢复上报、`index.js` 接线静态核对。
- `curation-deadline.test.js`：从 `index.js` 提取真实 `makeCurateTool` 定义并以共享 `runManualCuration` 执行，覆盖隔离模型、越界引用、取消、超时、材料过大、保存/应用未确认与提交安全等发行保护。
- `curation-material.test.js` / `curation-trigger.test.js`：直接整理材料/触发/投递预约/心跳保护的发行测试，自动投递旧测试已替换为“不找空闲会话、未配不发”的等价保护。
- `settings-live.test.js`：设置页 Field 数 21、volatile keys 31，并覆盖 `curationProvider` / `curationModel` / `curationFailureCooldownMinutes` 的字段存在与数值校验。
- `teaching-receipts.test.js`：仍能按 `function makeCurateTool(` 从 `index.js` 提取工具定义并渲染，不改该测试。
