# 模板三｜按仓库授权 GitHub

目标：让网关读取选定仓库的信息，不把所有仓库授权给模型。只支持 github.com，使用已登录的 GitHub CLI（gh）。一个本机绑定对应一个账号。

[可运行示例与本机接入步骤](../examples/gateway/README.md) · [原工具来源与归属](../examples/gateway/SOURCES.md)。原工具属于各自作者，Mnemos 只提供网关适配与组合示例。

## 绑定前先了解同步范围

宿主启动后，若存在有效绑定且外部总开关开启，会查询当前账号可见的仓库，并将账号名、仓库编号、全名、可见性和权限摘要存入本机设置。可能包含私有仓库名。GitHub 业务开关不阻止目录同步。不能接受该范围时，不要创建此绑定。

1. 在原客户端确认当前账号。`gh api --hostname github.com user --jq .id` 只取公开数字 ID，不要导出登录令牌。
2. 核实所用 gh 的绝对路径和程序指纹。将下列对象另存为插件根目录的 `github.local.json`。`uid` 是字符串；`sha` 是程序文件的 64 位小写 SHA-256。
```json
{
  "uid": "<公开数字 ID>",
  "exe": "<gh 可执行文件绝对路径>",
  "sha": "<gh SHA-256>"
}
```

3. 重启后在「身份与授权」查看同步状态。可手动同步，或按 `owner/repo` 添加指定仓库。登记不增加 GitHub 原生访问权。
4. 在「外部模块」启用 GitHub。若要求严格只读，关闭所有写入工具；在身份页仅启用选定账号和仓库，再选择只读模板。

| 模板 | 相比前一档增加的直接权限 |
|---|---|
| 只读 | 仓库资料、文件、历史、差异、分支、Issue、PR、版本与工作流记录 |
| 协作 | 创建 Issue、评论、创建同库 PR |
| 开发 | 创建分支，向非默认分支提交单个受限文本文件 |
| 维护 | 关闭 Issue、合并 PR、发布草稿与版本、触发或取消工作流 |

模板只替换该仓库直接授权，不替你打开仓库。清空直接授权后仍可能申请单次执行。硬性禁止请关工具、仓库或身份。

## 验收和撤销

```jsonl
{"action":"accounts","service":"github"}
{"action":"repositories","service":"github"}
{"action":"inspect","service":"github","account":"<ref>","repo":"<owner/repo>"}
{"action":"call","service":"github","account":"<ref>","repo":"<owner/repo>","tool":"info","args":{}}
```
检查未授权仓库仍为关闭；关闭目标仓库后，`info` 应被拒绝。改名、转移、重建、切换账号或升级 gh 后，重新核对身份、仓库编号和指纹。绑定不是远端成员管理，也不限制其他 Git 客户端。

停止同步：关闭外部总开关，移除本机绑定并重启。停用不会自动清除先前同步的目录缓存。

[返回网关指南](service-gateway.md) · [安装与备份](../INSTALL.md)
