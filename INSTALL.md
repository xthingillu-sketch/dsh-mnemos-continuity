# 安装与配置 Mnemos（v1.8.0）

## 先决定是否需要外部工具

只用记忆、规则和任务协作时，直接按下文安装，不需要任何外部账号。新装后可向 `mnemos_service` 传 `{"action":"list"}`，空数组就是预期结果。

要接外部工具时，先选择一个小范围只读查询。把工具清单和账号授权分开配置；不要把模板复制进宿主自动加载目录。升级前备份本地绑定，重启后逐项检查授权。

[网关使用与配置](docs/service-gateway.md) · [B 站 MCP](docs/gateway-bilibili.md) · [抖音插件工具](docs/gateway-douyin.md) · [GitHub 仓库](docs/gateway-github.md)

> DSH `>=0.3.0-rc.1` 仅限定最低版本。后续升级不因未逐版列举而拒载，不保证未来接口兼容。升级后需检查工具和设置页。

不要用版本豁免绕过兼容检查。以下开关仅用于获准的隔离验收：

| 开关 | 默认 | 开启效果 |
|---|---|---|
| `streamGuardEnabled` | 关 | 首个 PTC 工具块参数持续异常空白时，请求宿主最多重试一次 |
| `fansearchIntentEnabled` | 关 | 联想开启时试用标题触发及用户意图排序 |

> 这份文件只写**你要做的事**：装、配、验证、排错、数据放哪。
> 它是什么、值不值得用 → `docs/01-简介.md`；有什么机制 → `docs/02-architecture-机制清单.md`；为什么这样设计 → `docs/03-设计者视角.md`。
> 装完先用 `mnemos_service({action:"help"})` 查看本地帮助。用 `topic:"start.setup"` 读取新装检查，不必全篇导入[手册](AI快速入门.md)。

## 三十秒摘要（省你十分钟）

Mnemos 是**装在你机器上的一套「让判断跨会话、跨模型继续可用」的东西** —— 记忆、技能、规则都是普通文件。
重点不是存了多少，而是**换模型/换会话之后还能被高效用上**。安装有个特点：**代码目录与数据目录是分开的**。

**先确认前提**：本插件跑在 **DeepSeek Harness（DSH）** 里。终端敲 `dsh --version` 出版本号 = 你有了；
没有的话，先去获取 DSH（本文件只讲插件）。

由此三条，后面的每一步都在为它们服务：

1. **这个包不含任何运行数据，也不含宪法** —— 覆盖安装不会碰到你的记忆；
2. **只有宪法初始化必须你本人做**（要设密码）；注册插件就是一条命令（见第 2 节），AI 可以代劳，**宪法不该代劳**；
3. **装完要确认的不是"它跑起来了"，而是"它找对了数据在哪"** —— 看一眼日志就知道。

> **保守起步（推荐第一次就这么做）**：装完先关掉后台维护 —— `heartbeatEnabled: false`（见第 10 节），
> 只留"写记忆 / 召回 / 任务续接"，确认对你真有用再一项项开回来。
> 空闲学习已在 v1.7.1 移除，开放任务改由宿主自动化任务承担；所以第一晚不会有 learner 的自动 AI 调用。
>
> **关掉之后还剩什么**（这张表就是"保守起步"的全部代价，先看清再决定）：
>
> | 仍然可用 | 暂时失效（都在心跳里） |
> |---|---|
> | 写记忆 / 检索 / 取详情 · 标记作废 · 暂时无关 · 真删除 · 隔离验证 · 任务图工具 | 闲置降权 · 按龄归档 · 超量归档 · 验证记录超窗销毁 · 孤儿任务图回收 · "该用未用"判定 · 技能评审 · 定时整理 |
>
> 也就是说：**记忆会一直往里长，但不会自动整理**。想整理时手动说一句"把这次会话归档"（`mnemos_consolidate`）即可；
> 其余功能随时可以把 `heartbeatEnabled` 改回 `true` 再开。

---

## 0. 前置

- **DSH 已安装**并能正常启动（终端 `dsh --version`）；
- 安装不需要 Node.js：`dsh` 自带运行时。
- 如果走"本地目录安装"（方式 B），那个目录要放在**稳定位置**、之后别随便搬 —— 它在 profile 里是链接引用。

## 1. 确认装到哪个 profile

```bash
dsh --help                 # 看用法
ls ~/.dsh/profiles         # 看有哪些 profile（桌面版一般是 desktop）
```

记住目标 profile（下文用 `<profile>` 代指）。

## 2. 安装

本包是标准 **bundle**：`package.json` 里带了 `dsh.bundle.patch` 声明，
所以**装上去它自己会登记到组合树里**，你不用手工改 profile 补丁。

### 方式 A（推荐）：从 npm 装

> npm 页面：<https://www.npmjs.com/package/dsh-mnemos-continuity>（版本号以那里为准）
> 项目名仍叫 **Mnemos**；`continuity` 指的是"换会话、换模型之后判断还能接着用"。

```bash
dsh plugin --profile <profile> add dsh-mnemos-continuity   # 安装 npm 渠道当前版本；不保证是本候选版
dsh plugin --profile <profile> add github:<user>/<repo>    # 从 GitHub 直装
```

### 方式 B：从本地目录装（想用仓库里的代码、或离线时）

```bash
# 路径可以带引号；Windows 用正斜杠更稳
dsh plugin --profile <profile> add "link:<解压后**含 package.json 的那一层**的绝对路径>"
```

> RAR 解压出来通常多一层（`mnemos/`）—— **必须指到里面有 `package.json` 的那一层**，指到父目录会装错。
>
> `dsh plugin` 后面接的是 **pnpm 参数**（`add` / `remove` / `why` …），它会在 profile 目录里执行。
> 装完可以确认它真的进了组合树：

```bash
dsh --profile <profile> --dump-config | grep dsh-mnemos-continuity
# 期望看到：  - id: dsh-mnemos   /   name: dsh-mnemos-continuity
```

> **所有安装方式都可能看到一条 peer 依赖告警**（`Issues with peer dependencies found`）——
> 因为 DSH 的 profile 模板设了 `autoInstallPeers: false`，而 `@deepseek-ai/schemastery` 由宿主提供。
> **这条告警无害**：插件能正常加载（实测），不用处理。

<details>
<summary>如果 <code>dsh plugin</code> 不可用（手工兜底，不推荐）</summary>

1. 编辑 `~/.dsh/profiles/<profile>/cordis.patch.yml`：

```yaml
- id: dsh-mnemos
  config: {}          # 配置项见第 10 节，都可省略
```

2. 确保该 profile 的 `package.json` 的 `dependencies` 里有本包（`file:` / `link:` 指向解压目录，或版本号）。
3. 完全重启。
</details>

## 3. 更新到新版本（已经装过，要升级）

好消息：**数据不在这个包里** —— 更新只换代码，不碰你的记忆。

```bash
# 方式 A（包名/GitHub 装的）
dsh plugin --profile <profile> add dsh-mnemos-continuity@latest
dsh plugin --profile <profile> add github:<user>/<repo>     # 从 GitHub 装的就重装一次

# 方式 B（本地目录装的）：解压新包覆盖同一目录即可（链接路径不变），或解压到新目录后重新 add
```

然后：

1. **先备份**（稳妥做法）：完全退出 DSH，复制三样（`memory.json`、`constitution.json`、`skills/`，位置见第 11 节）；
2. **完全重启**（同第 4 节）；
3. 按第 6 节验证，重点看两处：
   - `package.json` 里的 `version` 是不是你要的那一版；
   - `mnemos.log` 里的 `dataFile=` 还是原来那份 —— 若变了，说明路径解析变了（**数据没丢**，把配置指回去即可）。

> ⚠ 不要把数据目录放进代码目录 —— 那样覆盖安装时容易被一起替换掉。

**回滚**：`dsh plugin --profile <profile> add dsh-mnemos-continuity@<旧版本号>`；本地安装则把旧包换回来 + 重启。
发行方也保留了历次版本存档（`mnemos-历史版本\v<版本>\`）。

**卸载**：

```bash
dsh plugin --profile <profile> remove dsh-mnemos-continuity
```

> 卸载**不会删你的数据**（记忆、宪法、技能都在 profile 的数据目录里，见第 11 节）—— 要清干净得自己删那个目录。

> 本版**没有数据格式变更**；将来若有，会在 `VERSION.md` 的版本流水里写明。

## 4. 完全重启（必须）

**完全退出 DSH 再启动** —— 不是刷新页面，也不是"重新加载窗口"。

## 5. ★ 初始化宪法（只有你本人能做）

**在包根目录下运行**（`scripts/` 就在那儿）：

```bash
# 有 Node（装了 Node.js ≥22）：
node "<插件目录>/scripts/init-constitution.mjs" --file="<启动日志里 constitutionFile= 打印的那个路径>"

# 没装 Node：用 DSH 自带的运行时跑同一个脚本（Windows）
$env:ELECTRON_RUN_AS_NODE = 1
& "<DSH 安装目录>\DeepSeek Harness.exe" --expose-internals `
  "<插件目录>\scripts\init-constitution.mjs" --file="<启动日志里 constitutionFile= 打印的那个路径>"
```

- 那个路径从 `mnemos.log` 里抄（见第 6 节）——**别自己猜**，猜错了等于没初始化；
- 它需要你**亲手设一个密码**，密码不落盘 —— 这是"宪法不被偷偷改"的保证，所以 AI 不能也不该替你做；
- 只想看默认内容、不写盘：加 `--print`。

⚠ **初始化成功后必须再完全重启一次 DSH**：宪法只在插件启动时装载，不会热加载。
不重启的话，会话里仍会看到"宪法 · 未初始化"的警告 —— 那不是失败，是还没生效。

**自动化场景（CI / 容器）**：把初始化好的 `constitution.json` 放到目标位置即可（插件只读它）。

## 6. 验证装好了

1. **看日志**：`…/mnemos/mnemos.log` 每次启动追加三行，第三行是解析依据：

   ```
   mnemos: dataFile=C:\...\profiles\<profile>\mnemos\memory.json
   mnemos: constitutionFile=C:\...\profiles\<profile>\mnemos\constitution.json
   mnemos: 解析依据 profileContext=<profile 目录> / DSH_PROFILE_DIR=(未设) / DSH_HOME=(未设) / cwd=...

> **看第一段 `profileContext=` 才是准的**（插件的默认数据目录以它为准）。
> `DSH_PROFILE_DIR` / `DSH_HOME` 在插件进程里通常是"(未设)"——它们只被注入给 shell 工具，不是插件环境变量。
   ```

   路径不对就改第 10 节的 `dataFile` / `constitutionFile`。**宪法没初始化时会给出可见警告**，不会静默变空。

2. **写一条、再查一条**：让它写一条记忆，然后**新开一个对话**检索 —— 能召回就说明链路是通的。

3. **看工具挂上没有**：让它列出 `mnemos_*` 工具（清单见第 7 节）。
## 6b. 换个会话验证交接

1. 在测试任务里写一个有明确范围的结论，保存证据位置和未决问题。记下回执中的记忆 ID；若已开图，同时记下 `taskId` 与 `graphId`。
2. 在使用同一份数据的新会话里先按主题检索。未命中时，带 `taskId` 查任务，或用 `mnemos_open` 直接打开记录 ID 或 `graphId`。
3. 让助手复述依据、适用范围和下一步，并回到原文件核对。能打开记录但证据不可访问，只算恢复了地址。
4. 在另一项目中验证这条规则不会被当成通用要求。需要长期重复的工作，再按 `identity.pointer` 建立入口。

上下文里未保存的细节不保证能恢复。不同 profile 默认不共享数据。原路径不可见时，不要立即新建同名库。

## 7. 它装好之后提供了什么（工具）

| 工具 | 作用 |
|---|---|
| `mnemos_service` | 查本地帮助、发现工具、核对权限和执行获准操作 |
| `mnemos_task_handoff` / `mnemos_task_gate` | 执行会话签收交接 / 独立评审关卡 |
| `mnemos_curate` | 整理身份或经验候选 |
| `mnemos_remember` | 写记忆（自动盖会话标记；可一次完成"写纠正 + 作废旧条"） |
| `mnemos_recall` / `mnemos_open` | 检索摘要 / 取某条详情 |
| `mnemos_consolidate` | 把本会话的短时记忆归档为长期 |
| `mnemos_validate` | 通过无工具模型调用核对所给证据，不启动子会话 |
| `mnemos_constitution` | 读宪法（只读） |
| `mnemos_delete` | **真删除**（不可恢复） |
| `mnemos_deprecate` / `mnemos_dormant` | 标记作废 / 标"本轮暂时无关"（可撤销） |
| `mnemos_propose_skill` | 提议新建技能（failure-fixed 要反例+正例；memory-recurring 要 ≥3 个跨会话事件、正反例至少一种；external-rewrite 要来源记录，且默认只暂存、保留需你确认） |
| `mnemos_task_open` / `mnemos_task_update` / `mnemos_task_close` / `mnemos_task_done` / `mnemos_task_cite` | 任务图（任务档案/寻址空间）：开图 / 填回执 / 收尾 / 记已完成里程碑 / 登记依赖 —— 派活、跨会话、或会产出多条记忆时用；未完成步骤用宿主 todo，图不复制结论正文 |
| `mnemos_heartbeat` / `mnemos_maintenance_list` / `mnemos_heartbeat_toggle` | 手动跑一次维护 / 看维护清单 / 关心跳 |

## 8. 后台维护在做什么（心跳）

按设置可能注册 `curation_due`（定期整理，可能调用模型）、`decay`（衰减降权）、`archive_due`（按龄归档）、`archive_when_full`（超量归档）、
`prune_validation`（隔离验证记录超窗销毁，留台账）· `reclaim_tasks`（孤儿任务图超期强制归档）·
`missed_usage`（该用未用判定，**会调 AI**）· `review_skills`（技能评审，**会调 AI**）

**一个定时器跑整张注册表**：`heartbeatIntervalMs` 管的是全部维护任务。
运行时开关默认在每轮对话开始时被置回开启；要**持久关闭**，在配置里写 `heartbeatEnabled: false`。

## 9. 宿主自动化（替代空闲学习）

v1.7.1 已移除空闲学习：`learner-loop`、`mnemos_learner_kick`、learner 配置与 preset 都不再存在。

开放任务改由**宿主自动化任务**承担：用宿主定时任务给主模型发提示，会话按正常流程 recall / 写记忆。
不再需要 `learnerProvider` / `learnerModel` / `learnerAgentPreset` / `learnerTasksFile`，也不需要专用 learner 会话。

自动 curation 也不再依赖 `auxProvider`：它找一个空闲会话，注入一次 `mnemos_curate`；没有空闲会话就跳过。
## 10. 记忆与维护配置（网关另见专项指南）

写在 `~/.dsh/profiles/<name>/cordis.patch.yml`：

```yaml
- id: dsh-mnemos
  config:
    # —— 存储 ——
    dataFile: ""                   # 记忆文件路径；留空 = 自动解析（见第 11 节）
    constitutionFile: ""           # 宪法路径；默认与 dataFile 同目录
    autobiographyBudget: 2000      # 自传体注入字符预算；身份固定，决策/经验按预算
    # —— 心跳与归档 ——
    heartbeatIntervalMs: 1800000   # 心跳周期（毫秒），默认 30 分钟；0 = 禁用
    heartbeatEnabled: true         # 心跳初值；false = 持久关闭
    curationEnabled: true          # 自动身份/经验整理；false = 关闭
    identityCandidateTrigger: 5    # 身份候选达到多少条触发整理
    identityFallbackDays: 30       # 候选不足 5 条时的 30 天兜底
    experienceIntervalDays: 7      # 经验整理周期（天）；不按条数触发
    archiveMinAgeMs: 86400000      # 归档时间阈值（默认 24 小时）
    archiveMaxShort: 50            # 短时记忆数量阈值
    # 联想激活（实验性；默认关）
    # fansearchEnabled: true        # 工具执行后附注线索；默认关
    # fansearchMode: mechanical     # mechanical | embedding | shadow | off
    # fansearchEmbeddingUrl: ""     # OpenAI-compatible /embeddings；留空用 MNEMOS_EMBEDDING_URL
    # fansearchEmbeddingModel: ""   # 留空用 MNEMOS_EMBEDDING_MODEL
    # fansearchEmbeddingKeyFile: "" # 可选：从已有 credentials YAML 读取 NBU_API_KEY（不把 key 写进 profile）
    # fansearchEmbeddingCacheFile: "" # 向量索引路径前缀；留空用数据目录 embedding-cache.json
    # 新索引写到 <路径前缀>.vectors-v1/，按端点和模型隔离；旧 JSON 缓存不改
    # 启动后台建索引，之后定期补新增或修改的句子；暖机未完成时走机械检索
    # fansearchEmbeddingDeadlineMs: 20000 # 后台检索整次截止；工具结果零等待
    # embedding 正常时单跑；失败或超时后临时并行机械检索，恢复即停
    # shadow 始终并行；优先 embedding，失败用机械结果，影子日志在后台写
    # —— 辅助路由（validation 兜底；自动 curation 已改为空闲会话注入，不用这里）——
    auxProvider: ""                # 留空 = 走父会话/主模型
    auxModel: ""                   # 留空 = 走父会话/主模型
    # —— 隔离验证（mnemos_validate）——
    # 留空 = 父会话；再不行才用 auxProvider/auxModel。
    validateProvider: ""           # 隔离验证 provider
    validateModel: ""              # 隔离验证 model
    # —— 技能 ——
    createWriteBack: true          # 新建技能是否直接入目录
    externalSkillWriteBack: false  # 外部来源技能是否允许自动入目录（默认只暂存，等你确认）
    reviewWriteBack: true          # 修改已有技能是否真的改写（false = 只出建议）
    maxSkills: 30                  # 技能目录容量上限
    reviewEnabled: true            # 是否启用技能评审
    reviewProvider: "deepseek-account"   # 必须与当前可用 provider 一致
    reviewModel: "deepseek-flash"
    reviewMaxPerCycle: 3           # 每周期最多评审几个
```

**一个耦合点**：`reviewProvider` / `reviewModel` 必须与当前可用的 provider 一致，否则技能评审会**静默失败**（技能不会变差，但也不会变好）。

## 11. 数据在哪 · 备份 · 换位置

**默认解析顺序**（`dataFile` 留空时）：

1. 配置里显式写的 `dataFile` / `constitutionFile`
2. 环境变量 `MNEMOS_CONSTITUTION_FILE`（宪法专用）
3. **宿主给的 profile 目录**下的 `mnemos/`（默认就是这里；插件用宿主 `profileContext` 取，不靠环境变量）
   再往下的兜底才是 `$DSH_PROFILE_DIR/mnemos` → `$DSH_HOME/mnemos` → `当前目录/mnemos`（只对脚本/无宿主场景有意义）
4. `$DSH_HOME/mnemos/`
5. 当前工作目录下的 `mnemos/`

不确定就看 `mnemos.log` —— 每次启动都打印实际解析到的两个路径。

**要备份三样**：`memory.json`（记忆）· `constitution.json`（宪法）· `skills/`（技能）。
都是普通文件，复制目录即可；建议**完全退出 DSH 后**备份，避免拷到写了一半的文件。

**换位置**：把 `dataFile` 与 `constitutionFile` 显式写上，指向新路径，然后完全重启。
**多端共用前先备份。** 推荐一个写入实例。不要让不同机器或网络盘上的多实例并发改同一份数据。

同机多 profile 默认隔离。若确需共用，核对两端实际 `dataFile`、技能目录和 `constitutionFile`。文件锁不覆盖全部技能与维护状态；仅在一端运行后台维护，另一端关闭 `heartbeatEnabled` 和 `reviewEnabled`，避免重复评审、写入和费用。

## 12. 出问题时

| 现象 | 原因 / 处理 |
|---|---|
| 重启后工具没出现 | 没**完全重启**；或 profile 装错了（回第 1 节） |
| 装了但行为像旧版 | 先查实际加载包、版本、profile 和启动日志。完全退出后重启，复测原操作。 |
| 出现"宪法 · 未初始化"警告 | 三种原因：① 第 5 节没做；② `constitutionFile` 指错路径；③ **第 5 节做了但没再完全重启一次**（宪法只在启动时装载） |
| 找不到以前的记录 | 核实 `dataFile`、profile、备份与过滤条件，再判断是否丢失。不要覆盖原文件。 |
| 检索明显不准 | 任务召回是**关键词 + 标签**匹配（不是语义检索）：换关键词试，并检查标签是否覆盖关键类别；联想候选是实验性搭车线索，可能无关 |
| 技能评审没有变化 | 检查开关、模型路由、到期条件、实际报告和写回设置。无改动不代表评审成功。 |
| 任务的临时结果在收尾时没了 | 那是设计：临时的默认丢弃，要留请显式标记。交付物别同时标成临时 |

## 13. 这个包**不含**什么（刻意如此）

不含任何运行数据（记忆、技能）、不含宪法、不含你的密钥。
**所以覆盖安装不会碰到你的记忆**：数据在 profile 目录下，与代码目录分开。

> **使用限制与责任**：这套能力在善意使用下是效率工具，恶意使用会放大后果 —— 四类风险与责任划分
> 见 README 的「**风险与责任**」一节（很短，建议开自动化或联网前读一遍）。
