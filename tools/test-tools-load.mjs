// tools_load 的装载语义（2026-11-20）
//
// 压的是「装载到底改了什么」，因为原来工具的 description 在这件事上**说错了话**：
//   · 旧描述：「只有装进来的工具才调得到」
//   · 实测：`tools/call` 直接按名字调未装载的 office_members —— **调得到**
//   · 根因：`tools/call` 走全量 `TOOL_MAP`，装载只影响 `tools/list` 的输出
//     （这是**有意**的设计：装载是为了省上下文里的参数表，不是权限）
//
// 所以本套钉三件事：
//   A. 装载只改「工具表里有没有」，改了就要发通知（宿主靠它重拉）
//   B. ⭐ 未装载的工具**按名字直接调仍然可达** —— 这是现状，也是描述必须写对的原因
//   C. 描述里不许再出现「只有装进来的工具才调得到」那种说法（防止改回去）
//
// ⚠️ 不碰任何后端数据：只调只读工具（office_members / bili_ops 这种）。
// ⚠️ 需要控制面在后（office_members 要它），不在就判红 —— 不静默跳过。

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

const mcp = spawn(process.execPath, [MCP], {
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
const waiters = new Map()
mcp.stdout.on('data', (d) => {
  buf += d.toString()
  const lines = buf.split('\n')
  buf = lines.pop() || ''
  for (const l of lines) {
    if (!l.trim()) continue
    try {
      const m = JSON.parse(l)
      if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id) }
    } catch { /* 非 JSON */ }
  }
})
let seq = 300
const rpc = (method, params) => new Promise((res) => {
  const id = ++seq
  waiters.set(id, res)
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  setTimeout(() => { if (waiters.has(id)) { waiters.delete(id); res(null) } }, 15000)
})
const callTool = (name, args = {}) => rpc('tools/call', { name, arguments: args })
const bodyOf = (r) => { try { return JSON.parse(r.result.content[0].text) } catch { return null } }

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await sleep(400)

  const list0 = await rpc('tools/list', {})
  const names0 = (list0?.result?.tools || []).map((t) => t.name)

  // ── A. 装载只改工具表 ──
  rec('A-a 起点：未装载时工具表里没有 office_members', !names0.includes('office_members'),
    `工具=${JSON.stringify(names0)}`)

  const load = bodyOf(await callTool('tools_load', { group: 'office' }))
  rec('A-b 装载 office ⇒ changed=true（真的变了）', load?.changed === true, `changed=${load?.changed}`)
  rec('⭐ A-c 装载成功时**发了通知**（宿主靠 notifications/tools/list_changed 重拉）',
    load?.notified === true, `notified=${load?.notified}`)

  const list1 = await rpc('tools/list', {})
  const names1 = (list1?.result?.tools || []).map((t) => t.name)
  rec('A-d 装载后 office_members 出现了', names1.includes('office_members'), `${names1.length} 个`)

  const again = bodyOf(await callTool('tools_load', { group: 'office' }))
  rec('⭐ A-e 重复装载 ⇒ changed=false 且**不发通知**（每次发一次就打一次宿主的前缀缓存）',
    again?.changed === false && again?.notified === false,
    `changed=${again?.changed} notified=${again?.notified}`)

  const unload = bodyOf(await callTool('tools_load', { group: 'office', on: false }))
  const list2 = await rpc('tools/list', {})
  const names2 = (list2?.result?.tools || []).map((t) => t.name)
  rec('A-f 卸下后 office_members 从工具表消失', !names2.includes('office_members'),
    `changed=${unload?.changed} notified=${unload?.notified}`)

  // ── B. ⭐ 现状：未装载也能按名字调 ──
  //
  // ⚠️ 这一条**不是**在夸这个行为，是在把它钉住：
  //    只要它成立，`tools_load` 的描述就必须写成"省上下文"而不是"做权限"。
  //    哪天真的加了访问控制（未装载 ⇒ 调不到），这条会红 —— 那时**描述也要跟着改**。
  const direct = await callTool('office_members')
  const directOk = direct?.result && !direct?.result?.isError
  rec('⭐⭐ B-a 未装载的工具，按名字直接调**仍然可达**（这是现状：装载只管上下文，不是权限）',
    Boolean(directOk), directOk ? '调到了' : '调不到（若是有意加的访问控制，请同步改 tools_load 的描述与本条）')

  // ── C. 描述不许再写回错的话 ──
  {
    const src = readFileSync(MCP, 'utf8')
    // ⚠️ 只看**真正会发给宿主的那个字符串**，不看注释。
    //    `const LOADER_TOOL = {...}` 那一段里我把历史上那句错话留在注释里做说明，
    //    直接正则匹配会把它当成违规 —— 第一版就这么误报了两轮。
    //    ⇒ 先剥掉 `//` 行注释，再从剩下的内容里找 description 的拼接串。
    const region = (src.match(/const LOADER_TOOL = \{[\s\S]*?inputSchema:/) || [''])[0]
    const noComments = region
      .split(/\r?\n/)                            // ⚠️ 必须切掉 \r！见下
      .map((l) => l.replace(/\/\/.*$/, ''))     // 去行尾注释
      .join('\n')
      .replace(/\/\*[\s\S]*?\*\//g, '')          // 去块注释
    const bad = /只有装进来的工具才调得到/.test(noComments)
    rec('⭐ C-a tools_load 的描述里不许再出现「只有装进来的工具才调得到」（实测为假）',
      !bad, bad ? '❌ 那句话又回到描述里了' : '已改成"省上下文、不是权限"')
    rec('C-b 描述里写明了"不是权限"这层意思（免得下次又被当成访问控制）',
      /不是权限/.test(noComments), '')
    rec('C-c 描述里写明了"没装载按名字直接调仍然可达"',
      /仍然可达/.test(noComments), '')
  }
} catch (e) {
  rec('本套跑完', false, String(e?.message || e))
} finally {
  try { mcp.kill() } catch { /* ignore */ }
  await sleep(300)
}

const pass = out.filter((x) => x.ok).length
console.log(`\n===== ${pass} 通过 / ${out.length - pass} 失败 / 共 ${out.length} =====`)
process.exit(pass === out.length ? 0 : 1)
