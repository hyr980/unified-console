// 工具表的设计判据（2026-11-20）
//
// 压的是「前部一次定死、新东西往后加」这条，因为前面两版都做错了：
//   v1 全量注入      ：25 个工具每轮都驮着（开场就背用不到的）
//   v2 按域装载      ：`tools_load` 换 `tools/list` ⇒ **换的是请求前部的 `tools`**
//                     ⇒ 整个前缀缓存失效。实测两次各重付 ~256K token。
//                     要 992 次请求才回本 ⇒ 一次会话永远不划算。3.0 栽过同一个错（知识库 #299）。
//   v3 当前          ：前部固定 12 个；目录内容走**工具返回**（消息流末尾）⇒ 不破缓存。
//
// 本套钉五件事：
//   A. 前部是固定的一组，且**调目录前后完全一致**（这是"不破缓存"的可执行判据）
//   B. 没有 `tools_load`（那个"换前部"的开关）
//   C. 目录工具在常驻里（否则模型看不见还有哪些工具）
//   D. 目录里的工具**按名字直接调得通**（不是藏起来了）
//   E. 前部不含大件（office_send_image / memory_edit / feel 这些该在目录里）
//
// ⚠️ 不需要后端在跑：只用 tools/list 与 console_catalog（纯本地）。
//    只有 D 组要 office 后端，那组失败单独报、不影响其余。

import { spawn } from 'node:child_process'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MCP = join(REPO, 'control', 'mcp.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const out = []
function rec(name, ok, detail) {
  out.push({ name, ok })
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`)
}

const m = spawn(process.execPath, [MCP], {
  cwd: REPO,
  stdio: ['pipe', 'pipe', 'ignore'],
  env: {
    ...process.env,
    CONSOLE_AGENT_ID: 'fish',
    CONSOLE_PORT: '19395',
    OFFICE_PORT: '8787',
    MEM3_PORT: '19391',
    BILI_PORT: '19394',
    CONSOLE_DATA_ROOT: join(REPO, 'data'),
  },
})
let buf = ''
const w = new Map()
m.stdout.on('data', (d) => {
  buf += d.toString()
  const ls = buf.split('\n')
  buf = ls.pop() || ''
  for (const l of ls) {
    if (!l.trim()) continue
    try {
      const j = JSON.parse(l)
      if (j.id && w.has(j.id)) { w.get(j.id)(j); w.delete(j.id) }
    } catch { /* 非 JSON */ }
  }
})
let seq = 0
const rpc = (method, params) => new Promise((res) => {
  const id = ++seq
  w.set(id, res)
  m.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  setTimeout(() => { if (w.has(id)) { w.delete(id); res(null) } }, 12000)
})
const call = (name, args = {}) => rpc('tools/call', { name, arguments: args })
const bodyOf = (r) => { try { return JSON.parse(r.result.content[0].text) } catch { return null } }

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  m.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await sleep(400)

  const before = ((await rpc('tools/list', {}))?.result?.tools) || []
  const names = before.map((t) => t.name)

  // ── A. 前部固定 ──
  rec('A-a 前部有工具（不是空的）', before.length > 0, `${before.length} 个`)

  // 调三次目录（不同域），每次之后前部必须一字不差
  const snaps = [JSON.stringify(before)]
  for (const g of [undefined, 'office', 'memory', 'bili']) {
    await call('console_catalog', g ? { group: g } : {})
    const after = ((await rpc('tools/list', {}))?.result?.tools) || []
    snaps.push(JSON.stringify(after))
  }
  const allSame = snaps.every((s) => s === snaps[0])
  rec('⭐⭐ A-b 调目录前后，前部**一字不差**（这就是"不破缓存"的可执行判据）',
    allSame, allSame ? '四次快照完全相同' : '❌ 有变化 —— 那就是又会重付前缀')

  rec('A-c 前部顺序稳定（同一串字节，利于前缀命中）',
    JSON.stringify(names) === JSON.stringify(
      ((await rpc('tools/list', {}))?.result?.tools || []).map((t) => t.name)),
    names.slice(0, 4).join(', ') + ' …')

  // ── B. 没有 tools_load ──
  const tl = await call('tools_load', { group: 'office' })
  rec('⭐⭐ B-a `tools_load` 已删（它是"换前部"的开关，就是破缓存的根源）',
    Boolean(tl?.error || tl?.result?.isError), tl?.error ? 'unknown tool' : '')
  rec('B-b 源码里不再有可用的 tools_load 实现（`const LOADER_TOOL`）',
    !/const LOADER_TOOL\s*=/.test(readFileSync(MCP, 'utf8')), '')

  // ── C. 目录工具在常驻里 ──
  rec('⭐ C-a `console_catalog` 在常驻里（不在的话模型看不见还有哪些工具）',
    names.includes('console_catalog'), `前部=${JSON.stringify(names)}`)

  // ── D. 目录里的工具直接调得通 ──
  {
    const cat = bodyOf(await call('console_catalog', { group: 'office' }))
    rec('D-a office 目录能列出来', Array.isArray(cat?.tools) && cat.tools.length > 0,
      cat?.tools?.map((t) => t.name).join(', ') || '（空）')
    const dir = await call('office_members')
    const okDirect = dir?.result && !dir?.result?.isError
    // ⚠️ 需要办公室后端；后端不在时这一条不判红，只记一句（避免把"后端没起"当成"设计错了"）
    rec('D-b 目录里的 office_members 按名字直接调得通', Boolean(okDirect),
      okDirect ? '通的' : '失败（若办公室后端没起，这属环境而非设计问题）')
  }

  // ── E. 前部不含大件 ──
  {
    const heavy = ['office_send_image', 'memory_edit', 'feel', 'pool_write', 'office_send', 'office_members']
    const leaking = heavy.filter((n) => names.includes(n))
    rec('⭐ E-a 大件不在前部（office_send_image 840 / memory_edit 953 / feel 756 应走目录）',
      leaking.length === 0, leaking.length ? `❌ 常驻里混进了 ${leaking.join(',')}` : '都在目录里')
    const chars = JSON.stringify(before).length
    rec('E-b 前部总量在预算内（≤ 5000 字符；实测 12 个约 3965）', chars <= 5000, `${chars} 字符`)
  }
} catch (e) {
  rec('本套跑完', false, String(e?.message || e))
} finally {
  try { m.kill() } catch { /* ignore */ }
  await sleep(300)
}

const pass = out.filter((x) => x.ok).length
console.log(`\n===== ${pass} 通过 / ${out.length - pass} 失败 / 共 ${out.length} =====`)
process.exit(pass === out.length ? 0 : 1)
