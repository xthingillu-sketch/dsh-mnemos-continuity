# 安装与配置 Mnemos（v1.8.3）

首次安装从第 0 节开始。已经装过的用户请**先看第 3 节，再执行安装命令**。从 1.8.0 升级的差异见[发行说明](RELEASE.md)。

> **使用同一记忆库，就是共享全局地址的写权限。** 同库已识别会话均可更改全局 Ref 和 Map，包括身份入口。新建讨论同库可读，不能作为盲评区。旧私有条目不自动开放。需要隔离时请分开数据目录。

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

## 安装前先确认三件事

1. 代码和运行数据分开放。升级前核对实际数据路径，保留个人配置与完整备份。
2. 公开包附带默认宪法模板和初始化脚本，不包含你的个人宪法。首次初始化和设置密码由持有者本人完成。
3. 新装后核对插件来源、版本和实际读取的数据目录。已有个人宪法不要重新初始化。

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
- DSH 使用自带运行时。单独运行随包脚本需 Node.js `>=22.0.0` 或兼容运行时。指针、讨论与复合挂接需要 `node:sqlite`；数据目录应在支持硬链接的本地磁盘上。建议用 Node.js 24 验证这些功能。
- 如果走"本地目录安装"（方式 B），那个目录要放在**稳定位置**、之后别随便搬 —— 它在 profile 里是链接引用。

## 1. 确认装到哪个 profile

```bash
dsh --help                 # 看用法
ls ~/.dsh/profiles         # 看有哪些 profile（桌面版一般是 desktop）
```

记住目标 profile。命令中的 `<profile>`、`<路径>` 都要替换成实际值，不要保留尖括号。

## 2. 安装

本包是标准 **bundle**：`package.json` 里带了 `dsh.bundle.patch` 声明，
所以**装上去它自己会登记到组合树里**，你不用手工改 profile 补丁。

### 方式 A：按版本从 npm 安装

先在 [npm 包页面](https://www.npmjs.com/package/dsh-mnemos-continuity)确认目标版本可用。下列命令指定版本，避免误装另一个 `latest`。

```sh
dsh plugin --profile <profile> add dsh-mnemos-continuity@1.8.3
```

### 方式 B：从本地安装包使用

1. 从可信来源取得 `dsh-mnemos-continuity-1.8.3.tgz`。将文件的 SHA-256 与发布方提供的校验值比对。不一致就停止。
2. 将包解压到**全新、稳定**的目录，确认里面的 `package/package.json` 包名与版本。保留整个目录，不能只拷入口。
3. 选择含 `package.json` 的那一层建立链接。不要把运行数据放进去。

```sh
tar -xzf dsh-mnemos-continuity-1.8.3.tgz -C "<已经创建的空目录>"
dsh plugin --profile <profile> add "link:<解压目录的绝对路径>/package"
```

SHA-256 可用 PowerShell 的 `Get-FileHash -Algorithm SHA256`、Linux 的 `sha256sum` 或 macOS 的 `shasum -a 256` 计算。链接安装仍依赖目标宿主及其可用依赖。

`dsh plugin` 会向目标 profile 的包管理器转发参数。若出现依赖或版本警告，核对宿主与 `package.json` 中的要求，再查插件加载状态。不要跳过版本检查或手改宿主程序。

## 3. 从旧版升级或回退

### 升级前，先停写和备份

1. 找到所有共用此库的实例。核对 `dataFile`、`constitutionFile`、本地工具清单和技能目录。停止所有写入者，按第 11 节保存同一时间点的整套副本。不要在应用运行时只复制主库。
2. 在隔离副本上核实旧 UUID 能打开。使用过试用版的用户，还要检查固定地址、当前目标及未完成的挂接。旧全局写名单或单键授权不再限制全局写入。
3. 确认所有共用实例都能读取目标格式，选第 2 节的一种方式更新。使用本地链接时保留旧包，勿用解压覆盖替代备份。
4. 按第 4 节加载新版本，并按第 6 节检查。若数据路径意外变化，先停写，核对旧路径和备份；不要直接覆盖文件。

### 哪些操作会改动存储格式

| 操作 | 影响 |
|---|---|
| 按 UUID 读记忆、读取已有指针 | 不要求把旧 UUID 转换为指针；只读不升级指针库 |
| 在 v1 指针库首次创建全局 Map | 指针库升至 v2 |
| 新建会话 Ref 或 Map | 指针库使用 v3，新条目支持只读分享 |
| 新建任务讨论 | 讨论库使用 v2；旧讨论不会因重放或追加而开放 |
| 使用 `attach` 保存并挂接 | 引入独立操作日志和预约见证；目标指针或讨论也受相应格式约束 |

### 回退前

先停止新写，保留升级后的完整数据，核清待处理请求。用能读新格式的版本记录当前入口和目标 UUID，把必要的目录键及讨论证据另存为旧版能读的记录。先在副本验证旧客户端能按 UUID 读回，再恢复旧包。**降级程序不会降级数据库**。不要修改库版本、混用不同批次的文件，或拿旧备份覆盖新写入。

详见 [Ref 回退](docs/pointers.md) · [Map 迁移](docs/maps.md) · [讨论导出](docs/task-logs.md) · [挂接恢复](docs/attachments.md)。

**卸载**：

```bash
dsh plugin --profile <profile> remove dsh-mnemos-continuity
```

卸载前同样需要备份。移除程序包不等于清理外部数据目录。

## 4. 确认新版本已加载

使用命令行安装或更新后，完全退出 DSH 再启动；刷新页面不是重启。若使用宿主插件管理器，以其应用回执和下一步提示为准。无论哪种方式，都按第 6 节核验。

## 5. ★ 初始化宪法（只有你本人能做）

**在包根目录下运行**（`scripts/` 就在那儿）：

```bash
# 有 Node（装了 Node.js ≥22）：
node "<插件目录>/scripts/init-constitution.mjs" --file="<启动日志里 constitutionFile= 打印的那个路径>"
```

```powershell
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

1. 在插件管理器核对目标 profile、来源、启用状态和版本 `1.8.3`。检查 `mnemos.log` 中 `dataFile=` 和 `constitutionFile=` 的实际路径。
2. 在新会话向 `mnemos_service` 传下面的 JSON。预期返回 `ok:true`，且 `result.topic` 为 `memory.ref`。此检查只读，不触发维护，也不要求登录外部账号。

```json
{"action":"help","topic":"mnemos_pointer"}
```

3. 用 `mnemos_open` 打开一个已知且获准读取的旧 UUID，核对原文。只在隔离环境用合成记录测试新写入。检查指针前确认运行时和磁盘支持；能读取帮助不等于能写 SQLite。
4. 对照[版本核验](VERSION.md)检查服务目录和原有绑定。先核对权限，不发送真实写入来测试。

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
| `mnemos_task_handoff` / `mnemos_task_gate` | 绑定执行会话提交署名交接 / 独立评审；创建者另用 `mnemos_task_update` 签收 |
| `mnemos_curate` | 整理可能应用变更，核 `applied`；不是预览 |
| `mnemos_remember` | 写记忆（自动盖会话标记；可一次完成"写纠正 + 作废旧条"）；可选 [attach 挂接](docs/attachments.md)，不能同时作废旧卡 |
| `mnemos_recall` / `mnemos_open` | 检索摘要 / 取某条详情 |
| `mnemos_pointer` | [Ref 和 Map](docs/maps.md)，以及[任务讨论与封写](docs/task-logs.md) |
| `mnemos_consolidate` | 把本会话的短时记忆归档为长期 |
| `mnemos_validate` | 核对材料看 `status`、`verdict` 或 `code`；不独立证实外部事实 |
| `mnemos_constitution` | 读宪法（只读） |
| `mnemos_delete` | **真删除**（不可恢复） |
| `mnemos_deprecate` / `mnemos_dormant` | 标记作废 / 标"本会话暂时无关"（可撤销） |
| `mnemos_propose_skill` | 提议新建技能（failure-fixed 要反例+正例；memory-recurring 要 ≥3 个跨会话事件、正反例至少一种；external-rewrite 要来源记录，且默认只暂存、保留需你确认） |
| `mnemos_task_open` / `mnemos_task_update` / `mnemos_task_close` / `mnemos_task_done` / `mnemos_task_cite` | 任务图（任务档案/寻址空间）：开图 / 填回执 / 收尾 / 记已完成里程碑 / 登记依赖 —— 派活、跨会话、或会产出多条记忆时用；未完成步骤用宿主 todo，图不复制结论正文 |
| `mnemos_heartbeat` / `mnemos_maintenance_list` / `mnemos_heartbeat_toggle` | 运行维护 / 列启用项 / 空参查开关，传 `enabled` 修改 |

## 8. 后台维护在做什么（心跳）

按设置可能注册 `curation_due`（定期整理，可能调用模型）、`decay`（衰减降权）、`archive_due`（按龄归档）、`archive_when_full`（超量归档）、
`prune_validation`（隔离验证记录超窗销毁，留台账）· `reclaim_tasks`（孤儿任务图超期强制归档）·
`missed_usage`（该用未用判定，**会调 AI**）· `review_skills`（技能评审，**会调 AI**）

**一个定时器跑整张注册表**：`heartbeatIntervalMs` 管的是全部维护任务。
配置允许时新一轮对话会自动开启心跳。要关闭后台自动维护，设置 `heartbeatEnabled:false`。手动执行仍有副作用。结果先查 `skipped` 和 `refresh.ok`，再检查各个维护项。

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

**停止所有写入后再备份。** 保存 `memory.json`、`memory-tombstones.json`、`constitution.json`、`skills/` 和本机配置。使用指针时须一并保存同目录 `memory.json.pointers.sqlite` 及配套日志。自定义 `dataFile` 时，指针库名按实际文件名追加 `.pointers.sqlite`。 使用讨论区时，一并保留同基名的 `.task-logs.sqlite` 和配套日志。 使用复合写入时须一并保留 `.attachments.sqlite`、`.attachments.sqlite.guard` 和配套日志。见[恢复与回退](docs/attachments.md)。

自动整理：一并保留 `<dataFile>.identity-dispatch.json` 和 `<dataFile>.experience-dispatch.json`（如存在）。它们只记最近投递预约时间，不是整理结果。预约完成但投递不明时，本轮不重发，等待冷却。无空闲会话则不预约。
所有共用库的客户端都要理解新格式。换位置或回退前先读[目录迁移与回退](docs/maps.md)。只恢复其中一份可能使映射和目标不一致。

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

公开包提供插件、默认宪法模板、脚本和示例，不包含你的运行数据、个人宪法、账号凭据或授权。自定义清单和配方应单独保管，升级前核实备份。

使用前请阅读[首页](README.md)的“代价、数据和责任”。
