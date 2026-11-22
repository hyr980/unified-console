// memory_call 的验收（2026-11-22）
//
// 压的是这条真缺陷：`console_catalog` 列的「按名字直接调」在 DSH 里**调不动** ——
//   宿主（dsh-tools）在 tools/call 到 MCP 之前就按自己的工具表挡掉，
//   回 `unknown tool "mcp__unified-console-v4__pool_search"`。
//   实测：新会话照 README 第 2 步查竞争档，pool_search / memory_list 全报 unknown tool。
//
// `office_call` / `bili_call` 能通，是因为工具名当**参数**传，不靠工具表。
// 所以加 `memory_call`，同一个模式。
//
// 本套钉五件事：
//   A. 可以直接调通（裸跑 pool_search 在这层是通的 —— 挡住它的是宿主，不是 MCP）
//   B. `memory_call` 转发 pool_search / memory_list 能拿到真数据
//   C. 不放行的名字被拒（不能变成"绕过工具表随便调"）
//   D. 常驻的那几个（memory_search / memory_get / memory_write）仍直接调
//   E. 前部仍固定（加了 memory_call 之后，调目录前后一字不差）
//
// 跑法：node tools/test-memory-call.mjs（需要记忆库与办公室后端在跑）

import { spawn } from 'node:child_process'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MCP = join(REPO, 'control', 'mcp.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const out = []
function rec(name, ok, detail) {
  out.push({ name, ok })
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + String(detail).slice(0, 200) : ''}`)
}

const m = spawn(process.execPath, [MCP], {
  cwd: REPO,
  stdio: ['pipe', 'pipe', 'pipe'],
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
const waiting = new Map()
m.stdout.on('data', (d) => {
  buf += d.toString()
  const ls = buf.split('\n')
  buf = ls.pop() || ''
  for (const l of ls) {
    if (!l.trim()) continue
    try {
      const j = JSON.parse(l)
      if (j.id && waiting.has(j.id)) { waiting.get(j.id)(j); waiting.delete(j.id) }
    } catch { /* 非 JSON 行 */ }
  }
})
let rpcErr = ''
m.stderr.on('data', (d) => { rpcErr += d.toString() })

let seq = 0
const rpc = (method, params) => new Promise((res) => {
  const id = ++seq
  waiting.set(id, res)
  m.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  setTimeout(() => { if (waiting.has(id)) { waiting.delete(id); res(null) } }, 15000)
})
const call = (name, args = {}) => rpc('tools/call', { name, arguments: args })
const bodyOf = (r) => {
  try {
    const t = r?.result?.content?.[0]?.text
    return t ? JSON.parse(t) : null
  } catch { return null }
}
const isErr = (r) => Boolean(r?.error || r?.result?.isError)

try {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  if (!init) throw new Error(`MCP 没响应 initialize（stderr: ${rpcErr.slice(0, 300)}）`)
  m.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await sleep(400)

  // A. 前部里有 memory_call
  const tools = ((await rpc('tools/list', {}))?.result?.tools) || []
  const names = tools.map((t) => t.name)
  rec('A-a 前部里有 memory_call', names.includes('memory_call'), `前部 ${names.length} 个`)
  rec('A-b 前部里没有 pool_search（它不在常驻集，这正是要转发的原因）',
    !names.includes('pool_search'), '')

  // B. memory_call 转发得通
  const ps = await call('memory_call', {
    tool: 'pool_search',
    args: { workspace: 'D:\\unity\\unity项目\\dsh-vrchatwork', limit: 3 },
  })
  const psb = bodyOf(ps)
  rec('⭐ B-a memory_call → pool_search 通（不报 unknown tool）',
    !isErr(ps) && psb !== null, isErr(ps) ? JSON.stringify(ps).slice(0, 160) : 'ok')

  const ml = await call('memory_call', { tool: 'memory_list', args: { categories: true } })
  const mlb = bodyOf(ml)
  rec('⭐ B-b memory_call → memory_list 通', !isErr(ml) && mlb !== null,
    isErr(ml) ? JSON.stringify(ml).slice(0, 160) : 'ok')

  // C. 不放行的名字被拒
  //
  // ⚠️⚠️ 判据必须看**拒绝的理由**，不能只看 `isError`（2026-11-22 反向验证抓到的）：
  //    第一版写的是 `isErr(bad)`，结果**去掉放行名单也照样绿** ——
  //    因为 `office_send` 被放行后会因为缺参数而失败，`isError` 同样为 true。
  //    "被拒"和"调了但失败"在 isError 上长得一样，只有错误正文能分开。
  //    ⇒ 断言错误正文里有「不放行」，并且**不出现**目标工具自己的报错。
  const errText = (r) => {
    try { return String(r?.error?.message || r?.error || r?.result?.content?.[0]?.text || '') } catch { return '' }
  }
  const bad = await call('memory_call', { tool: 'office_send', args: {} })
  const badTxt = errText(bad)
  rec('⭐⭐ C-a 不放行的名字（office_send）被拒 —— 不能变成绕过工具表随便调',
    /不放行/.test(badTxt), badTxt.slice(0, 160) || '❌ 没有拒绝理由，可能放行了')

  const bad2 = await call('memory_call', { tool: 'nonexistent_tool', args: {} })
  const bad2Txt = errText(bad2)
  rec('C-b 不存在的名字被拒，且理由说清是"不放行"',
    /不放行/.test(bad2Txt), bad2Txt.slice(0, 160))

  const noarg = await call('memory_call', {})
  const noargTxt = errText(noarg)
  rec('C-c 不给 tool 要报错（不能默默成功）',
    /必须给 tool/.test(noargTxt), noargTxt.slice(0, 160) || '❌ 没报错')

  // D. 常驻的那几个仍直接调
  const ms = await call('memory_search', { query: '交接', topK: 1 })
  rec('⭐ D-a 常驻的 memory_search 仍能直接调（没被影响）', !isErr(ms),
    isErr(ms) ? JSON.stringify(ms).slice(0, 160) : 'ok')

  const mg = await call('memory_get', { domain: 'handover', id: 1000360 })
  rec('D-b 常驻的 memory_get 仍能直接调', !isErr(mg), isErr(mg) ? '失败' : 'ok')

  // E. 前部仍固定
  const before = JSON.stringify(((await rpc('tools/list', {}))?.result?.tools) || [])
  await call('console_catalog', { group: 'memory' })
  await call('console_catalog', {})
  const after = JSON.stringify(((await rpc('tools/list', {}))?.result?.tools) || [])
  rec('⭐⭐ E-a 调目录前后前部一字不差（不破缓存那条没被破坏）', before === after,
    before === after ? '一致' : '❌ 变了')

  const chars = before.length
  rec('E-b 前部仍在预算内（≤ 5000 字符）', chars <= 5000, `${chars} 字符`)

  // F. 目录文案必须与实现一致（不能再说"按名字直接调"）
  //
  // ⚠️ 这条压的是"文案骗人"：memory_call 修好之前，目录写着「按名字直接调」，
  //    照着调一次错一次。文档比实现说得漂亮，比没文档更坏 —— 它把人引到错误动作上。
  {
    const cat = bodyOf(await call('console_catalog', { group: 'memory' }))
    const how = String(cat?.howToCall || '')
    rec('⭐ F-a memory 目录的 howToCall 指向 memory_call（不能再说"按名字直接调"）',
      /memory_call/.test(how) && !/^按名字直接调/.test(how), how.slice(0, 160))
    rec('F-b memory 目录里点了常驻的那几个（叫人不走冤枉路）',
      /memory_search/.test(how), how.slice(0, 200))

    // 别的域不受影响（office 那批是真的能直接调）
    const catO = bodyOf(await call('console_catalog', { group: 'office' }))
    rec('F-c office 目录仍是"按名字直接调"（那一批确实能直接调，别误伤）',
      /按名字直接调/.test(String(catO?.howToCall || '')), String(catO?.howToCall || '').slice(0, 100))
  }
} catch (e) {
  rec('本套跑完', false, String(e?.message || e))
} finally {
  try { m.kill() } catch { /* ignore */ }
  await sleep(300)
}

const pass = out.filter((x) => x.ok).length
const fail = out.length - pass
console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass}/${out.length}`)
if (fail) {
  console.log('失败项：')
  for (const x of out.filter((o) => !o.ok)) console.log('  - ' + x.name)
}
process.exit(fail === 0 ? 0 : 1)
