# 来源和归属｜本包只提供网关适配

**平台、原客户端、原插件和 MCP 服务不属于 Mnemos。** 下列链接用于标明来源，不表示官方合作、授权背书或所有版本兼容。第三方软件需自行取得，遵守其许可证和平台规则。本目录不再分发这些第三方实现。

| 来源 | 本地参照版本与证据 | Mnemos 提供的部分 |
|---|---|---|
| [Iseenope / bilibili-mcp-server](https://github.com/Iseenope/bilibili-mcp-server) | 安装包自述 `bilibili-mcp-server` 1.2.0、Iseenope、MIT | 本人公开 UID 探测扩展、绑定、工具路由、查询配方和写入权限检查 |
| [kdcadmin / dsh_douyin_tools](https://github.com/kdcadmin/dsh_douyin_tools/tree/aaf9f9a) | 实际检出记录 `aaf9f9a`，使用 `vendor/douyin-mcp/mcp_server.py`。包自述 `dsh-douyin-life` 0.2.9、TiAmoSS、MIT | 独立只读和写入桥、身份核对、输出裁剪、业务分组 |
| [GitHub CLI](https://github.com/cli/cli) | 本地 `gh --version` 指向 [v2.106.1](https://github.com/cli/cli/releases/tag/v2.106.1) | 通过既有客户端按仓库和账号授权，固定路由；不提供 GitHub 自身服务 |
| [MCP Python SDK](https://github.com/modelcontextprotocol/python-sdk) | 抖音桥引用 `mcp.server.fastmcp.FastMCP`，使用上游兼容环境 | 仅作为运行依赖，不含 SDK 或浏览器 |

抖音包元数据另列 [项目主页](https://github.com/kdcadmin/jev-decision-kit/tree/main/plugins/dsh-douyin-life)。它与检出地址不同；这里分别列明，不假定两个仓库相同。本机对应服务文件与检出副本内容相同。

来源依据是本地包清单、检出记录和版本输出。未独立确认远端可达性、作者身份或当前发布版本。第三方依赖可能有单独条款。示例中的兼容扩展（尤其 `bilibili_whoami`）不代表原作者已经提供该接口。
