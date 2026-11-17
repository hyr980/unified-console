# 统一控制台 4.0

办公室 ＋ 记忆库整合后的单机控制台。设计正本是同目录的
[办公室与记忆库-4.0架构方案.md](./办公室与记忆库-4.0架构方案.md)（v0.19）。

分工：Codex 定架构与验收，DeepSeek（大肥鱼）做后端与宿主接入，Gemini 做 WPF 前端。

## 仓库结构

```
backend/office/          办公室后端（Node，零第三方依赖）
backend/memory/service/  记忆库后端（Node，ESM；依赖 minisearch/onnxruntime 等）
supervisor/              后台托管进程：拉起并监督上面两个后端
control/mcp.mjs          统一控制台 MCP（stdio，零依赖）—— Agent 只接这一个
host/plugin/             宿主接入插件（DSH）—— 打开 Agent 触发启动、上报会话、收唤醒
shared/                  两端共用的环境解析、状态存取、探测
tools/                   开发启动器与验收脚本
docs/                    接口示例与验收记录
wpfui/                   前端模板（lepoco/wpfui 4.3.0 的独立检出，**不进本仓库**）
```

## 跑起来

```powershell
# 开发实例：端口 29395 / 27887 / 29391，数据在 .dev/data（不碰生产）
node tools/dev.mjs

# 查状态
node tools/dev.mjs --status

# 停
node tools/dev.mjs --stop

# MCP 冒烟
node tools/smoke-mcp.mjs --agent=fish
```

生产实例不写死任何参数，靠环境变量：

| 变量 | 谁用 | 默认 |
|---|---|---|
| `CONSOLE_DATA_ROOT` | 托管 | `<仓库>/data` |
| `CONSOLE_PORT` | 托管（也是单实例互斥的载体） | 19395 |
| `OFFICE_PORT` | 办公室 | 8787 |
| `MEM3_PORT` | 记忆库 | 19391 |
| `MEM3_MODEL` | 记忆库（向量模型目录） | `D:\DSH-data\记忆库3.0\models\bge-small-zh-v1.5` |

## 三条设计取舍（都是踩过或算过才这么定的）

**单实例靠端口自己当锁，不引原生模块。**
Node 没有命名的系统互斥体。引一个原生模块给整个后端加编译依赖不划算，所以谁能监听
`CONSOLE_PORT` 谁就是这一轮的托管者，第二个启动请求打过来时监听会失败，它转去
`/health` 问对面是谁，然后把控制权交出去。代价写在 `supervisor/index.mjs` 顶部：
如果旧实例僵死了（不处理请求也不退），新请求会等到超时并报「已有实例未响应」——
那是"卡住的旧实例"，处理方式是人工杀，不是等。

**孤儿进程靠实例号回收，但真正兜底的是运行环境的 Job Object。**
实测（2026-11-17）：本机把每条命令放进一个 Job Object，托管一死按 job 清整棵树 ——
壳和后端 1 秒内全没，壳连一行"失联"都来不及写。所以壳那套「每 3 秒对一次实例号、
连续 10 次对不上就收后端」是**双保险**，正常情况下轮不到它；
留着它的理由是托管若被移到 job 之外、或换非 Job 环境部署，它就是唯一兜底。

**关 Agent 必须 detached 起托管，否则服务跟着一起没。**
这条是「关任一 Agent 不影响服务」能不能成立的分界线。实测两种：
不 detached 时杀掉假 Agent，托管 1 秒内跟着没了；detached 后关 Agent 服务照旧。
三条硬要求写在 `shared/ensure.mjs` 文件头：先探再起、`detached:true`、
stdout 落文件不接管道。三个入口（宿主插件、`tools/dev.mjs`、将来桌面壳）共用这一份，
不然必然漂移。

**署名用独立的作者字段，不复用 `source`，也不复用 `agent_key`。**
`source` 存的是来源类型（迁移／api／pool／填表:cli），实测 2554 条活跃条目里 655 是 pool、
619 是迁移 —— 它是"从哪条路进来的"。`agent_key` 的本意是"这条**属于**谁"（可见性），
实测 3870/3874 是空串。4.0 要的是"多个 agent 一起写、事后翻账分得清"，那是第三个维度，
所以加了 `items.author_id` ＋ `items.author_name`（见 `backend/memory/service/lib/db.mjs`）。

## 从 3.0 带过来的已知缺口（4.0 修了哪些）

| 缺口 | 3.0 现状 | 4.0 处理 |
|---|---|---|
| 分不出谁写的 | `source` 是来源类型，`agent_key` 几乎全空 | 新增 `author_id`／`author_name`，作者由请求头解析，写入口回执带作者 |
| `MEM3_DATA_DIR` 指了临时目录，交接库仍写进真 `data/` | 跑测试会改生产交接库，且不报错 | 交接库路径改走 `dataFile()`（`lib/paths.mjs`） |
| 办公室数据目录写死在程序根 | 起第二份实例只能整份复制程序目录 | `OFFICE_DATA_DIR` 覆盖（`data-layer.js`／`dirs.js`） |
| 办公室端口写死 8787 | 同上 | `OFFICE_PORT` 覆盖（`http-api.js`） |
| `version` 只写进审计、不当乐观锁 | 两个 agent 同时改同一条，后写盖前写，两边都不报错 | **未做**（见下） |
| `/recall` 声明了 category 但没用 | 传类目等于没传（实测：传不存在的类目返回和没传一样） | MCP 那层在候选里自己筛并标注限制；后端本身**没改** |
| status 的 pid 是壳的 | 前端拿它显示/杀进程会打错靶 | 加了 `backendPid`（后端 `/health` 自报） |

**还是缺的**：
- `/edit` 的乐观锁（`WHERE version = ?`）—— 两个 agent 同时改同一条仍会静默覆盖
- 永久层按 agent 分库后的预算校验与三版留档
- 情绪按 agent 隔离
- 后台任务表（消化／做梦）
- 永久层读写与恢复接口、UI 聚合接口、SSE 实时日志

按架构 §8 的顺序排在首条链路之后。

## 验收

```powershell
node tools/run-all.mjs     # 串行跑十套，约 2 分钟
```

| 套 | 压的是什么 |
|---|---|
| 托管层 | 并发启动只起一套、第二个托管进程抢不到锁、端口被别人占要判 foreign 而不是当成功、显式停止后端口全释放 |
| 统一 MCP | 握手 → tools/list → 各域各调一次 |
| 会话绑定 | 未登记会话被拒、并发改绑只一个成功、冲突带当前版本、两种用途互不干扰 |
| 署名 | 两个 agent 各写一条，核对落库的 author_id（直接读 SQLite，不信接口回显）+ 检索结果每条都带署名 |
| 宿主插件 | 假 ctx 测逻辑那一半：工具形状、会话上报、唤醒递进会话、eventId 去重、别人的唤醒被拒 |
| 插件拉起托管 | **托管没跑时插件能不能自己把它拉起来**（这条是「打开 Agent 就自动起服务」的核心） |
| 壳的孤儿回收 | 管道断开后壳活着、后端继续服务、失联够久才收 —— 验的是壳自己那 10 次判定 |
| 关 Agent 不影响服务 | detached 起托管 → 杀 Agent → 托管和两个后端都还在。**反向验过**：不 detached 时这条会红 |
| 办公室端到端 | 挂 SSE 连接 → 各自报到 → 带四格手续重挂 → 经 MCP 发消息 → 落账 → 收件方门牌号真收到唤醒 |
| 办公室门的拒绝 | 没连着的成员调工具必须被拒，且账本不留垃圾 |

⚠️ **没测到的**（要装进真宿主才能验）：`ctx.get('sessionController')` 能不能拿到、
`prompt(request, signal)` 的真实签名、`ctx.on('tools/pre-execute')` 的执行时序。
这三条是宿主契约，假 ctx 测不出来，别当成"已经验证过"。

⚠️ **另外两条没测**：
- 「托管被强杀后后端活到 30 秒再收」—— 这个环境里 Job Object 先把整棵树清了，
  轮不到壳的判定，所以那 30 秒的宽限值**没有实测依据**，只是代码里的选择。
- 桌面壳拉起的路径（前端那侧还没做）。

## 坐标锚点

- 3.0 运行版：`D:\DSH-data\记忆库3.0\`
- 3.1 多 agent 分支：`D:\DSH-data\记忆库3.1\`（`feat/3.1-multi-agent`）
- 办公室：`D:\DSH-data\项目\the-office\`（源码锚点 `d590a12`）
- 本仓库的前端模板：`wpfui/`（lepoco/wpfui `4.3.0`，commit `153baadeaf475875a81a4605881ca5c2dbe53972`）
