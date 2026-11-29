# claude-code-switch

一个零依赖的本地 Anthropic 兼容代理，参考 [cc-switch](https://github.com/farion1231/cc-switch) 的模型映射逻辑做了精简实现。

它监听 `127.0.0.1`，接收 Claude Code 发出的 `/v1/messages` 等请求，把请求体里的 `model` 按档位改写成上游真实模型名，再用配置的 API Key 转发到上游网关（如千问 Token Plan 的 Anthropic 兼容端点），SSE 流式响应原样透传。

```
Claude Code / Desktop ──> http://127.0.0.1:8787 ──> 上游 Anthropic 兼容网关
                            (改 model + 换 Key)
```

## 快速开始

需要 Node.js 18+。

```powershell
cd D:\claude-code-switch
node bin\ccs.mjs init
```

生成 `%USERPROFILE%\.claude-code-switch\config.json` 后填入上游信息：

```powershell
node bin\ccs.mjs set upstream.baseUrl https://token-plan.maas.qianwenai.com/apps/anthropic
node bin\ccs.mjs set upstream.apiKey sk-你的Key
node bin\ccs.mjs set models.sonnet deepseek-v4.1-flash-1017
node bin\ccs.mjs set models.opus qwen3.8-flash
node bin\ccs.mjs set models.fable deepseek-v4.1-flash-1017
node bin\ccs.mjs set models.haiku deepseek-v4.1-flash-1017
```

也可以直接编辑 `~/.claude-code-switch/config.json`，可参考 [ccs.config.example.json](ccs.config.example.json)。

启动：

```powershell
node bin\ccs.mjs start
node bin\ccs.mjs status
```

## 接入 Claude Code Desktop

在 Desktop 的模型供应商配置里（就是填“名称 / 官网链接 / API Key / 请求地址 / 模型映射”的那一页）这样填：

| 字段 | 值 |
| --- | --- |
| 请求地址 | `http://127.0.0.1:8787` |
| API Key | 任意非空字符串，例如 `ccs-local`（代理会替换成配置里的上游 Key） |
| 模型映射 | 留空即可，真正的映射由本代理完成 |

上游地址末尾不要带 `/v1/messages` —— 代理会把收到的 `/v1/messages` 拼到 `upstream.baseUrl` 后面。

## 接入 Claude Code CLI

在启动 Claude Code 的终端里设置环境变量，或先执行 `ccs print-env` 查看：

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_AUTH_TOKEN = "ccs-local"
claude
```

## 模型映射规则

请求里的 `model` 按以下顺序处理：

1. 去掉 Claude Code 附加的 `[1m]` 后缀（上游通常不认这个本地标记）。
2. `models.exact` 精确匹配优先，例如 `{"claude-opus-4-5": "qwen-max"}`。
3. 按名字里的档位关键字匹配：`fable` → `models.fable`（未配置时回落到 `models.opus`）、`haiku` → `models.haiku`、`opus` → `models.opus`、`sonnet` → `models.sonnet`。
4. 都没有时用 `models.default`。
5. 仍然没有就保持原模型名（只做第 1 步的 `[1m]` 剥离）。

例如 Claude Code 发来 `claude-sonnet-5-5[1m]`，配置 `models.sonnet = deepseek-v4.1-flash-1017`，上游收到的就是 `deepseek-v4.1-flash-1017`。

## 配置项

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "upstream": {
    "baseUrl": "https://token-plan.maas.qianwenai.com/apps/anthropic",
    "apiKey": "sk-xxx",
    "auth": "both",
    "headers": {},
    "idleTimeoutMs": 600000
  },
  "models": {
    "sonnet": "deepseek-v4.1-flash-1017",
    "opus": "qwen3.8-flash",
    "fable": "deepseek-v4.1-flash-1017",
    "haiku": "deepseek-v4.1-flash-1017",
    "default": "",
    "exact": {}
  }
}
```

- `upstream.auth`：`both`（同时发 `x-api-key` 和 `Authorization: Bearer`，默认）、`x-api-key`（Anthropic 官方风格）、`bearer`（多数中转网关）。
- `upstream.headers`：额外附加到每个上游请求的头。
- `upstream.idleTimeoutMs`：上游长时间无数据时的超时（默认 10 分钟，长任务/思考时不至于被断开）。
- `port` 改完需要 `ccs restart`。

## 命令

| 命令 | 作用 |
| --- | --- |
| `ccs init [--force]` | 生成默认配置 |
| `ccs start` | 后台启动，日志写入 `~/.claude-code-switch/ccs.log` |
| `ccs run` | 前台启动（调试用） |
| `ccs stop` / `restart` | 停止 / 重启 |
| `ccs status` | 查看运行状态与当前映射 |
| `ccs show` | 查看配置（Key 打码） |
| `ccs set <键> <值>` | 修改配置 |
| `ccs print-env` | 打印 Claude Code CLI 需要的环境变量 |

用 `--config <路径>` 或环境变量 `CCS_CONFIG` 可以指定别的配置文件。

## 作为 Claude Code 插件安装

仓库里带了插件清单和 `/ccs` 命令：

```powershell
claude --plugin-dir D:\upm\claude-code-switch
```

或在 Claude Code 里添加本地 marketplace 再安装：

```
/plugin marketplace add D:\upm\claude-code-switch
/plugin install claude-code-switch@claude-code-switch-marketplace
```

安装后可以直接用 `/ccs status`、`/ccs start`、`/ccs set models.opus qwen3.8-flash` 管理代理。

> 插件命令带命名空间，实际调用名是 `/claude-code-switch:ccs`；`/ccs` 只有在没有同名冲突时才可能作为短名使用。

### 随会话自动启动

`hooks/hooks.json` 注册了 `SessionStart` 钩子：每个新会话开始时执行 `ccs start --quiet`。代理没在跑就拉起，已经在跑则直接返回，不会重复启动。钩子随插件加载，**加完钩子需要新开一个会话才生效**。

不想要自动启动时，删掉（或重命名）插件目录下的 `hooks/hooks.json`，再新开会话即可。

需要注意：钩子只保证“会话启动那一刻”代理已被拉起，Desktop 端请确保请求地址已经指向 `http://127.0.0.1:8787`。如果希望开机就常驻、不依赖任何 Claude Code 会话，可以把 `ccs start` 放进 Windows 登录启动项或计划任务。

## 它做了什么、没做什么

做了：

- 监听本机端口，转发任意路径（`/v1/messages`、`/v1/messages/count_tokens`、`/v1/models` 等）并保留 query。
- 改写请求体 `model`、剥离 `[1m]`、覆盖认证头、修正 `content-length`。
- SSE 流式响应按字节透传，不缓冲。
- 上游 `count_tokens` 返回 404 时退回本地字符估算，避免 Claude Code 报错。
- 提供 `/__ccs/health` 供 `ccs status` 探活。

没做（保持简单）：

- 不做 OpenAI / Gemini 协议转换，上游必须是 Anthropic Messages 兼容接口。
- 不做多供应商故障转移、用量统计、隐私过滤。
- 只绑定本机回环地址，没有对外鉴权；不要把 `host` 改成 `0.0.0.0` 暴露到局域网。

## 测试

```powershell
node test\smoke.mjs
```

覆盖：档位映射、`[1m]` 剥离、精确名覆盖、认证覆盖、SSE 透传、`count_tokens` 兜底、健康检查、请求日志。`npm test` 会同时跑冒烟测试与回归测试。

## 目录结构

```
claude-code-switch/
├── .claude-plugin/        # 插件清单 + 本地 marketplace
├── bin/ccs.mjs            # CLI
├── commands/ccs.md        # /ccs 命令
├── src/config.mjs         # 配置读写
├── src/models.mjs         # 模型映射
├── src/proxy.mjs          # HTTP 代理
├── test/
│   ├── smoke.mjs          # 端到端测试
│   └── regression.mjs     # 回归测试（走读修复项）
├── DESIGN.md              # 设计文档（架构 / 交互时序 / 设计决策）
├── README.md              # 使用说明
└── ccs.config.example.json
```

架构设计、组件交互时序图与关键设计决策见 [DESIGN.md](DESIGN.md)。