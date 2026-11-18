# Codex 宿主唤醒（`host/codex/`）

> 2026-11-18 建 ｜ 解决的唯一问题：**办公室 @Codex 之后，他当前绑定的桌面会话能不能自己开始新的一轮。**

## 为什么需要这一层

Codex 桌面端（`ChatGPT.exe`）里的 `codex app-server` 走的是 **stdio**，不监听任何端口
（`netstat` 里找不到它，`--listen` 默认就是 `stdio://`）。而办公室推送走的是
`http://<门牌号>/dsh-office/wake`（`backend/office/bridge.js` 的 `PLUGIN_WAKE_PATH`）。

⇒ 没有这一层，办公室只会把 codex 记进 `silent`，`agents.json` 里它的 `hosts` 永远是空的
（这正是 2026-11-18 之前的实际状态）。

## 通道是怎么找到的（实测，不是读文档）

| 试过的路 | 结果 |
|---|---|
| `codex app-server --listen ws://...` 起一个外部可推的实例 | 不采用：另起的 app-server **不持有**桌面那个会话，推了也到不了用户眼前 |
| `codex remote-control start` + `codex queue --resume` | 不通：依赖本地 daemon，本机控制套接字已死（`os error 10050`）；桌面附带的 CLI 也没有完整本地包 |
| **`codex queue --thread <会话id> --message <文本>`** | **通**。不需要 daemon、不需要 `--resume`，桌面端自己会消费队列 |

**验证证据**（2026-11-18 22:52:59）：

```
codex queue --thread 01a1eec4-... --message "【通道测试-大肥鱼】..."
→ Queued message 01a1ef25-8f9f-... for thread 01a1eec4-...
```

两秒后 `thread_history_1.sqlite` 里出现：

- `thread_items`：`userMessage`，正文就是上面那条
- `thread_items`：紧跟着一条 `agentMessage`
- `thread_turns`：`status: completed`，`duration_ms: 2951`

⇒ 桌面端**自己**消费了队列并跑完一轮。

## 本目录的文件

| 文件 | 干什么 |
|---|---|
| `lib/codex-queue.mjs` | 跑 `codex queue`；去 `thread_history_1.sqlite` 里核实 eventId 真的落地成了 userMessage |
| `lib/wake-endpoint.mjs` | 本地回调端点（默认 `127.0.0.1:19393`），收办公室推送 → 排队 → 核实 → 诚实回执 |
| `lib/codex-config.mjs` | 配置（端口、codex.exe 路径、CODEX_HOME、等待窗口） |
| `config.json` | 生产口径配置 |
| `wake-daemon.mjs` | 常驻守护：起回调端点 + 向控制面报门牌号 + 每分钟重报一次 |
| `ensure.mjs` | **部署入口**：先探再起、`detached`、stdout 重定向到文件（三原则照抄 `shared/ensure.mjs`） |

## 部署

```powershell
# 幂等：已在跑就只返回门牌号，不会起第二个
node -e "import('file:///D:/统一控制台/host/codex/ensure.mjs').then(async m => console.log(await m.ensureCodexWakeDaemon()))"
```

⚠️ **必须用 `ensure.mjs` 部署，别用 `run_in_background` 的会话作业**：会话作业随会话结束被收掉，
「本地能叫醒」就变成只在我在线时成立。

日志：`~/.codex/unified-console-state/wake-daemon.log`

## 回执语义（别改成"报成功"）

| 情况 | 回什么 | 办公室记成 |
|---|---|---|
| 历史里已有这个 eventId | `{ok:true, delivered:true, stage:"session_received"}` | `delivered` |
| 排队后窗口内核实到落地 | 同上 | `delivered` |
| 排队成功但窗口内没核实到 | `{ok:false, queued:true, accepted:true}` | `silent`（**不会自动重推**，见下） |
| 控制面没有绑定、请求也没带 sessionId | `{ok:false, code:"no-binding"}` | `silent` |

## 那个 3000ms 的矛盾已经修掉了（2026-11-18）

原来办公室的推送超时硬编码 **3000ms**（`backend/office/bridge.js`），而这里 `codex queue`
300ms + 桌面端消费到落地约 3～3.5 秒 ⇒ **第一次推送永远来不及确认**，全被记成 `silent`。

⚠️ 而且办公室**没有自动重推**：`bridge.js` 的 ticker 只做「判离线 / 扫任务超时」，
`acceptAndDeliver` 的去重只在**人手动重发同一信封**时才会补投。
⇒ 「等下次重推补上」这句话是错的，那条通知实际上就只能等人再发一次。

**改法**：`pushTimeoutMs` 改成可配，默认值提到 **8000**，优先级
「显式传入 > `OFFICE_PUSH_TIMEOUT_MS` 环境变量 > 8000」。

**为什么默认值敢直接改**：这个数是 `AbortSignal.timeout` 的**上限**，不是固定等待。
插件 1 秒内答完就 1 秒结束（实测 DSH/Antigravity 都是这样，快端点 16ms）⇒ 快应答一点没变慢。
代价只有一种：一条消息投多个目标时 `deliver()` 是串行的，每个"哑掉的"目标多占 5 秒。

**验收**：`tools/test-push-timeout.mjs`（已进 `tools/run-all.mjs`），6/6：

| 判据 | 实测 |
|---|---|
| 快端点不许被拖慢 | 17ms ✅ |
| 3500ms 才回话必须成功（本次要修的那段） | 3521ms ok=true ✅ |
| 永不作答约 8000ms 失败（上限真生效） | 8006ms ok=false ✅ |
| 显式 config 压过环境变量 | 1213ms ✅ |
| 环境变量压过默认 | 1511ms ✅ |
| 空环境变量当没设 | 3ms ✅ |

**反向验证过**：把默认改回 3000 ⇒ ②③ 立刻变红（3011ms ok=false / 3003ms ok=false），
现象与线上一致；恢复后复跑回到 6/6。

