/**
 * @dsh/console-host —— 统一控制台接入插件（Host 侧）
 *
 * 三件事：触发启动 / 上报会话 / 接收唤醒。
 * ⚠️ **不碰后端进程**：不 spawn、不 kill、不探 pid。后端生死只归托管进程，
 *    这样才可能做到「关 Agent 不影响服务」。
 *
 * 依据：`D:\统一控制台\办公室与记忆库-4.0架构方案.md` §2 组件与启动、§7 统一 MCP 与 HTTP 推送。
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
// 探活要答 sha256(id + "/" + nonce)，算式必须与办公室那边一字不差（`接入\01` §2.4）
import crypto from 'node:crypto'
// 身份正本：id 从宿主进程名推导（2026-11-17 老大定，见该文件头）
import { currentHostName, normalizeAgentId } from '../../../shared/identity.mjs'

export const name = 'console-host'

/** 硬依赖只有一个：工具注册表。其余服务用可选方式取（拿不到就降级，不挡宿主启动）。 */
export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  /**
   * 我是谁 —— **由宿主进程名推导，不可手填**（2026-11-17 老大定）。
   * ⚠️ 留空才对：填了就变成"配置里写死一个名字"，换宿主照旧自称那个名字，
   *    正是三份名单打不通的根源。真要覆盖，只给测试用（`agentId` 显式给值时）。
   * 推导规则见 `shared/identity.mjs`：`the coding assistant.exe` ⇒ `the-coding-assistant`
   */
  agentId: '',
  nick: '大肥鱼',
  model: 'deepseek-v4.1-flash',
  /** 控制面地址。开发实例改成 http://127.0.0.1:29395 */
  consoleUrl: 'http://127.0.0.1:19395',
  /**
   * 反向端点端口 —— 这就是"门牌号"。
   * ⚠️ 必须**固定**：控制面记着上次报的门牌号，重启后端口变了它就推不到
   *    （办公室那边为此专门写过一条注释，2026-10-14 从 19388 改到 19390 就是被占）。
   *    占用了会退回随机端口，那一次门牌号会变，日志里会说明。
   */
  port: 19397,
  /** 打开 Agent 是否触发整套服务启动 */
  autoEnsure: true,
  /**
   * ⭐ 托管没跑时，是否由本插件把它拉起来。
   * ⚠️ 默认开：架构 §2 第 1 条要求「入口可启动独立托管进程」。
   *    关掉它的话，托管必须由别处（桌面壳／手工）先起好，插件只做 /ensure。
   */
  autoStartSupervisor: true,
  /** 启动请求的重试次数（后端冷启动要几秒） */
  ensureRetries: 3,
  /** 幂等去重的窗口：记最近多少个已处理的唤醒事件 id */
  dedupeSize: 200,
  verbose: false,
}

/** 从宿主的执行上下文里取会话 id（只认字符串，绝不把会话对象递出去）。 */
function sessionIdOf(exec) {
  try {
    const a = exec && exec.agent
    if (!a) return null
    const s = a.session
    if (typeof s === 'string') return s.slice(0, 128)
    if (s && typeof s.id === 'string' && s.id) return s.id.slice(0, 128)
    if (typeof a.id === 'string' && a.id) return a.id.slice(0, 128)
    return null
  } catch {
    return null
  }
}

export function apply(ctx, rawConfig) {
  const cfg = { ...DEFAULTS, ...(rawConfig || {}) }
  const base = String(cfg.consoleUrl).replace(/\/+$/, '')

  // ⭐ 身份从此由**宿主进程名**推导（2026-11-17 老大定）：
  //    配置里显式给了 agentId ⇒ 那是测试/特殊场合，照用；
  //    没给 ⇒ 取 `process.execPath` 的文件名（就是宿主 exe，AI 改不了）。
  // ⚠️ 推导不出来是**硬错误**，不猜默认值 —— 猜出来的身份比没有更糟
  //    （三份名单各自猜一个，就回到分裂状态）。
  const hostName = currentHostName()
  const derivedId = normalizeAgentId(hostName)
  /**
   * 报给后端的"宿主进程名" —— 它和 agentId 是一对：后端用同一套规则从它算 id，再跟 agentId 比。
   *
   * ⚠️ 只有**推导出来的 id 与当前身份一致**时才报（2026-11-17 实撞）：
   *    验收脚本把插件跑在 `node` 进程里（不是宿主里），那时 execPath 是 `node.exe`
   *    ⇒ 推导出 `node`，跟脚本显式给的 `new-xxx` 对不上 ⇒ 身份校验把请求全拒了。
   *    那种场合**本来就不是"某个宿主里的 agent"**，报一个假宿主名只会制造冲突。
   *    ⇒ 口径：推导得出来且与身份一致 ⇒ 报（这是证明"我确实在这个宿主里"的凭据）；
   *             对不上（测试/脚本/降级）⇒ **不报**，让后端按"没有宿主凭据"处理。
   *    ⚠️ 不报**不等于**放行冒充：后端那边"没有 hostName"这条只用于非宿主调用，
   *       真 agent 一定跑在宿主里、一定报得出来。
   */
  cfg.hostName = (derivedId && derivedId === normalizeAgentId(cfg.agentId)) ? hostName : ''
  if (!cfg.agentId) {
    if (!derivedId) {
      console.error('[console-host] 拿不到宿主进程名 ⇒ 定不了身份，插件不启动（宁可不起，也别用假身份接入）')
      return () => {}
    }
    cfg.agentId = derivedId
  }
  /** 这一轮有没有"宿主凭据"（能向控制面证明自己在哪个宿主里） */
  cfg.hasHostProof = !!cfg.hostName

  const say = (...a) => { if (cfg.verbose) console.log('[console-host]', ...a) }
  const warn = (...a) => console.warn('[console-host]', ...a)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  say('身份：', cfg.agentId, `（宿主 ${cfg.hostName}）`)

  /** 插件侧状态（面板／诊断用） */
  const st = {
    /** 控制面报回来的实例号；空＝还没连上 */
    instanceId: '',
    /** 两路后端状态 */
    services: {},
    /** 本插件的门牌号 */
    hostPort: '',
    /** 最近一次 ensure 的结果 */
    ensureOk: null,
    ensureError: '',
    /** 最近一次上报成功的会话 id */
    sessionId: '',
    /** 唤醒计数 */
    wakes: 0,
    steers: 0,
    /** 已处理过的事件 id（幂等去重） */
    seen: new Set(),
    seenOrder: [],
    /** 正在叫的事件 id（并发去重：`seen` 只能挡"已叫完"，挡不住"正叫到一半"） */
    inflight: new Set(),
    /** 端点是否起来了 */
    listening: false,
    stopped: false,
    /** 最近一次真叫醒落到哪个会话（诊断用） */
    lastWake: null,
  }

  // ─────────────── 控制面调用 ───────────────

  async function call(pathname, { method = 'GET', body, timeoutMs = 8000 } = {}) {
    const r = await fetch(base + pathname, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await r.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = { raw: text } }
    return { status: r.status, ok: r.ok, data }
  }

  /**
   * 确保整套服务在跑。
   * ⚠️ 失败**不抛**：这条链路任何一环坏掉都只记一笔然后放行 ——
   *    让用户先能说话，而不是"服务没起来 ⇒ 插件报错 ⇒ 宿主起不来"。
   *
   * ⚠️⚠️ 2026-11-17 修（原来这里只调 /ensure，**没有进程负责把托管拉起来**）：
   *    托管是个常驻进程，它自己不会凭空出现。原来只有 HTTP 调用 ⇒ 托管没跑时
   *    这条路一路失败，而且失败信息是"连不上"，看起来像网络问题。
   *    架构 §2 第 1 条写的是「入口可启动独立托管进程」—— 这一步现在补上：
   *    探不到托管就 detached 起一个（判据与 tools/dev.mjs 共用 shared/ensure.mjs）。
   */
  async function ensureRunning(why) {
    if (cfg.enabled === false || cfg.autoEnsure === false) return
    for (let i = 1; i <= cfg.ensureRetries; i += 1) {
      try {
        // ① 先探再起（已在跑时不能再 spawn，见 shared/ensure.mjs 文件头第①条）
        let alive = null
        try {
          const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1200) })
          if (r.ok) {
            const b = await r.json()
            if (b && b.service === 'console-supervisor') alive = b
          }
        } catch { /* 没起 */ }

        if (!alive && cfg.autoStartSupervisor !== false) {
          const started = await startSupervisor()
          if (!started.ok) {
            st.ensureOk = false
            st.ensureError = started.error || '起不来'
            warn('拉起托管失败（不影响对话）：', st.ensureError)
            if (i < cfg.ensureRetries) await sleep(1500 * i)
            continue
          }
        }

        const r = await call('/ensure', { method: 'POST', timeoutMs: 40000 })
        if (r.ok && r.data) {
          st.instanceId = r.data.instanceId || ''
          st.services = r.data.services || {}
          st.ensureOk = r.data.allReady === true
          st.ensureError = st.ensureOk ? '' : '两路未全就绪'
          say('ensure', why, '→', st.instanceId, st.ensureOk ? 'ready' : 'not-ready')
          // 没全就绪不算失败到底：可能另一路还在起，交给上层显示即可
          if (st.ensureOk) return
        } else {
          st.ensureOk = false
          st.ensureError = `HTTP ${r.status}`
        }
      } catch (e) {
        st.ensureOk = false
        st.ensureError = String((e && e.message) || e)
      }
      if (i < cfg.ensureRetries) await sleep(1500 * i)
    }
    warn('ensure 未成功（不影响对话）：', st.ensureError)
  }

  /**
   * detached 起一个托管进程。
   * ⚠️ 三条都不能省（实测出处见 shared/ensure.mjs 文件头）：
   *    先探再起、detached、stdout 落文件不接管道。
   */
  async function startSupervisor() {
    try {
      const { ensureSupervisor } = await import('../../../shared/ensure.mjs')
      const r = await ensureSupervisor({ timeoutMs: 40000 })
      if (r.ok) say('托管已就绪', r.instanceId, r.started ? '(本轮新起)' : '(原本就在跑)')
      return r
    } catch (e) {
      return { ok: false, error: `拉起器加载失败：${String((e && e.message) || e)}` }
    }
  }

  /** 上报「我现在这个会话」。顺带注册 agent（首次接入不用先单独注册一遍）。 */
  async function reportSession(sessionId, why) {
    if (!sessionId) return null
    if (st.sessionId === sessionId) return null      // 同一个会话不重复报
    try {
      const r = await call('/sessions', {
        method: 'POST',
        body: {
          agentId: cfg.agentId,
          sessionId,
          nick: cfg.nick,
          model: cfg.model,
          host: st.hostPort,
          // ⭐ 宿主进程名：控制面用**同一套规则**从它再算一遍 id，跟上面的 agentId 比。
          //    这一格 AI 改不了（取自 process.execPath），所以它能证明"我确实在那个宿主里"。
          hostName: cfg.hostName,
        },
      })
      if (r.ok && r.data && r.data.ok) {
        st.sessionId = sessionId
        say('会话已上报', sessionId, `(${why})`)
        return r.data.session
      }
      warn('上报会话失败：', r.status, JSON.stringify(r.data).slice(0, 160))
    } catch (e) {
      warn('上报会话失败（不影响工具调用）：', String((e && e.message) || e))
    }
    return null
  }

  // ─────────────── 反向端点（门牌号）───────────────

  /**
   * 唤醒该送到哪个会话 —— **问控制面要最新绑定**，不用"最后上报的那个"。
   *
   * ⚠️ 为什么不能用自己的 `st.sessionId`（2026-11-17 gpt 验收第 3 条）：
   *    那个值是**最后一次工具调用的会话**，跟"办公事件该投给谁"是两个概念。
   *    实测：绑定是 `bound-office`，最后上报的是 `last-used-other-session`，
   *    结果叫醒了后者 —— 用户改绑之后消息仍然敲到旧窗口，而且看不出是错的。
   *    架构 §7 写的是「办公消息仍先落账，随后按**最新有效的办公绑定**唤醒」，
   *    ⇒ 正本是控制面的 `bindings.json`，所以每次都现问，不缓存。
   *
   * @returns {Promise<{sessionId:string, version:number}|null>}
   */
  async function resolveTarget(purpose) {
    const want = String(purpose || 'office')
    try {
      const r = await call('/bindings', { timeoutMs: 4000 })
      const list = (r.data && r.data.bindings) || []
      const b = list.find((x) => x && x.agentId === cfg.agentId && x.purpose === want)
      if (b && b.sessionId) return { sessionId: String(b.sessionId), version: Number(b.version) || 0 }
    } catch (e) {
      warn('问控制面要绑定失败（不影响对话）：', String((e && e.message) || e))
    }
    return null
  }

  /**
   * 叫醒一个会话。
   *
   * 寻址顺序（照架构 §7）：
   *   ① 控制面的**当前绑定** —— 唯一正本；
   *   ② 没绑定时 **不叫**（回 ok:false ＋ 说清原因），**不回落到"最后上报的会话"**：
   *      那种回落在改绑后就是敲错窗口，而且看着像成功。
   *
   * ⚠️ 第二个参数 `signal` **必须传**：契约里它是位置参数 `prompt(request, signal)`，
   *    不传宿主内部 `signal.throwIfAborted()` 会抛错 ⇒ 叫醒整个失败。
   */
  async function wake(why, opts = {}) {
    const sc = ctx.get('sessionController')
    if (!sc || typeof sc.prompt !== 'function') {
      warn('拿不到 sessionController，叫不醒')
      return { ok: false, reason: 'no-session-controller' }
    }
    const target = await resolveTarget(opts.purpose)
    if (!target) {
      warn('没有有效绑定 ⇒ 没人可叫；事件在账本里，等绑定后自己来读')
      return { ok: false, reason: 'no-binding' }
    }
    // 推来的请求带了"它以为的"目标/版本 ⇒ **对一下**：对不上说明中途改过绑，
    // 这次照样投**当前**绑定（旧目标保持安静），并在日志里留一行差异。
    if (opts.expectSessionId && opts.expectSessionId !== target.sessionId) {
      warn(`请求指向 ${opts.expectSessionId}，当前绑定已是 ${target.sessionId}（改绑途中，按最新绑定投递）`)
    }
    try {
      await sc.prompt({
        requestId: `console-wake-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId: target.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: String(why) }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, AbortSignal.timeout(15000))
      st.wakes += 1
      st.lastWake = { sessionId: target.sessionId, version: target.version, at: new Date().toISOString() }
      return { ok: true, sessionId: target.sessionId, version: target.version }
    } catch (e) {
      warn('叫醒失败：', String((e && e.message) || e))
      return { ok: false, reason: `wake-error: ${String((e && e.message) || e)}` }
    }
  }

  async function steer(text) {
    const sc = ctx.get('sessionController')
    if (!sc || typeof sc.prompt !== 'function') return { ok: false, reason: 'no-session-controller' }
    const target = await resolveTarget('office')
    if (!target) return { ok: false, reason: 'no-binding' }
    try {
      await sc.prompt({
        requestId: `console-steer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId: target.sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: String(text) }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, AbortSignal.timeout(15000))
      st.steers += 1
      return { ok: true, sessionId: target.sessionId }
    } catch (e) {
      return { ok: false, reason: String((e && e.message) || e) }
    }
  }

  function rememberEvent(id) {
    if (!id) return true                 // 没带 id 的不去重（宁可多叫一次也别漏）
    if (st.seen.has(id)) return false
    st.seen.add(id)
    st.seenOrder.push(id)
    while (st.seenOrder.length > cfg.dedupeSize) {
      const old = st.seenOrder.shift()
      st.seen.delete(old)
    }
    return true
  }

  /**
   * 处理一次唤醒（两个端点前缀共用这一段）。
   *
   * ⚠️⚠️ 去重必须同时满足两条，缺一条就是 gpt 抓到的那个坑：
   *
   *  ① **先叫、后记**（第一轮第 4 条）：原来先 `rememberEvent(id)` 再 `wake()`，
   *     叫醒失败时 id 已经进了集合 ⇒ 对方重试直接回 `{ok:true, duplicate:true}`，
   *     看着像成功、实际一次没叫。失败必须能被重试。
   *
   *  ② **在途也要挡住**（第二轮第 3 条）：只做 ① 的话，同一个 eventId 并发来两次，
   *     两次都能通过 `seen` 检查（都还没记），然后各自 `await wake()`
   *     ⇒ **叫醒两次**。gpt 实测：`prompt` 里加 150ms 延迟，两次 `prompt`、两个成功回执。
   *     只靠"检查 seen"挡不住并发，因为检查和写入之间隔着 await。
   *     ⇒ 用一个**在途集合**：进门先占位，占到了才叫；叫完按结果决定转进 `seen` 还是释放。
   *       占位是**同步**的（没 await），所以并发第二个必然看到它。
   *
   * ⚠️ 失败时**释放**占位而不是留着：这一轮失败的通知要能被对方重试（第 ①条）。
   */
  async function handleWake(body, opts = {}) {
    const eventId = body.eventId ? String(body.eventId) : ''
    // ① 已经叫醒过 ⇒ 直接回重复（这次不再叫）。**这一档才能回 ok:true**
    if (eventId && st.seen.has(eventId)) return { ok: true, duplicate: true }
    // ② 正在叫（另一个请求已经占位）⇒ **不能回 ok:true**（2026-11-17 gpt 第三轮第 2 条）
    //
    //    ⚠️⚠️ 原来这里回的是 `{ok:true, duplicate:true, inflight:true}`，
    //    办公室把它记成 `delivered[].wake=true` + 防重表里记"这个目标叫过"。
    //    而它**根本不知道**在途那一次成没成 —— 实测：第一个 `prompt` 等 250ms 后抛错，
    //    第二个回执却是"成功" ⇒ 办公室以为叫过了，宿主恢复后重发被
    //    「这个目标已经叫醒过」挡掉，**这条唤醒彻底丢掉**。
    //
    //    ⇒ 在途的正确答复是 **ok:false**（"这次没有替你叫，去重试"）：
    //      办公室会记成 `silent`（该叫、这次没叫成），重发时照样会再推一次。
    //      如果第一个最后成功了，它自己会把事件记进 `seen`，后来的重复会被第 ① 档挡住 ——
    //      两个请求的结论因此**都对**。
    if (eventId && st.inflight.has(eventId)) {
      return { ok: false, reason: 'inflight', inflight: true }
    }
    // ③ 占位（同步，中间没有 await ⇒ 并发第二个一定看得见）
    if (eventId) st.inflight.add(eventId)
    try {
      const why = String(body.text || body.why || (body.reason === 'called-online' ? '老大在办公室叫你上线，进来自己上线' : '有事情需要你看一眼'))
      const r = await wake(why, {
        purpose: opts.purpose || 'office',
        expectSessionId: body.sessionId ? String(body.sessionId) : '',
        expectVersion: body.bindingVersion != null ? Number(body.bindingVersion) : undefined,
      })
      if (r.ok) rememberEvent(eventId)     // 只有真叫醒了才转进 seen
      return r
    } finally {
      // 成功：已经进 seen（再留着 inflight 没意义）；失败：释放，让重试能进来
      if (eventId) st.inflight.delete(eventId)
    }
  }

  async function readBody(req, limit = 64 * 1024) {
    let n = 0
    const chunks = []
    for await (const c of req) {
      n += c.length
      if (n > limit) throw new Error('body too large')
      chunks.push(c)
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  }

  function jsonRes(res, code, obj) {
    const b = Buffer.from(JSON.stringify(obj), 'utf8')
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length })
    res.end(b)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: '只收 POST' })
    let body = {}
    try { body = await readBody(req) } catch (e) { return jsonRes(res, 400, { ok: false, error: String(e.message || e) }) }

    // 只认发给我这个 agent 的推送：别人的唤醒送到这儿是配置错了，不是我要处理的
    const who = String(body.agentId || body.memberId || '')
    if (who && who !== cfg.agentId) {
      return jsonRes(res, 200, { ok: false, error: `推来的 agent 与本插件不符（${who}）` })
    }

    switch (url.pathname) {
      // ⚠️⚠️ 两套前缀都得认（2026-11-17 gpt 验收第 2 条）：
      //    办公室写死的推送路径是 `/dsh-office/wake`（`backend/office/bridge.js` 的
      //    `PLUGIN_WAKE_PATH`），而本插件原来只认 `/console/wake` ⇒ 真链路上每个推送
      //    都回 404，插件一次都没被叫过 —— 但办公室回执却记着"唤醒成功"，两边都看不出错。
      //    `/dsh-office/*` 是既有规范（接入\01 §2.4）的名字，不能改办公室那边；
      //    `/console/*` 是本插件自己起的名字。**两个都收**，谁在推都能接住。
      case '/console/wake':
      case '/dsh-office/wake': {
        // ⚠️ 去重全在 `handleWake` 里做（含在途集合）—— 这里再判一次 `seen`
        //    只能挡"已叫完"，挡不住并发（gpt 第二轮第 3 条就是这么来的）。
        const r = await handleWake(body)
        return jsonRes(res, 200, { ok: r.ok, wakes: st.wakes, sessionId: r.sessionId, duplicate: r.duplicate, error: r.ok ? undefined : r.reason })
      }
      case '/console/steer':
      case '/dsh-office/interrupt': {
        if (body.eventId && st.seen.has(String(body.eventId))) {
          return jsonRes(res, 200, { ok: true, duplicate: true })
        }
        const r = await steer(String(body.text || '时间到了，请停'))
        if (r.ok) rememberEvent(body.eventId)
        return jsonRes(res, 200, { ok: r.ok, steers: st.steers, error: r.ok ? undefined : r.reason })
      }
      // 「叫它上线」：办公室只要求把它叫醒，上线由 AI 自己做（`接入\01` §2.1 第三种情况）
      case '/dsh-office/online': {
        const r = await handleWake({ text: '老大在办公室叫你上线，进来自己上线。' })
        return jsonRes(res, 200, { ok: r.ok, boundSessionId: r.sessionId || null, error: r.ok ? undefined : r.reason })
      }
      // 探活：答 sha256(id + "/" + nonce) 的小写十六进制（算式与办公室必须一致）
      case '/dsh-office/challenge': {
        const answer = crypto.createHash('sha256').update(`${cfg.agentId}/${String(body.nonce || '')}`, 'utf8').digest('hex')
        return jsonRes(res, 200, { ok: true, answer })
      }
      // 连接／断开：第一层那条常驻连接归办公室管，本插件不挂流 —— 如实说不支持，
      // 不要假装成功（假装成功会让界面显示"已连接"，实际一条线都没有）。
      case '/dsh-office/connect': {
        return jsonRes(res, 200, { ok: false, error: '本插件不维护常驻连接：连／断请走控制面（/console/*）' })
      }
      case '/console/status': {
        return jsonRes(res, 200, { ok: true, state: snapshot() })
      }
      default:
        return jsonRes(res, 404, { ok: false, error: `没有这个端点：${url.pathname}` })
    }
  })

  function snapshot() {
    return {
      agentId: cfg.agentId,
      nick: cfg.nick,
      model: cfg.model,
      consoleUrl: base,
      instanceId: st.instanceId,
      services: st.services,
      hostPort: st.hostPort,
      listening: st.listening,
      ensureOk: st.ensureOk,
      ensureError: st.ensureError,
      sessionId: st.sessionId,
      wakes: st.wakes,
      steers: st.steers,
      /** 最近一次真叫醒落到哪个会话（诊断用：能一眼看出"叫的是谁"） */
      lastWake: st.lastWake || null,
    }
  }

  // ─────────────── 工具 ───────────────

  /** 手工造工具定义（零宿主 import）：形状照 ToolsService.register 的校验要求。 */
  function registerTools() {
    const regs = []
    const add = (def) => {
      try { regs.push(ctx.tools.register(def)) } catch (e) { warn('注册工具失败：', e.message) }
    }

    add({
      name: 'console_status',
      description: '查整套服务状态：托管实例、办公室与记忆库两路是否就绪、我自己的会话与绑定。',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) { return [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
      },
      async execute(_args, exec) {
        // 顺带把会话补报一次：工具调用时才拿得到会话 id
        const sid = sessionIdOf(exec)
        if (sid) await reportSession(sid, 'console_status')
        try {
          const r = await call('/status')
          return { ok: r.ok, plugin: snapshot(), console: r.data }
        } catch (e) {
          return { ok: false, error: `连不上控制面 ${base}：${String((e && e.message) || e)}` }
        }
      },
    })

    add({
      name: 'console_ensure',
      description: '确保整套服务在跑（幂等）。已在跑就直接回状态，不会重复拉起。',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) { return [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
      },
      async execute() {
        await ensureRunning('manual')
        return { ok: st.ensureOk === true, instanceId: st.instanceId, services: st.services, error: st.ensureError || undefined }
      },
    })

    add({
      name: 'console_bind_current',
      description: '把「我现在这个会话」绑成办公消息入口（或维护入口）。这是三条入口里的“宿主插件”那一条，写的是同一份后端记录。',
      parameters: {
        type: 'object',
        properties: {
          purpose: { type: 'string', enum: ['office', 'maintenance'], description: '默认 office' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) { return [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
      },
      async execute(args, exec) {
        const sid = sessionIdOf(exec)
        if (!sid) return { ok: false, error: '拿不到当前会话 id，绑不了' }
        await reportSession(sid, 'bind')
        const purpose = String((args && args.purpose) || 'office')
        try {
          // ⚠️ **必须带 expectedVersion**（2026-11-17 gpt 验收的交付检查）：
          //    后端只在"收到了版本"时才比（`shared/store.mjs` 的 `setBinding`），
          //    不带就等于关掉乐观锁 —— 两个入口（插件／MCP／界面）并发改绑时，
          //    后写的静默覆盖先写的，谁都不会收到冲突。
          //    做法：先读当前那条的版本，再带着它提交；读不到就不带（第一次绑定本来没版本）。
          let expectedVersion
          try {
            const cur = await call('/bindings', { timeoutMs: 4000 })
            const list = (cur.data && cur.data.bindings) || []
            const b = list.find((x) => x && x.agentId === cfg.agentId && x.purpose === purpose)
            if (b && typeof b.version === 'number') expectedVersion = b.version
          } catch { /* 读不到就让后端按"新建/无锁"处理，至少不会更糟 */ }
          const body = { agentId: cfg.agentId, purpose, sessionId: sid, host: st.hostPort, hostName: cfg.hostName }
          if (expectedVersion !== undefined) body.expectedVersion = expectedVersion
          const r = await call('/bindings', { method: 'POST', body })
          if (r.status === 409) {
            // 冲突要**说清楚现在是谁**，否则用户只看到"失败"，不知道下一步怎么办
            const cur = (r.data && r.data.current) || null
            return {
              ok: false,
              conflict: true,
              error: `绑定已被改过（版本冲突）：现在是 ${cur ? cur.sessionId : '未知'}（v${cur ? cur.version : '?'}）。重新执行一次即可覆盖。`,
              current: cur,
            }
          }
          return { ok: r.ok && r.data && r.data.ok !== false, binding: r.data && r.data.binding, error: r.ok ? undefined : JSON.stringify(r.data).slice(0, 200) }
        } catch (e) {
          return { ok: false, error: `连不上控制面：${String((e && e.message) || e)}` }
        }
      },
    })

    return regs
  }

  // ─────────────── 装配 ───────────────

  const register = () => {
    // ① 起反向端点（门牌号）。
    // ⚠️ 起服务不 await —— apply 是不是异步、宿主等不等它，没有先例可循，不赌：
    //    丢给 Promise，awaiter 内部自己等。
    // ⚠️ 降级路径**换的是整个 server 对象**，不能只换监听：原来那版拿到 error 后
    //    又用 `server.listeners('request')[0]` 复制一份新 server，结果原 server 一直挂在
    //    error 状态没关，对外引用的还是它（实测：降级后端点还能应答，但 st.server
    //    和实际监听的不是同一个对象，关不掉）。
    const ready = new Promise((resolve) => {
      const requested = Number(cfg.port) || 0
      const onError = (e) => {
        if (e.code !== 'EADDRINUSE' || requested === 0) {
          warn(`反向端点起不来：${e.code || e.message}`)
          resolve()
          return
        }
        // 端口被占 ⇒ 退回随机端口。门牌号会变，控制面需要重新登记（日志里说清楚）。
        warn(`反向端点 ${requested} 起不来（${e.code}），退回随机端口 —— 门牌号这次会变`)
        const fallback = http.createServer(server.listeners('request')[0])
        fallback.once('error', (e2) => { warn('随机端口也起不来：', e2.message); resolve() })
        fallback.listen(0, '127.0.0.1', () => {
          st.server = fallback
          st.hostPort = `127.0.0.1:${fallback.address().port}`
          st.listening = true
          try { server.close() } catch { /* 没在监听 */ }
          resolve()
        })
      }
      server.once('error', onError)
      server.listen(requested, '127.0.0.1', () => {
        st.server = server
        st.hostPort = `127.0.0.1:${server.address().port}`
        st.listening = true
        resolve()
      })
    })

    const disposers = []

    // ② 触发启动 + 自报身份（一次）。不 await 进主流程，失败只记日志。
    const boot = (async () => {
      await ready
      if (st.stopped) return
      await ensureRunning('open-agent')
      // 把自己注册进去（此时会话还不知道，只有身份）
      if (st.instanceId) {
        try {
          await call('/agents', {
            method: 'POST',
            body: { id: cfg.agentId, nick: cfg.nick, model: cfg.model, host: st.hostPort, hostName: cfg.hostName },
          })
        } catch { /* 控制面没起来：下次工具调用再补 */ }
      }
    })()
    boot.catch((e) => warn('启动流程失败（不影响对话）：', String((e && e.message) || e)))

    // ③ 工具
    for (const d of registerTools()) {
      if (typeof d === 'function') disposers.push(d)
    }

    // ④ 会话上报：挂在第一次工具调用上（apply 时根本不知道用户要开哪个会话）
    const offPre = ctx.on('tools/pre-execute', async (exec) => {
      const sid = sessionIdOf(exec)
      if (!sid) return
      // 不等（不挡工具执行）
      reportSession(sid, 'tool-call').catch(() => {})
    })
    if (typeof offPre === 'function') disposers.push(offPre)

    return () => {
      st.stopped = true
      for (const d of disposers) { try { if (typeof d === 'function') d() } catch { /* 已释放 */ } }
      // ⚠️ 关的是 st.server（正常路径＝原 server，降级路径＝随机端口的那个）
      try { if (st.server) st.server.close() } catch { /* 已关 */ }
      try { server.close() } catch { /* 未在监听 */ }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => register(), 'console-host.register()')
  } else {
    register()
  }

  // 面板用：把状态挂到 ctx 上（界面要的话能取）
  try { ctx.set && ctx.set('consoleHost', { status: snapshot }) } catch { /* 老宿主没有 set */ }
}

/** 供外部（诊断脚本）直接跑，不经过宿主。 */
export { sessionIdOf }
