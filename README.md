# pi-slack

[Pi coding agent](https://github.com/earendil-works/pi) 的 Slack 读写扩展。
直接调用 Slack Web API，零 npm 依赖，单文件 TypeScript。

- **模型可调用工具**：`slack_read`（读取）+ `slack_write`（写入）
- **交互命令**：`/slack`
- **安全默认**：token 只保存在本地 `slack.json`（chmod 600），不进对话、不进会话记录

## 功能一览

| 工具 | action | 说明 | 需要 scope |
|---|---|---|---|
| `slack_read` | `channels` | 列出可见频道（公开/私有、是否已加入、主题） | `channels:read` `groups:read` |
| | `history` | 读频道最近消息（时间正序，带 ts 与表情、附件、线程标记） | `channels:history` / `groups:history` |
| | `thread` | 读某条消息的完整线程 | 同上 |
| | `search` | 全工作区消息搜索（含 Slack 搜索语法） | User Token `search:read` |
| | `users` | 查用户（按名字/邮箱过滤，缓存 30 分钟） | `users:read` |
| | `members` | 列频道成员 | `channels:read` |
| `slack_write` | `send` | 发消息到频道（Slack mrkdwn） | `chat:write` |
| | `reply` | 在某条消息的线程下回复 | `chat:write` |
| | `update` | 编辑自己发的消息 | `chat:write` |
| | `delete` | 删除消息（工具描述要求先确认） | `chat:write` |
| | `react` / `unreact` | 加 / 取消表情 | `reactions:write` |

`/slack` 命令子项：`status`（查看配置与认证状态）、`token`（交互式保存 token）、`test`（校验 token）、`default #频道`（设置默认频道）、`send #频道 内容`（手动发一条）。

## 安装

把 `slack.ts` 放进 Pi 的扩展目录（放在 `~/.pi/agent/extensions/` 为全局，`.pi/extensions/` 为项目级）：

```bash
git clone https://github.com/boheastill/pi-slack.git
cp pi-slack/slack.ts ~/.pi/agent/extensions/slack.ts   # Windows 同理，目录为 <agent 目录>\extensions\
```

然后在 Pi 会话里执行 `/reload`，通过 `/tools` 或 `pi.getActiveTools()` 确认 `slack_read` / `slack_write` 已激活。

## 配置 Slack App（一次性，约 5 分钟）

1. 打开 <https://api.slack.com/apps>（用有目标工作区权限的账号登录）
2. **Create an App → From scratch → Pick features**，名字如 `pi-slack`，选好工作区
3. **OAuth & Permissions → Bot Token Scopes** 添加：

   ```
   channels:read   channels:history   chat:write
   groups:read     groups:history     reactions:write
   users:read      users:read.email
   ```

   （想读私信再加：`im:read` `im:history` `mpim:read` `mpim:history`）
4. **Install to Workspace → Allow**，复制生成的 `xoxb-` 开头 Bot User OAuth Token
   - 完整配置也可用本仓库 [manifest.example.json](manifest.example.json)：App 页 → App Manifest → 粘贴 → Save Changes，scope 一步到位

### 保存 token（推荐用扩展内置命令）

在 Pi 会话中：

```
/slack token     # 粘贴 xoxb-… ，本地校验通过才写入 slack.json
```

或手动创建 `<agent 目录>/slack.json`：

```json
{ "botToken": "xoxb-…", "userToken": "xoxp-…(可选)", "defaultChannel": "#general" }
```

或用环境变量 `SLACK_BOT_TOKEN` / `SLACK_USER_TOKEN`（优先于文件）。

> **注意**：机器人只能读写它已加入的频道。在 Slack 里对每个要动的频道执行 `/invite @pi-slack`。
> `slack_read` 的 `search` 动作需要 **User Token**（`xoxp-`，scope `search:read`），同一个 App 里可直接添加 User Token Scopes 后重新安装获取。

## 在 Pi 里使用

配好后直接对话即可，例如：

- “看一下 #general 最近 20 条消息，按主题归纳”
- “把这份变更说明发到 #release，并回复 xx 线程”
- “搜一下上周谁提过 outage 关键字”（需 user token）
- “给刚才那条加个 :tada:”

模型会调用对应的 `slack_read` / `slack_write` action；`delete` 前模型应先向你确认。

## 设计与权衡

- **为什么是自定义扩展而不是 MCP server**：官方 `@modelcontextprotocol/server-slack` 已归档停维护，
  社区 server 常依赖浏览器 cookie（`xoxc`/`xoxd`）模拟个人登录态，有合规与封号风险；
  本扩展走标准 Bot Token + 官方 Web API，单文件、零依赖、可审计。
- **错误反馈成「可行动」文案**：`invalid_auth` 提示重设 token、`missing_scope` 列出缺失的 scope、
  `not_in_channel` 提示 `/invite @机器人`，模型可直接拿去引导用户。
- **限流处理**：429 自动按 `Retry-After` 重试两次；`users.list` 结果内存缓存 30 分钟，避免翻页风暴。
- **输出截断**：长回复用 Pi 内置 `truncateHead`（默认 50KB / 2000 行）。
- 频道既可传 `#名字` 也可传 `C…` ID；名字歧义或不匹配时报候选/建议，配合 `defaultChannel` 免去反复拼写。

## 排错

| 现象 | 处理 |
|---|---|
| `invalid_auth` / `not_authed` | token 失效，`/slack token` 重新粘贴 |
| `missing_scope` | 按报错列出的 scope 补齐，App 保存后 **Reinstall** 一次 |
| `not_in_channel` | 频道里 `/invite @pi-slack` |
| `channel_not_found` | 名称不匹配时改传频道 ID（频道 → 关于 → 频道 ID） |
| 看 bot 的消息对用户不可见 | Slack 侧隐私设置，或改用与 bot 同坐的频道 |
| `/slack status` 显示两个 token 中缺 xoxp | 正常，仅 `search` 需要它 |

## 安全

- `slack.json` 存于 agent 目录（不在仓库内），保存时 `chmod 600`；Windows 上仅依赖 NTFS 用户隔离
- token 不经对话上下文；`/slack token` 走 `ctx.ui.input` 密文粘贴
- `.gitignore` 排除 `slack.json`、日志等本地文件

## License

[MIT](LICENSE)

---

*作者：[Bohea](https://boheastill.com/zh/?r=gh-pi-slack)*
