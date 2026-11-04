# Changelog

## 0.1.0 — 2026-11-05

首个版本。

- `slack_read`：channels / history / thread / search（需 user token）/ users / members
- `slack_write`：send / reply / update / delete / react / unreact
- `/slack` 命令：status / token / test / default / send
- token 本地保存（slack.json，chmod 600），支持环境变量覆盖
- 429 限流自动重试；users.list 30 分钟缓存；频道名模糊解析与错误转译
