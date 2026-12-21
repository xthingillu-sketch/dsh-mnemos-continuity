# 模板二｜只接入抖音插件的一个工具

目标：仅调用公开热点查询。不要启用插件的定时器、自动化、后台监听或其他整包功能。

## 判断工具能否拆出

原插件若提供独立 stdio MCP 入口，可在审查后复用。若只有宿主回调，先由维护者提供独立适配器；不能把插件主文件直接当 MCP 脚本运行。原插件不随包分发。下文是最小接口示意，随包完整桥使用 `douyin_hot`，经业务别名映射为 `hot`。请二选一，不要混用工具名。

[可运行示例与本机接入步骤](../examples/gateway/README.md) · [原工具来源与归属](../examples/gateway/SOURCES.md)。原工具属于各自作者，Mnemos 只提供网关适配与组合示例。

下面假设独立适配器通过 `tools/list` 提供两个无参工具：`identity` 读取当前登录的本人公开标识，`hot` 返回热点文本。实际名称必须与适配器一致。`identity` 只用于核验，不列入业务工具。

## 最小清单

将下列条目合并到插件根目录的 `toolsets.local.json` 数组。替换路径、工具名称和 64 位小写 SHA-256。示例使用 Python；网关以隔离模式启动，适配器依赖不能只装在用户站点。
```json
[
  {
    "id": "douyin-native",
    "description": "抖音独立热点查询",
    "executable": "<Python 绝对路径>",
    "sha256": "<解释器 SHA-256>",
    "script": "<独立适配器 .py 绝对路径>",
    "scriptHash": "<脚本 SHA-256>",
    "platform": "douyin",
    "whoami": "identity",
    "tools": [
      {
        "name": "hot",
        "description": "公开热点",
        "auth": "required",
        "risk": "read",
        "returns": "热点文本",
        "params": {}
      }
    ]
  }
]
```

需要简短业务名时，把下列内容合并到 `modules.local.json`。若没有映射，请直接使用 `douyin-native`。
```json
[
  {
    "id": "douyin",
    "description": "抖音只读查询",
    "routes": {
      "hot": "douyin-native:hot"
    }
  }
]
```

## 登录、授权和复核

在原客户端正常登录。身份探测应返回结构化对象或单段 JSON 文本，`subject` 与你在本人主页核对的公开标识一致。不要混用昵称、临时会话号和公开抖音号。

在「外部模块」只启用目标模块和查询；在「身份与授权」登记 `douyin` 身份，启用该身份及对应模块。单项按钮决定是否直接使用。
```jsonl
{"action":"accounts","service":"douyin"}
{"action":"import","service":"douyin","tools":["hot"],"account":"<ref>"}
{"action":"call","service":"douyin","tool":"hot","account":"<ref>","args":{}}
```
核对调用来源。身份不符时回原客户端检查，不改写探测结果。关掉模块后再查权限，确认不再可执行。若要移除，先撤权再从两份清单中移除对应条目。

本例不配置写入。发布、评论等需要单独审查的写入适配器，不能放入只读清单。

[返回网关指南](service-gateway.md) · [安装与备份](../INSTALL.md)
