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

export const name = 'console-host'

/** 硬依赖只有一个：工具注册表。其余服务用可选方式取（拿不到就降级，不挡宿主启动）。 */
export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  /** 我是谁 —— 稳定 ID，昵称改了它不改（架构 §3）。 */
  agentId: 'fish',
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

  const say = (...a) => { if (cfg.verbose) console.log('[console-host]', ...a) }
  const warn = (...a) => console.warn('[console-host]', ...a)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
    /** 端点是否起来了 */
    listening: false,
    stopped: false,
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

  async function wake(why) {
    const sc = ctx.get('sessionController')
    if (!sc || typeof sc.prompt !== 'function') {
      warn('拿不到 sessionController，叫不醒')
      return false
    }
    if (!st.sessionId) {
      warn('还没上报过会话 ⇒ 没人可叫；事件在控制面，等它自己来读')
      return false
    }
    try {
      // ⚠️ 第二个参数 signal **必须传**：契约里它是位置参数 `prompt(request, signal)`，
      //    不传宿主内部 `signal.throwIfAborted()` 会抛错 ⇒ 叫醒整个失败。
      await sc.prompt({
        requestId: `console-wake-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId: st.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: String(why) }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, AbortSignal.timeout(15000))
      st.wakes += 1
      return true
    } catch (e) {
      warn('叫醒失败：', String((e && e.message) || e))
      return false
    }
  }

  async function steer(text) {
    const sc = ctx.get('sessionController')
    if (!sc || typeof sc.prompt !== 'function' || !st.sessionId) return false
    try {
      await sc.prompt({
        requestId: `console-steer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId: st.sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: String(text) }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, AbortSignal.timeout(15000))
      st.steers += 1
      return true
    } catch (e) {
      return false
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
      case '/console/wake': {
        if (!rememberEvent(body.eventId)) {
          return jsonRes(res, 200, { ok: true, duplicate: true })
        }
        const ok = await wake(String(body.text || '有事情需要你看一眼'))
        return jsonRes(res, 200, { ok, wakes: st.wakes })
      }
      case '/console/steer': {
        if (!rememberEvent(body.eventId)) {
          return jsonRes(res, 200, { ok: true, duplicate: true })
        }
        const ok = await steer(String(body.text || '时间到了，请停'))
        return jsonRes(res, 200, { ok, steers: st.steers })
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
          const r = await call('/bindings', {
            method: 'POST',
            body: { agentId: cfg.agentId, purpose, sessionId: sid, host: st.hostPort },
          })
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
            body: { id: cfg.agentId, nick: cfg.nick, model: cfg.model, host: st.hostPort },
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
