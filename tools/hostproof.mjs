// 真实宿主联调环境：独立端口、独立数据根，不碰生产 8787／19391，也不碰开发 29395。
//
// ⚠️ 为什么单独一份（不用 tools/dev.mjs）：
//   dev.mjs 那套是**给我跑验收**的（.dev/data + 29395/27887/29391），
//   而真实宿主联调要的是"跟生产同构、但不占用生产端口"的一套 ——
//   桌面端、宿主插件、MCP 三方一起连，谁都不该去动 8787 和 3.0 的 19391。
//
// 跑法：
//   node tools/hostproof.mjs            起（幂等，已在跑就报状态）
//   node tools/hostproof.mjs --status   只查
//   node tools/hostproof.mjs --stop     停
//
// 端口：控制面 19396 / 记忆库 19398 / 办公室 19399 / 插件门牌号 19397
//   ⚠️ 办公室**不能**用 19397 —— 那是宿主插件反向端点的**默认值**（`host/plugin` 的
//      `DEFAULTS.port`），两者撞上会让插件起不来（EADDRINUSE）⇒ 门牌号没有、唤不醒。
//      留空 19397 给插件，办公室挪到 19399。
// 数据：.dev/hostproof/data（跟 dev 实例分开，互不污染）

import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DATA = join(REPO, '.dev', 'hostproof', 'data')

// ⚠️ 必须在 import shared/env.mjs 之前设好：那个模块在顶层就把 DATA_ROOT/PORTS 算完了，
//    之后再改 process.env 不会回头重算（原来 tools/dev.mjs 靠"先设再 import"绕开这一点）。
const ENV = {
  CONSOLE_DATA_ROOT: DATA,
  CONSOLE_PORT: '19396',
  OFFICE_PORT: '19399',
  MEM3_PORT: '19398',
  // ⚠️ 2026-11-20 加：B 站后端进了托管（第三路），hostproof 也得给它独立端口，
  //    否则它会去抢生产的 19394 ⇒ 两套实例有一路起不来。
  BILI_PORT: '19397',
}
for (const [k, v] of Object.entries(ENV)) process.env[k] = v

const { ensureSupervisor, fetchStatus } = await import('../shared/ensure.mjs')

const CONTROL = `http://127.0.0.1:${ENV.CONSOLE_PORT}`
const args = process.argv.slice(2)

if (args.includes('--status')) {
  const s = await fetchStatus()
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

const existing = await fetchStatus()
if (existing) {
  if (existing.allReady) {
    console.log(`已有联调实例在跑（${existing.instanceId}），不重复启动`)
    console.log(JSON.stringify(existing, null, 2))
    process.exit(0)
  }
  console.log(`已有托管（${existing.instanceId}）但未就绪，走 /ensure 重新拉起…`)
  const r = await fetch(`${CONTROL}/ensure`, { method: 'POST', signal: AbortSignal.timeout(60000) })
  const s = await r.json()
  console.log(s.allReady ? `已就绪 ${s.instanceId}` : `仍未就绪：${JSON.stringify(s.services)}`)
  process.exit(s.allReady ? 0 : 2)
}

const r = await ensureSupervisor({ timeoutMs: 60000 })
if (!r.ok) {
  console.error(`起不来：${r.error}`)
  process.exit(1)
}
const s = r.status || (await fetchStatus())
console.log(`${r.started ? '联调实例就绪' : '已有联调实例'} ${s.instanceId}`)
console.log(`  控制面 http://127.0.0.1:${ENV.CONSOLE_PORT}`)
console.log(`  办公室 http://127.0.0.1:${ENV.OFFICE_PORT}`)
console.log(`  记忆库 http://127.0.0.1:${ENV.MEM3_PORT}`)
console.log(`  数据 ${DATA}`)
process.exit(s.allReady ? 0 : 2)
