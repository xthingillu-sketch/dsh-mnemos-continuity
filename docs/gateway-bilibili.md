# 模板一｜把 B 站 MCP 接到网关

目标：复用受信的本地 MCP 服务，只开放热搜查询。无需同时把整套 MCP 工具注册给宿主。本文不含客户端、登录信息或现成权限。

[可运行示例与本机接入步骤](../examples/gateway/README.md) · [原工具来源与归属](../examples/gateway/SOURCES.md)。原工具属于各自作者，Mnemos 只提供网关适配与组合示例。

## 先检查兼容性

专用适配器使用 Node.js 和 stdio。服务需要提供无参数的 `bilibili_whoami`、只读工具 `bilibili_search_hot`，以及入口同目录的 `safety.js`。身份结果应为对象，`subject` 或 `uid` 为本人公开 UID。只有昵称或无法确认当前身份时，停止接入。不能假设每个同名 MCP 都符合此契约。

## 绑定和映射

1. 由本人在原客户端确认账号。核对程序来源并计算三个文件的 SHA-256。将下列对象另存为插件根目录的 `bilibili.local.json`。用本机绝对路径和 64 位小写摘要替换占位符。保持 `enabled` 为关闭，检查完毕才改为 `true`。
```json
{
  "enabled": false,
  "node": "<Node 可执行文件绝对路径>",
  "entry": "<MCP 入口绝对路径>",
  "nodeHash": "<Node SHA-256>",
  "entryHash": "<入口 SHA-256>",
  "safetyHash": "<safety.js SHA-256>"
}
```

2. 保持 `serviceCatalog` 留空。把下列数组合并到 `modules.local.json`，让 `bili.search_hot` 指向原工具。不要覆盖已有条目。别名不是白名单；专用适配器的其他工具仍须在外部模块中关闭。
```json
[
  {
    "id": "bili",
    "description": "B 站热搜",
    "routes": {
      "search_hot": "bilibili:bilibili_search_hot"
    }
  }
]
```

3. 完全重启宿主。在「外部模块」检查 B 站模块，仅启用目标只读项，明确关闭所有写入项。专用绑定也能提供写目录，不能把绑定理解为只读隔离。
4. 在「身份与授权」登记 `bilibili`、公开 UID 和显示名，启用身份及对应模块。按需开启热搜直接授权。

## 只读验收

依次调用 `mnemos_service`，每行都是一次独立输入。用返回的 `ref` 替换占位符。
```jsonl
{"action":"accounts","service":"bili"}
{"action":"inspect","service":"bili","account":"<ref>"}
{"action":"call","service":"bili","tool":"search_hot","account":"<ref>","args":{}}
```
核对 `originService` 与 `originTool`。若只有原服务，无 `bili`，检查映射文件；可用 `bilibili` 和 `bilibili_search_hot` 核对原入口。缺少登录探测或摘要变化时不要降级成匿名调用。

撤销：关闭身份或模块。彻底退出时停用绑定并移除该映射，重启后再查目录。

## 可选：公开投稿（独立写权限）

这是本机适配器，不随只读模板启用。需要另行审查本机 `bili-publish.local.mjs` 和绑定 `bili-publish.local.json`（adapter、env、config 为文件 SHA-256）。不读取另一套上传器登录。签名文件变化、专用绑定停用或启动时不存在，不列出此项。更新程序后完全退出再打开宿主。

1. 在插件根目录的 `outbox.local` 放同名 `.mp4`、`.png` 和 `.json`；不接受路径、链接、任意文件名、命令行参数。名称只用小写英数、下划线和短横线，首字母或数字，最长 55 字符。MP4 最大 512 MiB，PNG 最大 5 MiB。为避免确认后被换片，音视频及封面以内存快照校验并上传。
2. JSON 仅有 uid（公开 UID 字符串）、title、desc（明确含 AI 生成说明）、tid（整数）、tags（字符串数组）、videoSHA256、coverSHA256。摘要均为小写十六进制。不要存任何凭据。仅适用自制、含 AI 生成、禁止转载的单片。
3. 使用 `bili` 的账户引用查 `writes`，与独立的 `publish` 授权核对。不要拿现有评论权限或机器许可作授权。仅在用户明确委托后使用 `action:write`，携带 `service:bili`、`tool:publish`、账号引用和 `args:{packageId,manifestSHA256}`（不含扩展名的名称及 JSON 文件原始字节摘要）。需要授权时仅按网关明确允许的 `request_once` 申请。不要为试通而执行。
4. 原客户端在上传前核实 UID、平台返回的声明与分区，核对最近稿件。上传前独占预留账号与正片摘要。最终提交前再次核验并检查授权。核验失败不改用旧上传器。`submitted` + BV 只表明已收到投稿回执；另查稿件状态。`.lock` 仅代表已开始尝试，不能证明已发出。异常先核对创作中心，不自动删锁、不重复提交。

### 单独诊断封面主机（可选）

`cover_probe` 是独立写操作，不是只读检查。先核对账号与 `writes` 中的入口。仅在用户委托单传封面后用 `write`，参数为 `packageId` 和 `manifestSHA256`，仍需每次单独审批。它向创作中心上传已核验的 PNG，平台可能保存该图片；不读取视频文件、不创建稿件、不更改投稿锁或流水。诊断和投稿不共用授权。

`cover_diagnosed` 只表示取得一个未经独立确认的候选主机名，`trust:unverified`。仅展示有限的图床样式标签，其他可解析主机仅回 `cover_host_redacted` 及小写主机名的 SHA-256。不得据此自动放行、访问返回地址或推断平台归属。未确认时停止，不能自动再传。诊断不会修改 `publish` 的域名检查。

### 封面先行

核对身份、声明、分区和同名稿后，网关先预留发送锁，再检查预上传目标。第一个写请求是封面。只有封面地址校验通过、父进程复核授权并记下 `cover_validated` 后，才允许创建正片上传会话、发送分片。这个标记不代表已投稿。最终提交前仍会重新核对身份、分区、同名稿和授权。

地址只取 `data.url`。只接受 `hdslb.com` 的合法子域和精确主机 `archive.biliimg.com`，不接受其他 `biliimg.com` 地址。HTTP、HTTPS 和以 `//` 开头的地址统一提交 HTTPS。拒绝缺失路径、其他域名、用户信息、端口和歧义地址。回执不保存封面地址或原始响应。

`failedStep=cover` 时看 `result.kind`：`cover_data` 为数据结构不符；`cover_missing`、`cover_type` 为缺少 URL 或类型不符；`cover_scheme`、`cover_authority`、`cover_host`、`cover_path`、`cover_syntax` 指向相应地址问题。HTTP、超时与平台业务码仍单独报告。即使正片尚未传输，封面也可能已在远端，不能自动清锁或重发。

### 分片慢传与中断

每片按平台给定的大小与序号发送，最多同时传两片。降低并发可以减少慢速上行的竞争，快线路的峰值速度也可能降低。单片不再固定 60 秒切断：本地传输层连续 90 秒不再拉取数据、最后一块交给传输层后 120 秒未拿到回执、或单片累计 240 秒均会中止。授权后整次操作仍限 450 秒（含核验、合并、封面和最终请求），不能保证任意低速线路完成。

`chunk` 阶段在本机记录分片号、分片大小、耗时、进度和状态。`produced` 是本地交给传输层的字节，不是平台已接收量。`confirmed`、`confirmedBytes` 只累计收到可接受回执的分片。失败时 `result.timeoutScope` 如有，`idle`、`ack`、`part`、`operation` 分别指停滞、等待回执、单片上限、整次限时。回执只用于诊断，不是可续传凭据。

分片失败会取消其余在途传输并停止排队，不合并、不自动补传、不重投。超时或断连不能证明该片没有到达。保留锁和回执，先查创作中心。

### 如何读投稿故障回执

`failedStep` 给出最后确认的环节。`result.kind` 是固定错误类别；`result.platformCode` 只保留非零整数业务码，`result.httpStatus` 是 HTTP 错误状态。缺失不推断为成功。原始响应、URL、请求头、异常文字和稿件内容不写入诊断。

| `outcome` | 能确定的边界 |
| --- | --- |
| `not_submitted` | 本次没有放行最终投稿请求。分片或封面仍可能已传，不代表此前没有投稿。 |
| `rejected` | 最终请求收到明确拒绝码且无矛盾稿号。仍要核对创作中心。 |
| `unconfirmed` | 已放行最终请求，回执缺失、冲突或后置核身失败。禁止重投。 |

受控写入开始后保留 `WRITE_UNCONFIRMED` 和 `verify_result`。不要据阶段或错误码解锁。新尝试独占创建与锁同前缀的 `.receipt.jsonl`，每条写后同步到磁盘。`submit_possible` 在发送最终许可前记录，不证明已经收件；`receipt_pending_verification` 是待核对的稿号，不等于发布成功。进程被终止时只看最后一条完整记录。缺记录、旧锁、记录损坏均不能推断可重试。

[返回网关指南](service-gateway.md) · [安装与备份](../INSTALL.md)
