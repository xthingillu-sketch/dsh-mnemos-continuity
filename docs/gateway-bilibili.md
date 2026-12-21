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

[返回网关指南](service-gateway.md) · [安装与备份](../INSTALL.md)
