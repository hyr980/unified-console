// 进程探测：判断「这个端口上跑的是不是我们要的那个服务」。
//
// ⚠️ 为什么要判身份，不能只看端口通不通：
//   3.0 的老事故是 pidfile 里记的 pid 不是后端的 pid（netstat 把 19391 报在
//   「the coding assistant」名下，实际是插件 spawn 的 node 子进程）。
//   4.0 起同一台机器上会同时有生产实例和开发实例、还有旧版残留，
//   端口号对得上**不等于**对面是我们要的那份 —— 必须让对面自报家门。
//
// 判据只有一条：GET /health 能回 JSON、且 service 字段等于预期值。
// 回 404 / 405 / 别的 service ⇒ 打错靶，不是"服务坏了"。

/** 连一个端口（判服务在不在别用 Get-NetTCPConnection，直接连） */
export async function probePort(port, timeoutMs = 800) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!r.ok) return { up: true, ok: false, httpStatus: r.status, error: `HTTP ${r.status}` }
    const body = await r.json().catch(() => null)
    return { up: true, ok: true, body }
  } catch (e) {
    const msg = String((e && e.message) || e)
    // 连不上 ⇒ 端口没人听；超时也归这一档（本机回环，800ms 够）
    return { up: false, ok: false, error: msg }
  }
}

/**
 * 认领一个服务。
 * @returns {{state:'ready'|'foreign'|'down', detail:string, body?:object}}
 *   ready   对面是我们要的那个服务
 *   foreign 端口有人听，但自报家门不对（旧实例／别的程序）
 *   down    没人听
 */
export async function identify(port, expectService, timeoutMs = 800) {
  const p = await probePort(port, timeoutMs)
  if (!p.up) return { state: 'down', detail: p.error || '连接失败' }
  if (!p.ok) return { state: 'foreign', detail: `有响应但不是健康接口（${p.error}）` }
  const svc = p.body && p.body.service
  if (svc !== expectService) {
    return { state: 'foreign', detail: `自报 ${String(svc)}，预期 ${expectService}`, body: p.body }
  }
  return { state: 'ready', detail: 'ok', body: p.body }
}

/** 等某个条件成立，返回是否成立（自己不睡整轮，短轮询） */
export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const r = await fn()
    if (r) return r
    if (Date.now() > deadline) return null
    await new Promise((res) => setTimeout(res, intervalMs))
  }
}
