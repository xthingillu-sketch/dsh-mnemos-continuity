# Mnemos v1.10.0

| 核对项 | 本版 |
|---|---|
| 包 | `dsh-mnemos-continuity@1.10.0` |
| 宿主 | DeepSeek Harness `>=0.3.0-rc.1`，新功能离线核验 0.4.0-rc.2，不保证其他版本 |
| 运行时 | 包声明 Node.js `>=22.0.0`。工作空间、技能写入、指针与讨论另需可用的 `node:sqlite`，版本号本身不保证可用。 |
| 对照版本 | 公开版 1.8.3。详见[完整版本变化](RELEASE.md) |

## 从 1.8.3 升级

先停写并[整套备份](INSTALL.md)，在副本上验证。工作空间、首注重置、绑定派工和版本化技能均包含在本版中。此前使用 1.9.0 开发版的实例也要保留工作与会话数据。

- 自动整理需要同时设置 `curationProvider` 和 `curationModel`。未配齐不自动发送。
- `mnemos_skill` 保存内部方法后可按版引用。旧技能按需读取，新版数据写入 `<dataFile>.skills.json`；旧客户端不认识这个文件。
- 有本地注册或修改的用户先比对差异，保留自己的绑定和权限配置，不要直接覆盖。

**沿用 1.8.3 共享边界。** 同库已识别会话可读写全局 Ref 和 Map，含身份入口。新建会话指针可跨会话只读分享；新版新建讨论同库可读。使用早期试用版的用户请先看[升级与回退](INSTALL.md)，不要依赖旧的全局写名单。

## 核对实际加载的版本

1. 在目标 profile 查看已加载的插件、来源与版本。确认是 `1.10.0`，再核对启动日志中的数据路径。
2. 通过 `mnemos_service` 查 `{"action":"help","topic":"mnemos_skill"}`，预期 `result.topic` 为 `skills.overview`。再用 `{"action":"describe","tool":"mnemos_skill"}` 检查当前作用域能否看到真实契约。能读帮助不代表能写库。
3. 按已知 UUID 打开一条获准读取的旧记录，核对正文。已有固定入口的用户再核对实际目标和修订。新装用户可在隔离环境演练[第一次交接](docs/01-简介.md)。
4. 用 `mnemos_work({action:"current"})` 查工作号。若有可读旧技能，以 `mnemos_open({id:"skill:<名称>@1"})` 核原文，不用假反馈测试。
5. 向 `mnemos_service` 传 `{"action":"list"}`。全新安装的外部目录为空；旧环境应与预期绑定逐项比对，不用真实写操作测试权限。

[1.8.3 历史事实表](docs/00-事实表-v1.8.3.md) · [检查工具和数据](INSTALL.md) · [网关指南](docs/service-gateway.md)
