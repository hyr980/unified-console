// 子进程监护壳：替托管进程看着一个后端。
//
// ⚠️ 它解决的具体问题（对应架构 §2 第 4 条）：
//   托管进程异常死掉时，Windows 上**子进程不会跟着死**（默认 detached 语义），
//   两个后端会变成孤儿继续占着端口，下一次启动就会撞端口。
//   架构里写的是用 Job Object 兜底 —— Node 没有原生 Job Object 绑定，
//   引 one 个原生模块就等于给整个后端加一个编译依赖，不值得。
//   ⇒ 改成等效做法：壳自己盯托管进程的**实例号**。
//     托管进程每次启动生成一个新的 instanceId，挂在 /health 上；
//     壳每 3 秒对一次，连续 10 次对不上（或连不上）就判断"托管没了"，
//     杀掉自己的后端并退出。30 秒的宽限是为了扛住托管重启期间的短暂不可达。
//
// ⚠️ 代价（说清楚）：这不是真正的事务性绑定。托管被强杀时，后端的退出会晚
//   最少 30 秒；反过来如果托管一直在跑但网络栈卡住（本机回环基本不会），
//   壳可能误判。两种偏差都朝"多活一会儿"，不会朝"误杀活着的服务"。

import { spawn } from 'node:child_process'
import { PORTS, HOST, backendEnv, BACKEND } from '../shared/env.mjs'

const service = process.argv[2]
if (!service) {
  console.error('用法：node child.mjs <office|memory>')
  process.exit(2)
}

const instanceId = process.env.CONSOLE_INSTANCE_ID || ''
const backend = BACKEND[service]
const env = { ...process.env, ...backendEnv(service) }
// 别把"壳"的身份漏给后端：后端只认自己的变量
delete env.CONSOLE_INSTANCE_ID
delete env.CONSOLE_ROLE

const t0 = Date.now()
const child = spawn(process.execPath, [backend], {
  cwd: backend.slice(0, backend.lastIndexOf('\\')),
  env,
  stdio: ['ignore', 'inherit', 'inherit'],
  windowsHide: true,
})

let childExited = false
child.on('exit', (code, signal) => {
  childExited = true
  process.stdout.write(`[child] ${service} 后端退出 code=${code} signal=${signal} 存活 ${Date.now() - t0}ms\n`)
  // 后端自己退了，壳没有存在的意义；退出码原样带给托管进程
  process.exit(code === null ? 1 : code)
})

// ── 盯托管进程 ────────────────────────────────────────
const POLL_MS = 3000
const MAX_MISSES = 10
let misses = 0
let stopped = false

async function checkSupervisor() {
  if (stopped) return
  try {
    const r = await fetch(`http://${HOST}:${PORTS.control}/health`, {
      signal: AbortSignal.timeout(1500),
    })
    const b = await r.json()
    const same = b && b.instanceId === instanceId
    if (same) { misses = 0; return }
    misses += 1
    process.stdout.write(`[child] 托管实例号不符（对面=${b && b.instanceId}，我=${instanceId}）${misses}/${MAX_MISSES}\n`)
  } catch (e) {
    misses += 1
    process.stdout.write(`[child] 联系不上托管（${String((e && e.message) || e)}）${misses}/${MAX_MISSES}\n`)
  }
  if (misses >= MAX_MISSES) {
    process.stdout.write(`[child] 托管已失联 ${MAX_MISSES} 次 ⇒ 收掉后端 ${service}\n`)
    stopped = true
    try { child.kill() } catch { /* 已经退了 */ }
    setTimeout(() => process.exit(0), 1500).unref()
  }
}

const timer = setInterval(checkSupervisor, POLL_MS)
timer.unref()

// 壳自己被要求退出（托管正常停止时发的）⇒ 连同后端一起走
process.on('SIGTERM', () => {
  stopped = true
  try { child.kill() } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 800).unref()
})
process.on('SIGINT', () => {
  stopped = true
  try { child.kill() } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 800).unref()
})

process.stdout.write(`[child] ${service} 已起 pid=${child.pid} instance=${instanceId}\n`)
