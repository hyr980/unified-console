// 统一控制台 MCP 服务（stdio，零第三方依赖）。
//
// ⭐ 它解决的具体问题（架构 §7「统一 MCP 工具与 HTTP 推送」）：
//   以前每个 Agent 要分别接「记忆库 MCP」和「办公室 MCP」，接 N 个 Agent 就付 N 份 schema。
//   4.0 合成一个：每个宿主只接这一个服务，记忆、办公室、维护任务、状态工具全由它转出去。
//
// ⚠️ 刻意写成薄壳，跟 3.1 的 mcp/server.mjs 同一个理由：
//   · 不自己开库、不自己检索 —— 一律转发给已经跑起来的后端。
//     自己再写一遍检索＝两套判据，早晚会不一致。
//   · 零依赖：手搓 JSON-RPC，不装 @modelcontextprotocol/sdk。
//     少一个 node_modules 就少一类「装不上／版本打架」。
//
// ⚠️ 身份从哪来（架构 §3）：
//   CONSOLE_AGENT_ID 环境变量，由宿主插件在拉起本进程时注入。
//   **不接受工具参数里传 agentId 来给自己署名** —— 那等于谁都能给谁署名。
//   要"替别人查"是另一条路（授权操作者），不在这一批。
//
// 运行：node control/mcp.mjs   （stdio）
// 环境：CONSOLE_PORT（默认 19395）OFFICE_PORT（8787）MEM3_PORT（19391）
//       CONSOLE_AGENT_ID 我是谁（默认未注册，写操作会被拒）

import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PORTS, HOST, DATA_ROOT } from '../shared/env.mjs'
// 身份正本（归一化规则只有那一处）—— 2026-11-17 gpt 第四轮第 3 条：
// 环境变量里可能给的是**原始宿主名**（`Review Mixed Host.exe`），不归一化就会
// 让控制面记一个名字、记忆库记另一个名字。⇒ 这一层读进来就先归一化，再往下发。
import { normalizeAgentId } from '../shared/identity.mjs'

const AGENT_ID = normalizeAgentId(process.env.CONSOLE_AGENT_ID || '')
/** 环境里给的原样值（只在报错里用，让人看得出"你给的是什么、算出来是什么"） */
const RAW_AGENT_ID = String(process.env.CONSOLE_AGENT_ID || '')
/**
 * 宿主进程名 —— **只有宿主插件真的报了才用它**（`CONSOLE_HOST_NAME`）。
 *
 * ⚠️ 不能拿 `CONSOLE_AGENT_ID` 冒充（2026-11-17 我差点这么写）：
 *    控制面校验 `hostName` 的用意是"**证明我确实在那个宿主里**"（取自 `process.execPath`，
 *    AI 改不了）。本进程是独立 node 进程，压根不知道宿主叫什么；
 *    拿自己声称的 id 回填一遍，等于把"证明"变成"自己给自己作证"，判据当场失效。
 *    ⇒ 没有这一格就不报 —— 控制面按"非宿主调用"处理（那条路本来就有）。
 */
const HOST_NAME = String(process.env.CONSOLE_HOST_NAME || '').trim()
const SERVER_INFO = { name: 'console', version: '0.1.0' }
const PROTOCOL_VERSION = '2024-11-05'

// 显示名：从控制面的注册表查一次就缓存。
// ⚠️ 不在启动时查：宿主拉起 MCP 时控制面可能还没起来（两边是并行启动的），
//    那时候查必然失败。改成第一次真要写的时候懒加载，失败就退回用 id 当名字 ——
//    署名里 id 才是判据，显示名只是给人看的。
let cachedName = ''

// ─────────────── 后端调用 ───────────────

async function call(base, path, { method = 'GET', body, timeoutMs = 20000, headers } = {}) {
  const url = base + path
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await r.text()
  let data = null
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!r.ok) {
    const err = new Error((data && (data.error || data.message)) || `HTTP ${r.status}`)
    err.status = r.status
    err.body = data
    throw err
  }
  return data
}

const controlBase = `http://${HOST}:${PORTS.control}`
const officeBase = `http://${HOST}:${PORTS.office}`
const memoryBase = `http://${HOST}:${PORTS.memory}`

/**
 * 内部凭条：**声明"我这次调用是经控制面进来的"**（2026-11-17 老大定）。
 *
 * ⚠️ 它解决的具体问题：办公室原来要求成员先挂 SSE 连接才许调工具
 *    （`/api/alive`，3.0 的接入端只有办公室插件、确实挂流）。
 *    4.0 改成 agent 一律经**统一 MCP**（stdio 进程）进来，而 stdio **从不挂 SSE**
 *    ⇒ 新架构下每个 agent 调第一个工具就被拒，架构 §7「Agent 通过控制台 MCP
 *    调用业务工具」整条是死路（实测：`office_members` 回「没连着就不能调工具」）。
 *
 * ⚠️⚠️ **不能只靠"仓库下 data/"找凭条**（2026-11-17 实撞）：
 *    开发实例把数据根换成了 `.dev/data`，而 MCP 进程只拿到了 `CONSOLE_PORT`，
 *    没有 `CONSOLE_DATA_ROOT` ⇒ 读的是 `仓库/data/control/internal.token`（不存在）
 *    ⇒ 带的凭条是空串 ⇒ 照旧被拒。**端口变了、数据根没跟着变**，两边不同源。
 *    ⇒ 读不到就问控制面 `/status` 要 `dataRoot`（它本来就在应答里），再读那里那份。
 *      缓存起来：控制面不重启就不变；重启时凭条也换了，见下面 `refreshAt` 的兜底。
 */
let tokenCache = ''
let tokenDataRoot = ''

function tokenPathUnder(dataRoot) {
  return join(dataRoot, 'control', 'internal.token')
}

async function readTokenFrom(dataRoot) {
  try {
    return (await readFile(tokenPathUnder(dataRoot), 'utf8')).trim()
  } catch {
    return ''
  }
}

/**
 * 拿当前有效的内部凭条。**每次调用现取**（控制面重启会换新，MCP 不用跟着重启）。
 *
 * ⚠️⚠️ 顺序是**"先问控制面、再退默认根"**，不能反（2026-11-17 gpt 第二轮第 4 条）：
 *    原来是"默认根有文件就先用" ⇒ 机器上同时存在两个数据根（比如隔离副本的 `data/`
 *    和开发实例的 `.dev/data`）时，MCP 会拿**另一个实例**的凭条去调**当前**控制面的后端
 *    ⇒ 凭条对不上 ⇒ 400。gpt 实测：默认根下放一张别的凭条，`office_members` 直接失败。
 *    ⇒ 现在：**先**问当前控制面"你的 dataRoot 是哪儿"，**只读那一个**；
 *      问不到（控制面没起）才退回默认根 —— 那种情况本来也调不动任何东西。
 *
 * @returns {Promise<string>} 空串＝没拿到（办公室会如实拒，报错指向"没凭条"）
 */
async function internalToken({ force = false } = {}) {
  // ① 环境变量优先：宿主插件或 dev.mjs 直接把凭条传进来最省事
  if (process.env.CONSOLE_INTERNAL_TOKEN) return process.env.CONSOLE_INTERNAL_TOKEN

  // ② **先问控制面要 dataRoot**（正路）。它回的必须是"当前这个实例"的数据根。
  let root = ''
  try {
    const st = await fetch(`${controlBase}/status`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json())
    root = (st && st.dataRoot) || ''
  } catch { /* 控制面没起来：走下面那条兜底 */ }

  if (root) {
    if (force || root !== tokenDataRoot) {
      // 换过根（或要求强制重读）⇒ 重新读一次，别拿旧缓存
      tokenCache = await readTokenFrom(root)
      tokenDataRoot = root
    }
    return tokenCache
  }

  // ③ 兜底：控制面问不到时的默认根（生产就是这个路径）。
  //    ⚠️ 只在"问不到"时才用 —— 问得到却不用它，就是上面那个事故。
  if (!tokenCache) {
    tokenCache = await readTokenFrom(DATA_ROOT)
    if (tokenCache) tokenDataRoot = DATA_ROOT
  }
  return tokenCache
}

/** 带凭条与身份的头 */
async function internalHeaders() {
  const t = await internalToken()
  return {
    ...(t ? { 'x-console-internal': t } : {}),
    ...(AGENT_ID ? { 'x-console-agent': AGENT_ID } : {}),
  }
}

const control = (p, o) => call(controlBase, p, o)
/**
 * ⚠️ 办公室调用统一带上凭条与身份 —— 三个口（工具口、消息口、成员口）都要。
 *    命中 401/403（凭条过期）时**清缓存重取一次**：控制面重启换了凭条，
 *    MCP 是常驻 stdio 进程，不重取会一直拿着旧凭条被拒。
 */
async function office(p, o = {}) {
  const h = await internalHeaders()
  try {
    return await call(officeBase, p, { ...o, headers: { ...h, ...(o.headers || {}) } })
  } catch (e) {
    if (e && (e.status === 401 || e.status === 403)) {
      tokenCache = ''; tokenDataRoot = ''
      const h2 = await internalHeaders()
      if (h2['x-console-internal'] && h2['x-console-internal'] !== h['x-console-internal']) {
        return await call(officeBase, p, { ...o, headers: { ...h2, ...(o.headers || {}) } })
      }
    }
    throw e
  }
}
const memory = (p, o) => call(memoryBase, p, o)

/** 记忆库调用一律带身份头：分库与署名都靠它，不带会悄悄落回默认 agent */
function memHeaders() {
  if (!AGENT_ID) return {}
  const h = { 'x-mem3-agent': AGENT_ID }
  // ⚠️ 显示名必须 base64：HTTP 头只允许 ASCII（fetch 会在发请求前直接抛
  //    "Cannot convert argument to a ByteString"），中文昵称放进去会让整次写入失败，
  //    而且报错来自 fetch 层、看不出来是昵称的问题（2026-11-17 实撞）。
  if (cachedName) h['x-mem3-agent-name-b64'] = Buffer.from(cachedName, 'utf8').toString('base64')
  return h
}

/** 取一次显示名（失败就静默用 id 兜底，不影响写入） */
async function ensureName() {
  if (cachedName || !AGENT_ID) return
  try {
    const agents = await control('/agents')
    const me = (agents.agents || []).find((a) => a.id === AGENT_ID)
    if (me && me.nick) cachedName = me.nick
  } catch { /* 控制面没起来：用 id 当显示名 */ }
  if (!cachedName) cachedName = AGENT_ID
}

// ─────────────── 工具定义 ───────────────
// 命名前缀分域：console_ / office_ / memory_
// 宿主侧会自动加 mcp__<serverName>__ 前缀，这里不再重复。

const TOOLS = [
  // ── 状态与绑定 ──
  {
    // ⭐ 2026-11-19 加（老大定：「这个工具可以挂插件上面，不需要去动后端代码」）。
    //
    // ⚠️ 为什么必须有它（三家实测，2026-11-19 03:44）：
    //    · fish（DSH）：宿主只在**每条消息**里塞一个 `Time sampled …` 快照。
    //      纯对话（没有新消息）时不知道"现在"。
    //    · codex：宿主的上下文只给日期和时区，**不给时分秒**。他的原话：
    //      「不调工具时，我不知道现在几点」。
    //    · antigravity（猫猫）：**不需要** —— 她宿主每次工具返回都带
    //      `Created At` / `Completed At`，消息里也带本地时间到秒。
    //    ⇒ 结论：三家都挂（同一个 MCP，谁调都有），但只有 fish 和 codex 是真需要。
    //
    // ⚠️ 为什么不做成后端接口：时间不需要"谁的库"、不需要历史、不需要一致性问题，
    //    放后端只是多一次网络往返 + 多一处会挂的东西。这里就是 `new Date()`。
    //
    // ⚠️ 为什么带星期几和时区偏移：3.0 那个 `now` 就有，实测踩过坑 ——
    //    宿主给的 ISO 时间（`2026-11-19T03:42:00+08:00`）**没有星期几**，
    //    而"周三下午"这种判断在跟老大对话时天天用到。
    name: 'now',
    description: '读当前系统时间（年月日 星期 时分秒 ＋ 时区偏移）。⚠️ 时间不许估算：凡是要说「几点」「过了多久」「今天是哪天」之前，先调这个。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => {
      const d = new Date()
      const p = (n) => String(n).padStart(2, '0')
      const wd = '日一二三四五六'[d.getDay()]
      const off = -d.getTimezoneOffset()
      const utcOffset = `UTC${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
      const local = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} 星期${wd} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
      return {
        ok: true,
        local, iso: d.toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        utcOffset, epochMs: d.getTime(), text: `${local}（${utcOffset}）`,
      }
    },
  },
  {
    name: 'console_status',
    description: '查整套服务的状态：托管实例、办公室与记忆库两路是否就绪、数据目录。任一 Agent 启动时先调它。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => control('/status'),
  },
  {
    // ⭐ 开户（2026-11-17 老大定：「领卡的时候一起给永久层」，且**必须显式领**）
    //
    // 为什么要有这一步而不是自动开：自动开的后果是"名字拼错一个字就多出一份永久层"，
    // 而且没人知道自己开过。显式领 ⇒ 新 agent 第一件事就是看见自己叫什么、库在哪。
    //
    // 一次做两件事（顺序不能反）：
    //   ① 控制面发卡（agent 注册表 + 办公室成员卡）—— 没有卡它发不了消息
    //   ② 记忆库建永久层（agents/<id>.db）—— 没有库它存不了自己的规矩
    // ⚠️ 两步都幂等：重复调只回"本来就有"，不清空。
    name: 'open_account',
    description: '开一个账户：发成员卡（控制面＋办公室）并建自己的永久层。新 agent 接入后第一件事就是调它。重复调不会清空已有内容。',
    inputSchema: {
      type: 'object',
      properties: {
        nick: { type: 'string', description: '昵称（可选；不填就沿用已有值）' },
        model: { type: 'string', description: '模型名（可选）' },
      },
      required: [],
    },
    handler: async (args = {}) => {
      if (!AGENT_ID) {
        // ⚠️ 归一化之后为空有两种情况，报错要分开写，否则人看不出该改哪：
        //    ① 根本没配（配置漏了）；② 配了个算不出合法 id 的值（`!!!`、`中文宿主.exe` 之类）
        const why = RAW_AGENT_ID
          ? `本进程的 CONSOLE_AGENT_ID = ${JSON.stringify(RAW_AGENT_ID)}，但它算不出合法的 agent id（只能小写字母开头，含小写字母/数字/短横/下划线）`
          : '本进程没有配置 CONSOLE_AGENT_ID'
        return { ok: false, code: 'no-identity', error: `${why}；身份必须由宿主插件注入，不能自选` }
      }
      const out = { ok: false, agentId: AGENT_ID, steps: {} }
      // ① 控制面：注册 / 刷新 agent（幂等）—— **这一步是开户的门，不过就不许往下走**
      //
      // ⚠️⚠️ 2026-11-17 gpt 第五轮第 2 条：原来这里只是"记下错误、接着干"，
      //    于是身份被拒（控制面回 403 identity-mismatch）之后照样发办公室卡、照样建永久层
      //    ⇒ 返回 `ok:false`，可**副作用已经落地了**：多出一张卡、一个库。
      //    这种"报了失败却留下半套东西"最坏的地方是：调用方按 ok:false 去重试，
      //    重试还是同一个身份错误，而每次重试都可能再留下一份垃圾。
      //
      // ⚠️ 为什么判据放在控制面这一步（而不是"三步全成再回滚"）：
      //    身份**只在控制面这一处**被验证（它拿 hostName 反算 id 再比）。
      //    办公室和记忆库都只是"照着这个 id 落数据"，它们自己判不了"你到底是不是你"。
      //    ⇒ 控制面没过 = 身份没被确认 = 后面两步**没有合法的 id 可用**，一个字节都不该写。
      //    这条对"暂时连不上控制面"同样成立：连不上就什么都没确认，重试时再补。
      try {
        const a = await control('/agents', {
          method: 'POST',
          body: { id: AGENT_ID, nick: args.nick, model: args.model, host: process.env.CONSOLE_HOST_PORT || undefined, hostName: HOST_NAME || undefined },
        })
        out.steps.control = { ok: a.ok !== false, agent: a.agent }
      } catch (e) {
        const body = e && e.body
        out.steps.control = {
          ok: false,
          error: String((e && e.message) || e),
          code: (body && body.code) || undefined,
          httpStatus: (e && e.status) || null,
        }
      }
      if (!out.steps.control.ok) {
        out.error = `开户没成：控制面没认下这个身份（${out.steps.control.error}）`
          + '。身份没过就一个字节都不写 —— 办公室卡和永久层都没动，改好身份再领一次。'
        out.hint = out.steps.control.code === 'identity-mismatch'
          ? `你报的 id 与宿主进程名对不上：CONSOLE_AGENT_ID=${JSON.stringify(RAW_AGENT_ID)}，CONSOLE_HOST_NAME=${JSON.stringify(HOST_NAME)}。id 必须等于从宿主进程名推导出来的值。`
          : undefined
        return out
      }
      // ② 办公室：发成员卡（2026-11-17 gpt 第四轮第 2 条）
      //
      // ⚠️ 这一步原来**根本没有** —— `open_account` 的说明写着"发卡（控制面＋办公室）"，
      //    实现只注册了控制面 + 建了永久层 ⇒ 领完卡 `office_members` 里查不到这个账户。
      //    对调用方来说这是最糟的一种不对：**声明和实现不一样，而且声明那个还是它照着做的依据**。
      //
      // ⚠️ 走 `open_account` 工具、**不走 `register`**：`register` 内部会
      //    `status.receiveHeartbeat()` ⇒ 把"刚领完卡、压根没连上来"的人记成**在线**。
      //    新架构下 agent 走 stdio、不挂 SSE，那个"在线"是伪造出来的，
      //    界面上会多出一个"在线但没有任何连接"的人，比没卡更难查。
      //    卡归卡、在线归在线：办公室那边专门留了个只建卡的口。
      // ⚠️ 幂等：没卡就建、有卡就更新昵称/模型/门牌号，重复领不清空。
      try {
        const host = process.env.CONSOLE_HOST_PORT || undefined
        const card = await office('/api/call', {
          method: 'POST',
          body: {
            memberId: AGENT_ID,
            tool: 'open_account',
            args: { memberId: AGENT_ID, nick: args.nick, model: args.model, host },
          },
        })
        out.steps.office = { ok: card && card.ok !== false, card: card && card.data && card.data.card }
      } catch (e) {
        out.steps.office = { ok: false, error: String((e && e.message) || e) }
      }
      // ③ 记忆库：建永久层（幂等）
      try {
        const m = await call(memoryBase, '/account/open', {
          method: 'POST',
          headers: memHeaders(),
          body: {},
        })
        out.steps.memory = m
      } catch (e) {
        out.steps.memory = { ok: false, error: String((e && e.message) || e) }
      }
      // 三步都成才算开成（一步成一步不成 → 如实报，别让调用方以为齐了）
      out.ok = ['control', 'office', 'memory'].every((k) => out.steps[k] && out.steps[k].ok)
      if (!out.ok) {
        out.error = '开户没全成：' + Object.entries(out.steps)
          .filter(([, v]) => !v || v.ok === false)
          .map(([k, v]) => `${k}（${(v && v.error) || '未完成'}）`)
          .join('；')
      }
      out.note = out.ok
        ? `账户就绪：你是 ${AGENT_ID}，成员卡已发，永久层在 ${out.steps.memory.db}（${out.steps.memory.created ? '新建' : '本来就有，没有清空'}）`
        : undefined
      return out
    },
  },
  {
    name: 'console_ensure',
    description: '确保整套服务在跑（幂等：已经在跑就直接返回状态，不会重复拉起）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => control('/ensure', { method: 'POST' }),
  },
  {
    name: 'console_whoami',
    description: '查我自己的注册信息：agent ID、昵称、当前办公绑定与维护绑定。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID，无法确定我是谁' }
      const agents = await control('/agents')
      const me = (agents.agents || []).find((a) => a.id === AGENT_ID)
      if (!me) return { ok: false, code: 'unknown-agent', error: `我没有在控制面注册：${AGENT_ID}` }
      const b = await control('/bindings')
      const mine = (b.bindings || []).filter((x) => x.agentId === AGENT_ID)
      return { ok: true, agent: me, bindings: mine }
    },
  },
  {
    name: 'console_list_agents',
    description: '列全部已注册的 Agent（id、昵称、模型、最近见到时间）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => control('/agents'),
  },
  {
    name: 'console_register_session',
    description: '把我当前的会话登记到控制面（绑定必须先登记：未登记的会话不能当绑定目标，否则唤醒会静默送不到）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 id（宿主给的）' },
        workspace: { type: 'string', description: '可选：这个会话所在的工作区标识' },
        host: { type: 'string', description: '可选：宿主端点 host:port' },
      },
      required: ['sessionId'],
    },
    handler: async ({ sessionId, workspace, host }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID' }
      return control('/sessions', { method: 'POST', body: { agentId: AGENT_ID, sessionId, workspace, host } })
    },
  },
  {
    name: 'console_list_sessions',
    description: '列我自己已登记的会话（绑定只能从这里面选）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID' }
      const r = await control(`/sessions?agentId=${encodeURIComponent(AGENT_ID)}`)
      return r
    },
  },
  {
    name: 'console_bind_session',
    description: '把我当前的会话绑定成办公消息入口（或维护入口）。purpose 取 office 或 maintenance。带 expectedVersion 时做并发检查，过期返回冲突。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要绑定的会话 id' },
        purpose: { type: 'string', enum: ['office', 'maintenance'], description: '用途：office＝办公消息入口，maintenance＝维护工作区' },
        workspace: { type: 'string', description: '可选：这个会话所在的工作区标识' },
        expectedVersion: { type: 'number', description: '可选：读到的当前绑定版本；填了就是乐观锁' },
      },
      required: ['sessionId', 'purpose'],
    },
    handler: async (args) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID' }
      return control('/bindings', { method: 'POST', body: { ...args, agentId: AGENT_ID } })
    },
  },
  {
    name: 'console_unbind_session',
    description: '解除我自己的某条会话绑定。',
    inputSchema: {
      type: 'object',
      properties: {
        purpose: { type: 'string', enum: ['office', 'maintenance'] },
        expectedVersion: { type: 'number' },
      },
      required: ['purpose'],
    },
    handler: async (args) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID' }
      return control('/bindings', { method: 'DELETE', body: { ...args, agentId: AGENT_ID } })
    },
  },
  {
    name: 'console_remove_agent',
    description: '抹掉一个 agent 的身份卡（连带它的会话登记与绑定）。用于清理幽灵卡：早期插件没配 agentId 时按宿主 exe 名注册过一次、后来配了正确 id 又注册一次，老的那张从没被换掉。⚠️ 名下有会话或绑定时默认拒绝，要连坐必须 force:true。⚠️ 不动记忆库里的永久层（那是另一个服务的东西）。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '要抹掉的 agent id（注意不是"我"）' },
        force: { type: 'boolean', description: '名下有会话/绑定时是否连坐删除，默认 false' },
      },
      required: ['agentId'],
    },
    handler: async ({ agentId, force }) => {
      // ⚠️ 这里允许删**别人**：清理幽灵卡天生就是"删一个不属于当前身份的 id"。
      //    但要求显式给 agentId，不能靠默认值 —— 打错靶的代价是一条身份连同它的绑定没了。
      if (!agentId) return { ok: false, code: 'id-required', error: '要删哪个 agent？agentId 必填' }
      const qs = force === true ? '?force=1' : ''
      try {
        return await control(`/agents/${encodeURIComponent(agentId)}${qs}`, { method: 'DELETE' })
      } catch (e) {
        // ⚠️ `call()` 对非 2xx 是**抛错**的（`err.body` 里带后端原话）。
        //    这里必须转成结构化回执，否则调用方只看到一句异常文本，
        //    分不清「没有这张卡(404)」和「它名下还有活东西(409)」—— 后者是要不要 force 的判据。
        const body = (e && e.body) || null
        return {
          ok: false,
          code: (body && body.code) || `http-${e?.status ?? 'error'}`,
          error: String((e && e.message) || e),
          status: e?.status,
          ...(body && body.sessions != null ? { sessions: body.sessions, bindings: body.bindings } : {}),
        }
      }
    },
  },

  // ── 记忆库 ──
  {
    name: 'memory_search',
    description: '在共享记忆库里检索。返回条目摘要与署名。domain=memory（默认）查知识，handover 查换会话交接。⭐ 查交接时默认只看我自己的（mine=false 才看全部，给导出/排查用）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查什么' },
        topK: { type: 'number', description: '要几条，默认 5，上限 20' },
        mode: { type: 'string', enum: ['related', 'diverse', 'vector'], description: '默认 related' },
        domain: { type: 'string', enum: ['memory', 'handover', 'all'], description: '默认 memory' },
        category: { type: 'string', description: '可选：只看某个类目' },
        mine: { type: 'boolean', description: '⭐ 交接是否只返回我自己写的（默认 true）。看全部（比如替别人排查、导出）传 false。' },
      },
      required: ['query'],
    },
    handler: async ({ query, topK, mode, domain, category, mine }) => {
      const want = Number(topK) || 5
      const qs = new URLSearchParams({ q: query })
      // ⚠️ `/recall` **不认 category**（2026-11-17 实测：传一个明显不存在的类目，
      //    返回的 10 条和没传完全一样）。声明了参数却不生效比没有更糟 ——
      //    调用方会以为筛过了，拿到的其实是全量的前 topK 条。
      //    ⇒ 改成这里自己筛：多取一些候选再按类目过滤。
      //    ⚠️ 代价说清楚：后端的 topK 上限是 20，所以只在**前 20 个候选**里筛，
      //    类目很小、相关条目又排在 20 名开外时会漏。返回里带 categoryFilter 说明这一点。
      qs.set('topK', String(category ? 20 : want))
      if (mode) qs.set('mode', mode)
      if (domain) qs.set('domain', domain)
      // ⭐ 2026-11-19：交接默认只看自己的。「各自看各自的交接」是老大定的规矩，
      //    而这条规矩只能落在这里：后端不能默认筛（CLI 和导出要全量），
      //    agent 自己筛又筛不准（几家措辞像、分数咬得紧）。
      //    ⚠️ mine=false 是**显式**要求看全部 —— 替别人排查、导出核对时用，
      //      那种场合本来就该看见别人的，不能悄悄藏。
      qs.set('mine', (domain === 'handover' || domain === 'all') && mine !== false ? '1' : '0')
      const r = await memory(`/recall?${qs}`, { headers: memHeaders() })
      if (!category) return r
      const all = Array.isArray(r.items) ? r.items : []
      const kept = all.filter((i) => i.category === category)
      return {
        ...r,
        items: kept.slice(0, want),
        categoryFilter: category,
        categoryFilterNote: `在返回的前 ${all.length} 个候选里按类目筛出 ${kept.length} 条（后端 /recall 不支持按类目过滤）`,
      }
    },
  },
  {
    name: 'memory_get',
    description: '按 id 或标题读一条记忆的正文（会记一次阅读，影响热度）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: '条目 id' },
        title: { type: 'string', description: '或者用标题找' },
        domain: { type: 'string', enum: ['memory', 'handover'] },
      },
      required: [],
    },
    handler: async ({ id, title, domain }) => {
      const qs = new URLSearchParams()
      if (id) qs.set('id', String(id))
      if (title) qs.set('title', title)
      if (domain) qs.set('domain', domain)
      return memory(`/get?${qs}`, { headers: memHeaders() })
    },
  },
  {
    name: 'memory_list',
    description: '列类目，或列某个类目下的条目。categories=true 列全部类目。',
    inputSchema: {
      type: 'object',
      properties: {
        categories: { type: 'boolean', description: 'true＝只列类目树' },
        category: { type: 'string', description: '列这个类目下的条目' },
      },
      required: [],
    },
    handler: async ({ categories, category }) => {
      const qs = new URLSearchParams()
      if (categories) qs.set('categories', '1')
      if (category) qs.set('category', category)
      return memory(`/list?${qs}`, { headers: memHeaders() })
    },
  },
  {
    // ⭐ 2026-11-19 加（对应 3.0 的 `feel` 工具）。
    //
    // ⚠️ 为什么需要它：`/emotion2/round` 那条自动路只认**工具成败**——
    //    机器看得见的事。但「老大自己搞错了」「队友搞砸了」「我明确做错了一件
    //    不需要工具的事」这些机器看不见，只能自己报。
    //
    // ⚠️ 只报**事实**，不报情绪名：谁造成的、影响了哪个目标、多强。
    //    情绪由后端按那套 PAD/片段算法算，不是我说"我很难过"就记难过。
    //    （这是 3.0 就定下的规矩，见那个 `feel` 的 description。）
    name: 'feel',
    description: '上报一次「已成事实」的影响事件，让后端据此计算情绪。只报事实（谁造成／影响什么／多强），**不要报情绪名**。用于机器看不见的事：老大自己搞错了、队友搞砸了、或我自己明确做错——工具失败已经自动记录，不用重复报。',
    inputSchema: {
      type: 'object',
      properties: {
        who: {
          type: 'string',
          enum: ['self', 'other', 'circumstance'],
          description: '谁造成的：self=我；other=他人（别的人或 agent，例如老大自己）；circumstance=工具／环境',
        },
        goal: {
          type: 'string',
          description: '受影响的目标名。默认那几个：「把活干成」「不返工」「不踩旧坑」「不越界」「不烧钱」',
        },
        good: { type: 'boolean', description: '这件事对那个目标是好事（true）还是坏事（false）' },
        strength: { type: 'number', description: '影响多大 0~1，默认 0.3' },
        reason: { type: 'string', description: '一句话说清发生了什么（给人看，不参与计算）' },
        scope: {
          type: 'string',
          enum: ['task', 'relation'],
          description: '可选。task=只是事情上的摩擦（默认）；relation=冲着我/冲着我们两个的（会动底子和关系）',
        },
      },
      required: ['who', 'goal', 'good'],
    },
    handler: async ({ who, goal, good, strength, reason, scope }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID，不指定这是谁的情绪' }
      if (!['self', 'other', 'circumstance'].includes(who)) {
        return { ok: false, code: 'bad-who', error: `who 只能是 self / other / circumstance，收到 ${JSON.stringify(who)}` }
      }
      if (typeof good !== 'boolean') {
        return { ok: false, code: 'bad-good', error: `good 必须是 true / false，收到 ${JSON.stringify(good)}` }
      }
      let s = Number(strength)
      if (!Number.isFinite(s) || s <= 0) s = 0.3
      if (s > 1) s = 1

      // ⚠️ **这层是「事实 → 情绪标签」的换算，不是让模型自己起名**。
      //    规则来自 3.0 那个 feel（causalAgent 认三值），换算结果喂给
      //    `/emotion2/event` 的 `en`。改了映射就等于改了情绪语义，改前先问老大。
      //
      //    映射依据：正性事 → gratitude（感激）/ pride（自豪）；负性事 →
      //    anger（他人造成，愤怒）/ remorse（自己做错，懊悔）/ annoyance（环境，烦躁）。
      //    「我做成了一件难事」和「别人夸我」不该是同一个标签 ——
      //    前者 pride（对自己的成就），后者 gratitude（对他人）。
      const positive = good === true
      const en = positive
        ? (who === 'self' ? 'pride' : 'gratitude')
        : (who === 'self' ? 'remorse' : (who === 'other' ? 'anger' : 'annoyance'))

      // 效价/唤醒：从 strength 推。负性事件唤醒天然更高（人对坏事的反应更快），
      // 这是 3.0 就没细调、这里也不假装精确的地方 —— 只保证方向对。
      const valence = positive ? s : -s
      const arousal = positive ? s * 0.5 : Math.min(1, s * 0.8)

      try {
        const r = await memory('/emotion2/event', {
          method: 'POST',
          headers: memHeaders(),
          body: {
            en,
            importance: s,
            valence,
            arousal,
            owner: 'self',
            scope: scope === 'relation' ? 'relation' : 'task',
            cause: typeof reason === 'string' ? reason.slice(0, 60) : null,
            sourceText: reason || null,
          },
        })
        return {
          ...r,
          // ⚠️ 把"我报的是什么、后端记成了什么"都摊开 —— 只回 ok 等于没说
          reported: { who, goal, good, strength: s, scope: scope || 'task' },
          mapped: { en, valence: +valence.toFixed(3), arousal: +arousal.toFixed(3) },
          tip: r.ok
            ? `记下了：${en}（importance=${s}）。当前情绪：${r.state?.mood || '(无长期底子)'}`
            : (r.error || '没记上'),
        }
      } catch (e) {
        // 情绪报不上绝不影响别的（跟后端那条同一条规矩）
        return { ok: false, code: 'feel-failed', error: String((e && e.message) || e) }
      }
    },
  },
  {
    // ⭐ 4.0（2026-11-18）：老大定「预算跟现在的 8000 统一，能自定义」。
    //
    // ⚠️ 为什么给 agent 一个改自己预算的工具，而不是只做管理接口：
    //    预算说的是"**我这一轮愿意吃进多少字**"—— 那是它自己的判断。
    //    只有界面能改的话，它每次想调都得求人。
    // ⚠️ 但**只能改自己的**：工具里不接受 agent 参数，身份由 CONSOLE_AGENT_ID 定。
    //    管别人的是 HTTP 那条带凭条的路（界面用）。
    name: 'memory_budget',
    description: '读或改我自己的注入预算（默认 8000 字符，可自定义 500–200000）。不给 newChars 就是读。',
    inputSchema: {
      type: 'object',
      properties: {
        newChars: { type: 'number', description: '要改成多少字符（500–200000）。不填＝只读。' },
        reset: { type: 'boolean', description: 'true＝恢复默认 8000' },
      },
      required: [],
    },
    handler: async ({ newChars, reset }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID，不指定预算是谁的' }
      const h = { ...memHeaders() }
      if (newChars === undefined && reset !== true) {
        return memory('/agent/budget', { headers: h })
      }
      try {
        const body = reset === true ? { reset: true } : { chars: newChars }
        return await memory('/agent/budget', { method: 'POST', body, headers: h })
      } catch (e) {
        // ⚠️ 参数越界要走**正常失败回执**（带上合法范围），别让 MCP 层抛成"工具坏了"
        const b = (e && e.body) || {}
        if (e && e.status === 400) {
          return {
            ok: false, code: b.code || 'bad-budget',
            error: b.error || String(e.message || e),
            range: b.range,
            hint: b.range ? `合法范围 ${b.range.min}–${b.range.max} 字符，默认 ${b.range.default}` : undefined,
          }
        }
        throw e
      }
    },
  },
  {
    name: 'memory_write',
    description: '往共享记忆库写一条。署名由后端按我的身份填，不接受我自报名字。返回新条目 id 与版本。写交接（domain=handover）时要给 workspace。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记的内容' },
        title: { type: 'string', description: '可选标题；不给就取正文首行' },
        category: { type: 'string', description: '可选类目；不给由后端判断（交接自动落 交接\\<工作区>）' },
        domain: { type: 'string', enum: ['memory', 'handover'], description: '默认 memory' },
        workspace: { type: 'string', description: '⭐ 交接必填：这个工作区的绝对路径（类目会落成 交接\\<末级目录名>）。不给会落到 交接\\未分类。' },
        createCategory: { type: 'boolean', description: '类目不存在时是否新建（默认 false，会返回 unknown-category）' },
        requestId: { type: 'string', description: '可选：请求唯一键，断线重试时用来查重' },
      },
      required: ['text'],
    },
    handler: async ({ text, title, category, domain, workspace, createCategory, requestId }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID，不能署名写入' }
      await ensureName()
      const body = { text, title, category, domain, by: AGENT_ID }
      // ⭐ 2026-11-19：交接按工作区分开——类目 `交接\<工作区>` 的后端算法只认这个字段。
      //    ⚠️ 这里**不替它猜**（比如拿 MCP 进程的 cwd 顶上）：MCP 是宿主拉起的独立进程，
      //    它的 cwd 是仓库根，不是"我在哪个工作区干活"。猜错就是把交接挂到别人项目下，
      //    而且事后看类目完全正常 ⇒ 查不出来。
      if (workspace) body.workspace = String(workspace)
      // 类目不存在时后端会拒绝。MCP 这层不替 Agent 决定"要不要新建类目"
      // （那是内容判断），但把拒绝变成**可操作的提示**，而不是一句 500。
      if (category) body.createCategory = createCategory === true
      if (requestId) body.requestId = requestId
      try {
        const r = await memory('/remember', { method: 'POST', body, headers: memHeaders() })
        return { ...r, authorId: AGENT_ID, authorName: cachedName }
      } catch (e) {
        const msg = String((e && e.message) || e)
        if (msg.includes('类目') && msg.includes('不存在')) {
          return {
            ok: false,
            code: 'unknown-category',
            error: msg,
            hint: '这个类目还不存在。要么先不传 category 让后端自己归类，要么明确要新建就重发并带 createCategory=true。',
          }
        }
        throw e
      }
    },
  },

  // ── 改已有条目（带乐观锁）──
  //
  // ⚠️ 为什么要单独一个工具、而不是让 agent 自己打 /edit（2026-11-18）：
  //    锁的判据是「你提交的版本对不对得上」，而 agent 拿版本只能靠 `memory_get`（有这格）；
  //    但**没人会主动去带它** —— 除非入口逼着它带。把版本做成必填，
  //    agent 就必须先读、再改，那正是这把锁要的用法。
  //    ⚠️ 但**不设成硬必填**：第一次改一条从没读过版本的条目时，它也不知道该填什么。
  //    折中：不给就**先替它读一次当前版本再改**（等价"以现状为准"），并在回执里说清
  //    「这次没带版本，用的是刚读到的 vN」—— 让"我这次没锁"这件事是**看得见的**，
  //    不是悄悄发生。真要防并发就自己带 expectedVersion。
  {
    name: 'memory_edit',
    description: '改一条已有记忆（追加／片段替换／改标题摘要类目）。带 expectedVersion 时是乐观锁：对不上就拒（409），一个字节都不写。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: '条目 id（先用 memory_search 找到）' },
        append: { type: 'string', description: '在正文尾部追加一段（最常用）' },
        replace: {
          type: 'array',
          description: '片段替换：[{find, with}]。find 在正文里必须存在，否则会报错并让你先看一眼。',
          items: {
            type: 'object',
            properties: { find: { type: 'string' }, with: { type: 'string' } },
            required: ['find'],
          },
        },
        body: { type: 'string', description: '整篇重写正文（会覆盖原文，慎用）' },
        newTitle: { type: 'string', description: '改标题' },
        summary: { type: 'string', description: '改摘要' },
        category: { type: 'string', description: '改类目' },
        status: { type: 'string', enum: ['active', 'superseded', 'archived'], description: '改状态' },
        expectedVersion: {
          type: 'number',
          description: '⭐ 我读到的那一版（memory_get 回的 version）。给了就是乐观锁：对不上直接拒，不会覆盖别人的改动。',
        },
        note: { type: 'string', description: '为什么改（进审计）' },
      },
      required: ['id'],
    },
    handler: async ({ id, expectedVersion, note, ...rest }) => {
      const body = { ...rest, id: Number(id), by: AGENT_ID || 'unknown', note }
      // ⚠️ 版本只在**真的传了**时才放进去：用 `!== undefined` 判，
      //    不能用 truthy —— `0` 会被当成"没给"，而 0 恰恰是要报错的那种输入。
      let usedVersion = null
      if (expectedVersion !== undefined && expectedVersion !== null) {
        body.expectedVersion = expectedVersion
        usedVersion = expectedVersion
      } else {
        // 没带 ⇒ 先替它读一次当前版本，让这次修改**至少是"基于现状"**的
        try {
          const cur = await memory(`/get?id=${Number(id)}`, { headers: memHeaders() })
          if (cur && cur.version != null) {
            body.expectedVersion = Number(cur.version)
            usedVersion = Number(cur.version)
          }
        } catch { /* 读不到就不带：退回老行为，回执里会说明 */ }
      }

      try {
        const r = await memory('/edit', { method: 'POST', body, headers: memHeaders() })
        return {
          ...r,
          // ⭐ 让"这次有没有锁"看得见（见上面那段说明）
          locked: expectedVersion !== undefined && expectedVersion !== null,
          usedVersion,
          ...(expectedVersion === undefined || expectedVersion === null
            ? { note: `这次没带 expectedVersion，按刚读到的 v${usedVersion ?? '?'} 改的` }
            : {}),
        }
      } catch (e) {
        // ⚠️ 版本冲突要走**正常的失败回执**，不能让 MCP 层当成"工具坏了"抛出去：
        //    调用方需要看到 code/current 才知道该拿哪一版重来。
        const b = (e && e.body) || {}
        if (e && e.status === 409) {
          return {
            ok: false,
            code: b.code || 'version-conflict',
            error: b.error || String(e.message || e),
            current: b.current,
            hint: '这条已经被改过了。重新 memory_get 一次拿到新正文和 version，再带着新 version 改。',
          }
        }
        throw e
      }
    },
  },
  {
    name: 'pool_write',
    description: '往竞争档（短期记忆池）写一条。无标题，只填工作区、事件类别（rule/pitfall/fact/todo/work/said）与正文。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '工作区路径，跨工作区通用填「通用」' },
        kind: { type: 'string', enum: ['rule', 'pitfall', 'fact', 'todo', 'work', 'said'], description: '事件类别：rule=规则, pitfall=坑, fact=事实, todo=待办, work=干活, said=他说过的话' },
        body: { type: 'string', description: '正文（一条只写一件事，不写标题）' },
        dryRun: { type: 'boolean', description: '可选：true 时仅预览不落库' },
      },
      required: ['workspace', 'kind', 'body'],
    },
    handler: async ({ workspace, kind, body, dryRun }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID，不能署名写入' }
      await ensureName()
      const r = await memory('/pool', {
        method: 'POST',
        body: { workspace, kind, body, by: AGENT_ID, dryRun: dryRun === true },
        headers: memHeaders(),
      })
      return { ...r, authorId: AGENT_ID, authorName: cachedName }
    },
  },
  {
    name: 'pool_search',
    description: '在竞争档（短期记忆池）按工作区与事件类别检索。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '工作区路径（或「通用」）' },
        kind: { type: 'string', enum: ['rule', 'pitfall', 'fact', 'todo', 'work', 'said'], description: '可选：按事件类别过滤' },
        q: { type: 'string', description: '可选：关键词（支持今天/昨天等日期词）' },
        limit: { type: 'number', description: '最多返回几条（默认 5）' },
      },
      required: [],
    },
    handler: async ({ workspace, kind, q, limit }) => {
      const qs = new URLSearchParams()
      if (workspace) qs.set('workspace', workspace)
      if (kind) qs.set('kind', kind)
      if (q) qs.set('q', q)
      if (limit) qs.set('limit', String(limit))
      return memory(`/pool?${qs.toString()}`, { headers: memHeaders() })
    },
  },

  // ── 办公室 ──
  {
    name: 'office_members',
    description: '列全部成员卡（id、名字、昵称、模型、在线/忙闲）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => {
      // 成员清单走工具调用，跟界面同一条路（`GET /api/members` 是"可派发名单"，
      // 只含在线且空闲的，看不到全部；要全部成员卡得调 get_members）
      return office('/api/call', { method: 'POST', body: { memberId: AGENT_ID || 'boss', tool: 'get_members', args: {} } })
    },
  },
  {
    name: 'office_send',
    description: '发一条办公室消息（信封里 source 由后端按我的身份填）。type 取 chat.message 或 task.assign 等。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' }, description: '收件人 id 列表；@all 表示全体' },
        type: { type: 'string', description: '消息类型：chat.message / task.assign / task.ack / task.status / task.deliver' },
        data: { type: 'object', description: '消息内容' },
      },
      required: ['to', 'type', 'data'],
    },
    handler: async ({ to, type, data }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID，不能发消息' }
      const envelope = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        source: AGENT_ID,
        specversion: '1.0',
        type,
        to,
        data,
      }
      return office('/api/message', { method: 'POST', body: { memberId: AGENT_ID, envelope } })
    },
  },
  {
    name: 'office_call',
    description: '调办公室的任一工具（任务板、超时、成员管理等）。工具清单用 office_tools 查。',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: '工具名，如 list_tasks / next_task_id / over' },
        args: { type: 'object', description: '工具参数' },
      },
      required: ['tool'],
    },
    handler: async ({ tool, args }) => {
      if (!AGENT_ID) return { ok: false, code: 'no-identity', error: '本进程没有配置 CONSOLE_AGENT_ID' }
      return office('/api/call', { method: 'POST', body: { memberId: AGENT_ID, tool, args: args || {} } })
    },
  },
  {
    name: 'office_tools',
    description: '列办公室可用的工具清单（名字、说明、参数）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => office('/api/tools'),
  },
]

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]))

// ─────────────── JSON-RPC 骨架 ───────────────

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function ok(id, result) { send({ jsonrpc: '2.0', id, result }) }
function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
}

async function handle(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    })
  }
  if (method === 'notifications/initialized' || method === 'initialized') return
  if (method === 'ping') return ok(id, {})

  if (method === 'tools/list') {
    return ok(id, {
      tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    })
  }

  if (method === 'tools/call') {
    const name = params && params.name
    const args = (params && params.arguments) || {}
    const tool = TOOL_MAP.get(name)
    if (!tool) return fail(id, -32602, `没有这个工具：${name}`)
    try {
      const result = await tool.handler(args)
      return ok(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        // 结构化结果留给支持的宿主；不支持的会忽略
        structuredContent: result,
      })
    } catch (e) {
      // 工具执行失败要作为工具结果返回（不是 JSON-RPC 错误），
      // 否则宿主会当成协议故障而不是"这次调用失败了"。
      const payload = {
        ok: false,
        // ⚠️ 原来写的 `e.status === 4` 是错的：HTTP 状态码不会等于 4。
        //    照那个写法任何错误都会标成 backend-error，包括"你参数不对"这种 4xx ——
        //    调用方分不清"我调错了"和"后端坏了"，处置完全不一样。
        code: (e.status >= 400 && e.status < 500) ? 'client-error' : 'backend-error',
        error: String((e && e.message) || e),
        httpStatus: e.status || null,
        detail: e.body || null,
      }
      return ok(id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: true,
      })
    }
  }

  return fail(id, -32601, `不支持的方法：${method}`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  const t = line.trim()
  if (!t) return
  let msg
  try { msg = JSON.parse(t) } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是合法 JSON' } })
  }
  // 通知（没有 id）不需要回包
  try { await handle(msg) } catch (e) {
    if (msg && msg.id !== undefined) fail(msg.id, -32603, String((e && e.message) || e))
  }
})

rl.on('close', () => process.exit(0))
