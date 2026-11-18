// 压两条单飞判据：注入预热、维护通知拉取。
//
// ⚠️ 为什么必须单独压（2026-11-18 GPT 评审第 2、3、4 条）：
//   这两处都是"同一个动作有多个入口，彼此不知道对方存在"：
//     · 注入预热：开机预热（无会话 id）＋ 首次工具调用预热（有会话 id），可能撞在一起
//     · 维护通知：开机、定时器、HTTP 端点 三个入口，可能同时触发
//   撞在一起的后果不是报错，是**悄悄多发一次请求 / 多投一遍通知**——
//   前者会让"后回来的覆盖先写的"，后者是维护工作区里同一件事出现两条。
//   这类 bug 只在真实并发下出现，手工点点不出来 ⇒ 必须用**计数型假后端**钉住。
//
// 跑法：node tools/test-plugin-singleflight.mjs（不需要真后端）

import http from 'node:http'
import net from 'node:net'
import { apply } from '../host/plugin/lib/index.js'

const out = []
function rec(name, ok, detail) { out.push({ name, ok }); console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`) }

// ─────────── 计数型假后端 ───────────
// 故意延迟回复：让"并发"真的重叠起来，否则单飞和不单飞看不出差别。
let injectHits = 0
let notifyHits = 0
let inflightPeak = 0
let inflightNow = 0

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }

  if (u.pathname === '/ensure') {
    return json({ ok: true, services: { memory: { port: PORT } } })
  }

  if (u.pathname === '/inject') {
    injectHits += 1
    inflightNow += 1
    inflightPeak = Math.max(inflightPeak, inflightNow)
    await new Promise((r) => setTimeout(r, 300))      // 足够长，保证并发窗口重叠
    inflightNow -= 1
    return json({ ok: true, text: '## 注入段\n- 一条测试规则' })
  }

  // ⚠️ 插件现在打的是 **claim**（POST，原子领取），不是 pending（GET，纯读）。
  //    这里两条都答，但只在 claim 上计数 —— 那才是"投递动作"的次数。
  if (u.pathname === '/tasks/notify/claim') {
    notifyHits += 1
    await new Promise((r) => setTimeout(r, 300))
    // 只给一条：单飞正确时它只会被投一次
    return json({ ok: true, claimed: [{ id: 1, task_id: 't-1', kind: 'ingest', total: 2, notify_token: 'nt-1' }] })
  }

  if (u.pathname === '/tasks/notify/pending') {
    return json({ ok: true, pending: [{ id: 1, task_id: 't-1', kind: 'ingest', total: 2 }] })
  }

  if (u.pathname.startsWith('/tasks/notify/')) return json({ ok: true })
  if (u.pathname === '/bindings') return json({ ok: true, bindings: [] })
  if (u.pathname === '/agents') return json({ ok: true })

  res.writeHead(404); res.end('{}')
})

const PORT = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))

/** 先抢一个空闲端口再让出来给插件用（它不接受 port:0 之后让我们查端口，只能这么办） */
const pluginPort = await new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => r(p))
  })
})

// ─────────── 假 ctx ───────────
const handlers = new Map()
const tools = []
const ctx = {
  get: (name) => {
    if (name === 'systemPrompt') {
      return {
        section: (def) => { handlers.set('__section', def); return () => {} },
        context: () => () => {},
      }
    }
    if (name === 'sessionController') {
      return { create: async () => ({ sessionId: 'maint-sess' }), prompt: async () => {} }
    }
    return undefined
  },
  tools: { register: (d) => { tools.push(d); return () => {} } },
  on: (evt, fn) => {
    if (!handlers.has(evt)) handlers.set(evt, [])
    handlers.get(evt).push(fn)
    return () => {}
  },
  set: () => {},
  effect: (fn) => fn(),
}

apply(ctx, {
  agentId: 'fish',
  consoleUrl: `http://127.0.0.1:${PORT}`,
  port: pluginPort,
  autoEnsure: false,
  autoStartSupervisor: false,
  maintenancePollMs: 0,                     // 别让定时器掺进来，只测手动并发
  maintenanceWorkspace: 'D:\\DSH-data\\维护区',
})

// 等开机预热（它会自己发一次 /inject）
await new Promise((r) => setTimeout(r, 1000))
const afterBoot = injectHits

// ─────────── ① 注入预热单飞 ───────────
{
  const fn = (handlers.get('tools/pre-execute') || [])[0]
  rec('①-0 挂上了 tools/pre-execute', typeof fn === 'function', '')

  const before = injectHits
  const exec = { agent: { session: { id: 'sess-A' } } }
  // 同一会话连打三次（模拟"一边组提示词一边跑工具"）
  await Promise.all([
    fn(exec, async () => ({ kind: 'allow' })),
    fn(exec, async () => ({ kind: 'allow' })),
    fn(exec, async () => ({ kind: 'allow' })),
  ])
  await new Promise((r) => setTimeout(r, 1000))

  const delta = injectHits - before
  rec('①-a 同一会话并发预热只发一次 /inject（单飞生效）', delta === 1, `实际 ${delta} 次`)
  rec('①-b 开机那份还在（boot 与 frozen 不互相覆盖）', afterBoot >= 1, `开机阶段 ${afterBoot} 次`)

  // 已冻结的会话再来一次：不该再发
  const b2 = injectHits
  await fn(exec, async () => ({ kind: 'allow' }))
  await new Promise((r) => setTimeout(r, 400))
  rec('①-c 已冻结的会话不再发请求（会话内不重算）', injectHits === b2, `又发了 ${injectHits - b2} 次`)

  // 不同会话：该发（各冻各的）
  const b3 = injectHits
  await fn({ agent: { session: { id: 'sess-B' } } }, async () => ({ kind: 'allow' }))
  await new Promise((r) => setTimeout(r, 1000))
  rec('①-d 新会话各冻各的（会再发一次）', injectHits === b3 + 1, `发了 ${injectHits - b3} 次`)
}

// ─────────── ② 维护通知单飞：HTTP 端点并发四次 ───────────
{
  const before = notifyHits
  // ⚠️ 这个端点**只收 POST**（GET 回 405，那是打错靶，不是功能坏了）
  const hit = () => fetch(`http://127.0.0.1:${pluginPort}/console/maintenance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'fish' }),
  }).then((r) => r.json()).catch(() => null)
  const rs = await Promise.all([hit(), hit(), hit(), hit()])
  await new Promise((r) => setTimeout(r, 1000))

  const delta = notifyHits - before
  rec('②-a 四个入口同时触发时 pending 只拉一次（单飞生效）', delta === 1, `实际 ${delta} 次`)
  rec('②-b 四个调用都拿到了结果（后来者共用同一个 Promise，不是空转）',
    rs.every((x) => x && typeof x.ok === 'boolean'), JSON.stringify(rs.map((x) => x && x.ok)))
}

// ─────────── ③ 并发峰值 ───────────
{
  rec('③-a /inject 的最大并发在途数不超过 1（真单飞）', inflightPeak <= 1, `峰值 ${inflightPeak}`)
}

const pass = out.filter((x) => x.ok).length
console.log(`\n===== ${pass} 通过 / ${out.length - pass} 失败 / 共 ${out.length} =====`)
server.close()
process.exit(pass === out.length ? 0 : 1)
