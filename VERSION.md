# Mnemos v1.8.3

| 核对项 | 本版 |
|---|---|
| 包 | `dsh-mnemos-continuity@1.8.3` |
| 宿主 | DeepSeek Harness `>=0.3.0-rc.1`，不承诺未来版本自动兼容 |
| 运行时 | 包声明 Node.js `>=22.0.0`。指针与讨论另需可用的 `node:sqlite`，版本号本身不保证可用。 |
| 工具与手册 | 23 个顶层工具，8 类、63 个本地帮助条目。网关中的外部操作不计入顶层工具。 |

## 从 1.8.0 升级

无需先装中间版本。新增 `mnemos_pointer`，支持 Ref、Map 和任务讨论。`mnemos_remember` 可选 `attach`，普通写入仍用返回的 `id` 核实。材料核对、整理和心跳分别给出完成、应用和跳过信号。详见[发行说明](RELEASE.md)。

**共享边界变了。** 同库已识别会话可读写全局 Ref 和 Map，含身份入口。新建会话指针可跨会话只读分享；新版新建讨论同库可读。使用早期试用版的用户请先看[升级与回退](INSTALL.md)，不要依赖旧的全局写名单。

## 核对实际加载的版本

1. 在目标 profile 查看已加载的插件、来源与版本。确认是 `1.8.3`，再核对启动日志中的数据路径。
2. 向 `mnemos_service` 传 `{"action":"help","topic":"mnemos_pointer"}`，预期 `ok:true` 且 `result.topic` 为 `memory.ref`。再查 `topic:"mnemos_validate"`，正文应区分 `completed` 和 `failed`。读取手册不证明数据库可写。
3. 按已知 UUID 打开一条获准读取的旧记录，核对正文。已有固定入口的用户再核对实际目标和修订。新装用户可在隔离环境演练[第一次交接](docs/01-简介.md)。
4. 查 `{"action":"list"}`。全新安装的外部目录为空；旧环境应与预期绑定逐项比对，不用真实写操作测试权限。

[版本事实表](docs/00-事实表-v1.8.3.md) · [检查工具和数据](INSTALL.md) · [网关指南](docs/service-gateway.md)
