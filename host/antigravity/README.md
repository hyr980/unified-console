# Unified Console 4.0 — Antigravity 宿主接入插件

基于《统一控制台 4.0 插件标准包》为 Antigravity 2.0 实现的宿主接入插件。

## 文件结构

- `mcp-entry.mjs`：启动本机回调端点（默认 `127.0.0.1:19392`），并以 stdio 透传拉起 `control/mcp.mjs`（注入 `CONSOLE_HOST_PORT`）。
- `hooks/hook.mjs`：接入 Antigravity 生命周期钩子：
  - `SessionStart`：服务状态检查（遵守用户显式停止）、会话登记（`/sessions`）、首轮常量记忆快照拉取并冻结（`/inject`，限时等待不阻塞）、队列通知注入。
  - `PreInvocation`：标记活跃轮次、兜底补登记/补冻结、把排队给当前绑定会话的办公室通知注入当前调用。
  - `PostToolUse`：按会话累计工具调用与失败数（仅本地记录，不打网络）。
  - `PostInvocation`：若轮次执行期间有新到达且指向本会话的通知，通过 `force_continue` 注入。
  - `Stop`：在轮次结束时向 `/emotion2/round` 上报一次情绪轮次（按轮次去重，`toolCalls > 0` 才报）；若有未投递的队列通知且非续跑态，通过 `continue` 递入一次。
- `lib/config.mjs` / `lib/state.mjs` / `lib/core.mjs`：配置组（三端口 + 数据根成组隔离）、文件锁状态、快照冻结、绑定寻址、去重与并发防重。
- `cli.mjs`：主动查询状态、队列与手动确认辅助命令。
- `install.mjs`：一键安装/切换 `hostproof`（19396/19399/19398）或 `prod`（19395/8787/19391）配置到 `~/.gemini/config/plugins/unified-console`。

## 宿主能力边界（Antigravity 2.0）

- **统一 MCP**：完整支持（`control/mcp.mjs`）。
- **真实会话登记与绑定**：完整支持（钩子读取宿主真实 `conversationId` 登记，经 `console_bind_session` / `/bindings` 绑定）。
- **首轮常量快照与轮次情绪上报**：通过 `SessionStart` / `PreInvocation` / `PostToolUse` / `Stop` 钩子支持。
- **定向反向唤醒**：**Antigravity 2.0 不支持从外部 HTTP 回调主动唤醒空闲中的 GUI 会话**。
  - 队列状态机：`queued` → `hook_emitted`（带租约）→ `session_received` → `acked`（改绑淘汰为 `superseded_by_rebind`）。
  - 若目标绑定会话正在执行轮次中（active turn），在等待窗口内经 `transcriptPath` 轨迹或双方完整同轮证据（`invocationNum` 严格 +1 且两侧 `initialNumSteps` 与 `lastUserInput` 均存在并相等）证实宿主已接住延续轮后，推进到 `session_received` 并返回 `{ ok: true, delivered: true, stage: "session_received", deliveryCapability: "queue-and-poll-only" }`；
  - 若目标绑定会话处于空闲状态、或延续证据不足/未确认，回调端点将通知按 `eventId` 去重留在本地持久化队列，并**诚实返回** HTTP 200 `{ ok: false, accepted: true, queued: true, wakeSupported: false, stage: "queued" | "hook_emitted", deliveryCapability: "queue-and-poll-only" }`，避免办公室错误记录为已唤醒；待绑定会话下次运行或主动查询时自动注入投递。
