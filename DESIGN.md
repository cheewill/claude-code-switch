# claude-code-switch 设计文档

> 本地 Anthropic 兼容代理：把 Claude Code 发出的模型请求按档位映射到真实模型，再转发到上游网关。
> 本文档描述系统架构、组件交互时序与关键设计决策。使用说明见 [README.md](README.md)。

## 1. 设计目标与约束

| 项 | 内容 |
|---|---|
| 核心目标 | 让 Claude Code / Desktop 能通过一份档位配置（sonnet/opus/fable/haiku）把请求转发到任意 Anthropic 兼容上游 |
| 部署形态 | Claude Code 插件 + 零依赖 Node 脚本，监听 `127.0.0.1`，不对外暴露 |
| 关键约束 | 零运行时依赖、零构建步骤；SSE 流式响应不缓冲；上游必须是 Anthropic Messages 兼容协议 |
| 不做 | OpenAI/Gemini 协议转换、多供应商故障转移、用量统计、隐私过滤 |

参考 [cc-switch](https://github.com/farion1231/cc-switch) 的模型映射逻辑做了精简实现。注意 cc-switch 的核心逻辑是 Rust（`claude_desktop_config.rs`）+ TS 界面；本项目只复刻其映射语义，用纯 Node 实现数据面代理。

## 2. 系统架构

```mermaid
flowchart LR
    CC["Claude Code / Desktop"]
    H["SessionStart Hook"]
    CLI["ccs CLI<br/>bin/ccs.mjs"]
    P["ccs Proxy<br/>127.0.0.1:8787<br/>src/proxy.mjs"]
    C["config.json<br/>~/.claude-code-switch/"]
    U["上游 LLM 网关<br/>Anthropic 兼容"]

    H -->|"start --quiet"| CLI
    CLI -->|"spawn detached"| P
    CLI -->|"读写配置"| C
    CLI -.->|"health 探活"| P
    CC -->|"POST /v1/messages"| P
    P -->|"改写 model + 换 Key"| U
    U -->|"SSE 流"| P
    P -->|"原样透传"| CC
```

组件职责：

| 组件 | 文件 | 职责 |
|---|---|---|
| CLI | `bin/ccs.mjs` | `init/start/run/stop/restart/status/show/set/print-env`，进程管理（pid + 日志 + health 探活） |
| 配置 | `src/config.mjs` | 默认配置、`normalize()` 容错、点路径写入、Key 打码 |
| 映射 | `src/models.mjs` | `resolveModel()`：`[1m]` 剥离 → exact → 档位关键字 → default → 原样 |
| 代理 | `src/proxy.mjs` | HTTP 服务器、请求改写、认证覆盖、SSE 透传、`count_tokens` 兜底、健康检查 |
| 命令 | `commands/ccs.md` | `/ccs` 斜杠命令，包装 CLI |
| 钩子 | `hooks/hooks.json` | `SessionStart` 自动拉起代理（幂等） |

## 3. 交互时序图

### 3.1 完整时序（Mermaid）

```mermaid
sequenceDiagram
    participant H as SessionStart Hook
    participant CLI as ccs CLI
    participant P as ccs Proxy :8787
    participant CC as Claude Code / Desktop
    participant U as 上游 LLM 网关

    Note over H,P: ① 启动阶段（幂等）
    H->>CLI: node ccs.mjs start --quiet
    CLI->>P: GET /__ccs/health 探活
    alt 已在运行
        P-->>CLI: 200 {pid, uptime, listen, upstream, models}
    else 未运行
        CLI->>CLI: spawn(node ccs.mjs run, detached, unref)
        CLI->>P: 轮询 health（≤3s，每 150ms）
        P-->>CLI: 200 {pid}
    end

    Note over CC,U: ② 请求阶段（核心数据面）
    CC->>P: POST /v1/messages?beta=true<br/>body.model = "claude-sonnet-5-5[1m]"<br/>x-api-key = ccs-local
    P->>P: readBody → JSON.parse → resolveModel()
    Note right of P: ① 剥 [1m]<br/>② exact 精确匹配<br/>③ tierOf includes('sonnet')<br/>④ → models.sonnet
    P->>P: buildUpstreamHeaders()<br/>丢弃客户端 Key、注入上游 Key、修正 content-length
    P->>U: POST /apps/anthropic/v1/messages?beta=true<br/>body.model = "deepseek-v4.1-flash-1017"
    U-->>P: SSE 流（message_start → delta → message_stop）
    P-->>CC: SSE 原样透传（pipe，不缓冲）

    Note over CC,U: ③ count_tokens 兜底分支
    CC->>P: POST /v1/messages/count_tokens
    P->>U: 转发
    U-->>P: 404（第三方上游常不支持）
    P->>P: estimateInputTokens() = ceil(JSON 长度 / 4)
    P-->>CC: 200 {input_tokens: N}
```

### 3.2 核心请求链路（ASCII）

```
Claude Code / Desktop      ccs Proxy (127.0.0.1:8787)        上游 LLM 网关
        │                          │                              │
        │ POST /v1/messages        │                              │
        │ model=claude-sonnet-     │                              │
        │       5-5[1m]            │                              │
        │ x-api-key=ccs-local      │                              │
        ├─────────────────────────>│                              │
        │                          │ readBody → JSON.parse        │
        │                          │ resolveModel:                │
        │                          │   剥 [1m] → claude-sonnet-5-5│
        │                          │   includes('sonnet') 命中    │
        │                          │   → deepseek-v4.1-flash-1017 │
        │                          │ buildUpstreamHeaders:        │
        │                          │   换 Key + 修 content-length │
        │                          │                              │
        │                          │ POST /apps/anthropic/        │
        │                          │   v1/messages                │
        │                          │ model=deepseek-v4.1-...      │
        │                          ├─────────────────────────────>│
        │                          │                              │
        │                          │<────────── SSE 流 ───────────┤
        │<───────── SSE 原样透传 ───┤                              │
        │                          │                              │
```

## 4. 关键设计决策

| 节点 | 位置 | 决策与理由 |
|---|---|---|
| 映射发生点 | `resolveModel()`，转发前 | 只改请求体 `model`，不改路径。档位名（route_id）在这里换成实际模型名 |
| 映射优先级 | `src/models.mjs` | `[1m]` 剥离 → `models.exact` 精确 → 档位关键字（fable/haiku/opus/sonnet）→ `models.default` → 原样。fable 未配置时回落 opus，与 Claude Code 行为一致 |
| 认证切换点 | `buildUpstreamHeaders()` | 丢弃客户端 `x-api-key`/`authorization`，按 `upstream.auth` 注入上游 Key；`both/x-api-key/bearer` 三种模式适配不同网关 |
| 响应透传点 | `upstreamRes.pipe(res)` | SSE 按字节流透传，不解析、不缓冲；hop-by-hop 头已过滤，避免流中断 |
| 生命周期 | `hooks/hooks.json` | `SessionStart` 钩子自动拉起，`start` 幂等（health 探活）；不依赖常驻进程，新开会话即恢复 |
| 进程身份 | `bin/ccs.mjs` | health 返回的 pid 是唯一权威来源，不信任残留 pid 文件，避免 PID 复用误杀 |

### 4.1 控制面 vs 数据面

- **控制面**：`GET /__ccs/health` —— CLI 用它探活、拿 pid 与状态；不经过映射逻辑，也不转发上游。
- **数据面**：`/v1/*` 请求 —— 读请求体、改写 model、换认证头、转发上游、透传响应。

两条路径在 `createProxyServer()` 里分流：health 直接本地返回，其余走代理链路。

## 5. 配置与数据流

配置存于 `~/.claude-code-switch/config.json`（可用 `CCS_CONFIG` 或 `--config` 覆盖）。核心结构：

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "upstream": {
    "baseUrl": "https://.../apps/anthropic",
    "apiKey": "sk-xxx",
    "auth": "both",
    "headers": {},
    "idleTimeoutMs": 600000
  },
  "models": {
    "sonnet": "deepseek-v4.1-flash-1017",
    "opus": "qwen3.8-flash",
    "fable": "",
    "haiku": "",
    "default": "",
    "exact": {}
  }
}
```

- 目标 URL = `upstream.baseUrl` + 收到的 `pathname` + `search`（如 `/apps/anthropic/v1/messages?beta=true`）。
- `port: 0` 表示 OS 分配随机端口（测试用）；`idleTimeoutMs: 0` 表示禁用空闲超时。
- 配置改动需 `ccs restart` 才生效（启动时一次性读入内存）。

## 6. 边界与限制

- 只绑定回环地址，无对外鉴权；不要把 `host` 改成 `0.0.0.0` 暴露到局域网。
- 上游必须是 Anthropic Messages 兼容接口；不做 OpenAI/Gemini 协议转换。
- `/__ccs/health` 只回传档位映射供 `status` 显示，不暴露 `exact` 明细表。
- 长任务/思考场景依赖 `idleTimeoutMs`（默认 10 分钟），超时会断开上游连接。
