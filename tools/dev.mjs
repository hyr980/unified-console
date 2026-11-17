// 开发／验收实例的启动器。
//
// ⚠️ 它解决的具体问题：4.0 要同时跑「生产」和「开发」两套，
//   生产在 8787／19391 上有人用，开发实例必须换端口、换数据目录，一个都不能混。
//   混一次的后果很具体：开发测试往生产账本里写消息、往生产记忆库里写条目，
//   而这两个库都是"看起来正常"的 —— 事后分不出哪条是测试来的。
//
// ⇒ 这套参数**只在这里写一次**，别处不许再手拼：
//   端口 27887/29391/29395，数据根 <仓库>/.dev/data。
//
// 跑法：node tools/dev.mjs            后台起托管（默认）
//       node tools/dev.mjs --status   只查状态
//       node tools/dev.mjs --stop     停掉

import { spawn } from 'node:child_process'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEV_DATA = join(REPO, '.dev', 'data')

const ENV = {
  CONSOLE_DATA_ROOT: DEV_DATA,
  CONSOLE_PORT: '29395',
  OFFICE_PORT: '27887',
  MEM3_PORT: '29391',
}

const CONTROL = `http://127.0.0.1:${ENV.CONSOLE_PORT}`
const args = process.argv.slice(2)

async function status() {
  try {
    const r = await fetch(`${CONTROL}/status`, { signal: AbortSignal.timeout(2000) })
    return await r.json()
  } catch {
    return null
  }
}

if (args.includes('--status')) {
  const s = await status()
  if (!s) { console.log('托管没在跑'); process.exit(1) }
  console.log(JSON.stringify(s, null, 2))
  process.exit(s.allReady ? 0 : 2)
}

if (args.includes('--stop')) {
  try {
    const r = await fetch(`${CONTROL}/stop`, { method: 'POST', signal: AbortSignal.timeout(15000) })
    console.log(JSON.stringify(await r.json(), null, 2))
  } catch (e) {
    console.log('停止失败：' + String(e.message || e))
    process.exit(1)
  }
  process.exit(0)
}

// 已经在跑就直接报状态，不起第二份
// ⚠️ 但要区分「在跑」和「起来了但已显式停止」：显式停止后托管进程仍在监听
//    （它故意留着，好让客户端重连时拿到 stopped 状态，见架构 §2 第 4 条），
//    这时**应当走 /ensure 重新拉起**，而不是报一句"已在跑"就把人挡回去。
const existing = await status()
if (existing) {
  if (existing.allReady) {
    console.log(`已有开发实例在跑（${existing.instanceId}），不重复启动`)
    console.log(JSON.stringify(existing, null, 2))
    process.exit(0)
  }
  console.log(`已有托管实例（${existing.instanceId}）但未就绪，走 /ensure 重新拉起…`)
  const r = await fetch(`${CONTROL}/ensure`, { method: 'POST', signal: AbortSignal.timeout(40000) })
  const s = await r.json()
  console.log(s.allReady ? `已就绪 ${s.instanceId}` : `仍未就绪：${JSON.stringify(s.services)}`)
  process.exit(s.allReady ? 0 : 2)
}

const entry = join(REPO, 'supervisor', 'index.mjs')
if (!existsSync(entry)) { console.error('缺少 supervisor/index.mjs'); process.exit(1) }

// ⚠️ 必须用 detached + unref 起，否则这条命令结束时子进程被一起收掉
//    （本机实测过：pwsh 命令里起的常驻进程活不过那条命令）。
const child = spawn(process.execPath, [entry], {
  cwd: REPO,
  env: { ...process.env, ...ENV },
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
})
child.unref()

// 等它真就绪再放手，别让调用方以为"起了"但其实失败了
const deadline = Date.now() + 30000
for (;;) {
  await new Promise((r) => setTimeout(r, 400))
  const s = await status()
  if (s) {
    if (s.allReady) {
      console.log(`开发实例就绪 ${s.instanceId}`)
      console.log(`  控制面 http://127.0.0.1:${ENV.CONSOLE_PORT}`)
      console.log(`  办公室 http://127.0.0.1:${ENV.OFFICE_PORT}`)
      console.log(`  记忆库 http://127.0.0.1:${ENV.MEM3_PORT}`)
      console.log(`  数据 ${DEV_DATA}`)
      process.exit(0)
    }
  }
  if (Date.now() > deadline) {
    console.error('30 秒内未就绪：' + JSON.stringify(await status(), null, 2))
    process.exit(1)
  }
}
