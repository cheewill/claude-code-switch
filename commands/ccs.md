---
description: 管理 claude-code-switch 本地代理（启动/停止/状态/修改模型映射）
argument-hint: "[init|start|stop|restart|status|show|set <键> <值>|print-env]"
allowed-tools: Bash
---

用 Bash 运行下面这条命令，然后把输出如实报告给用户：

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/ccs.mjs" $ARGUMENTS
```

规则：

- `$ARGUMENTS` 为空时，默认执行 `status`。
- 如果提示“配置文件不存在”，告诉用户先执行 `init`，再依次设置 `upstream.baseUrl`、`upstream.apiKey`、`models.sonnet` / `models.opus` 等。
- 修改配置后如果代理正在运行，提醒用户执行 `restart` 才生效。
- 不要替用户编造上游地址或 API Key，缺什么就让用户提供。