# 网关源码示例｜从一个脚本到一组可复用能力

[上游署名与边界](SOURCES.md) · [使用指南](../../docs/service-gateway.md) · [AI 快速入门](../../AI快速入门.md)

这些文件是可阅读、可运行的示例，不是预设。请保留整个包的目录结构。下列命令都从包根目录执行。需要 Node.js 22 或更新版本；离线演示无需安装第三方 SDK。

## 一、两条命令，不联网、不改当前配置

```sh
node examples/gateway/offline.mjs
node examples/gateway/check-platforms.mjs
```

第一条启动真实 Node 子进程，调用[文本 CLI](text-cli.mjs)。它验证默认拒绝、搜索、导入、业务别名、批量工具、流水线、持久配方、移除、换版和重新授权。第二条用虚构输入核对平台清单及默认拒绝；不执行原插件，不访问账号，不证明线上兼容。脚本失败即返回非零。两者只在系统临时目录中创建测试文件。

- [offline.mjs](offline.mjs)：完整调用和断言；模拟授权仅用于当前进程，禁止把测试授权数组写入真实设置。
- [generate.mjs](generate.mjs)：生成 CLI 声明、`editor` 业务工具集及 `title_report` 配方。
- [check-platforms.mjs](check-platforms.mjs)：如何用测试替身验证身份、映射和库。
- [platforms.mjs](platforms.mjs)：按平台生成独立配置草稿。所有目标均须是**不存在的新目录**；不会合并或启用现有设置。

## 二、接入自己的脚本

```sh
node examples/gateway/text-cli.mjs batch "网关|AI"
node examples/gateway/generate.mjs ./review-text
```

比对输出：两个标题各有 2 个 Unicode 码点，UTF-8 字节数分别为 6 和 2。进入草稿目录审核，按文件合并数组，将配方按文件名复制到本机能力库。运行时的脚本必须保留在清单所指位置。程序升级会改变路径或摘要，长期使用应把脚本放在独立受信目录再生成清单。

不要把临时输出、个人标识或生成的绑定提交到仓库。使用完临时配置后先撤销权限，再删除对应条目。

## 三、按平台生成草稿

仅执行自己需要的行。尖括号替换为真实参数，不要填写令牌。任何已存在的输出目录都会被拒绝。先独立确认来源，不要把自动计算的摘要当作来源可信的证据。

### B 站｜[模板](../../docs/gateway-bilibili.md)

```sh
node examples/gateway/bili-identity.mjs "<原 dist/index.js>" "<同目录新文件 index.mnemos.js>"
node examples/gateway/platforms.mjs bili ./review-bili "<node 绝对路径>" "<已审核的 index.mnemos.js 绝对路径>"
```

若上游已提供兼容的 `bilibili_whoami`，跳过第一行。否则，[扩展生成器](bili-identity.mjs)仅适配对应版本布局，生成新副本，不改原文件。保留相对导入和同目录 `safety.js`。先检查差异、语法与上游身份契约；布局不符时停止，不猜登录身份。不要公开生成的上游副本。

[专用读适配器](../../src/service-bilibili.js) 和 [独立写入校验](../../src/social-write.js) 是实际运行源码。绑定草稿初始 `enabled:false`。审核后才可改为 `true`。需要严格只读时在全局禁用写入项。只接一个工具用最小模板；完整映射和组合例子见下节。

### 抖音｜[模板](../../docs/gateway-douyin.md)

```sh
node examples/gateway/platforms.mjs douyin ./review-dy "<python 绝对路径>" "<上游 mcp_server.py 绝对路径>"
node examples/gateway/platforms.mjs douyin-write ./review-write "<python 绝对路径>" "<上游 mcp_server.py 绝对路径>"
```

第一行生成[只读桥](douyin-native.py)、[九项声明](douyin-tools.json.example)及映射。清单指向生成后的脚本，请保留它，若移动须更新路径和摘要。第二行是**独立可选**的[写入桥](douyin-write.py)，不需要写操作就跳过。写入桥须与其生成的 `social-write.local.json` 一起放到插件根目录，按同一 `douyin` 业务模块启用身份与权限。不要把写入项混入只读清单。

使用兼容的 Python 3.11+ 环境，按上游说明准备 MCP SDK、Playwright、浏览器和原客户端。隔离启动要求解释器本身可导入依赖。生成器固定上游文件位置与摘要，未生成的 Python 模板会拒绝运行。该桥依赖上游浏览器接口和本人主页结构；登录、字段或页面变化时应停止核验，不能仅凭昵称认定账号。不得从示例复制或迁移登录态。

### GitHub｜[模板](../../docs/gateway-github.md)

```sh
node examples/gateway/platforms.mjs github ./review-gh "<gh 绝对路径>" "<本人公开数字 ID>"
```

[仓库适配完整源码](../../src/github.js)包含目录同步、固定操作、账号复核和仓库编号检查；[设置界面](../../client.js)提供直接授权模板。启用本机绑定后可能同步私有仓库名称，先核对范围。仓库默认为关闭。不要用真实写入测试权限。

## 四、业务与批量组合

[modules.json.example](modules.json.example) 展示两个业务组。用生成器分别提取，不要直接把完整数组覆盖到现有配置。`bili` 需要对应的只读来源及作者视图，`douyin` 需要上面的独立桥。别名不扩大来源权限。

| 需要的结果 | 可复用定义 |
|---|---|
| 热门视频和热搜词 | [双榜组合](bili_hot_and_keywords.json.example) |
| 视频数据和评论 | [视频与反馈](bili_video_and_comments.json.example) |
| 作者资料和投稿 | [作者与投稿](bili_author_and_posts.json.example) |

`.example` 不被扫描。B 站生成器会输出正确文件名；审核后只选必要配方放入 `capabilities.local/`。通过 `recipes` 的 `status` 检查拒载原因，`import` 看每一步，`call` 时明确账号。也可参考[配方加载](../../src/service-recipes.js)、[依赖校验](../../src/recipe-flow.js)、[只读流水线](../../src/service-pipeline.js)和[固定 CLI](../../src/native-cli.js)的实际实现。

## 五、部署与回退

先在测试环境运行，核对生成内容与所需作用域。`toolsets.local.json` 和 `modules.local.json` 各自是数组，按唯一 ID 合并后原子替换。绑定文件和宿主代码需要重启；纯清单不用。先通过设置开放最小范围，做只读测试，再关掉模块，检查同一请求被阻止。绝不为验证而真实发布、点赞或删改。
