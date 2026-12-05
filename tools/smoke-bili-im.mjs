// 收尾冒烟：起一份**新**的 mcp.mjs，走 stdio 真调一次 im_inbox
// 用途：证明"代码这条路是通的"，与"当前会话里那个 MCP 进程还是旧代码"区分开。
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 仓库根从本文件位置推，不写死盘符
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const p = spawn(process.execPath, [join(REPO, 'control', 'mcp.mjs')], {
  env: {
    ...process.env,
    CONSOLE_AGENT_ID: 'fish', CONSOLE_PORT: '19395', OFFICE_PORT: '8787',
    MEM3_PORT: '19391', BILI_PORT: '19394', CONSOLE_DATA_ROOT: join(REPO, 'data'),
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})
const rl = createInterface({ input: p.stdout })
const waiters = new Map()
let id = 0
rl.on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id) }
})
const rpc = (method, params) => new Promise((res) => {
  const i = ++id
  waiters.set(i, res)
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n')
  setTimeout(() => { if (waiters.has(i)) { waiters.delete(i); res({ timeout: true }) } }, 60000)
})
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args || {} })
  const t = r?.result?.content?.[0]?.text
  return { isError: !!r?.result?.isError, data: t ? JSON.parse(t) : r }
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } })
p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

const ops = await call('bili_ops')
const names = (ops.data.ops || []).map((o) => o.op)
console.log('操作数 =', ops.data.count, '｜ im 类：', names.filter((n) => n.startsWith('im_')).join(' ') || '（无）')

const inbox = await call('bili_call', { op: 'im_inbox', args: { count: 5 } })
console.log('\nim_inbox isError =', inbox.isError)
if (inbox.isError) {
  console.log('错误：', JSON.stringify(inbox.data).slice(0, 200))
} else {
  console.log('未读会话数 =', inbox.data.threads, '｜ 抽到的 BV 号 =', JSON.stringify(inbox.data.allBvids))
  for (const t of inbox.data.unreadThreads || []) {
    console.log(`  · ${t.name || t.talkerId}（未读 ${t.unread}${t.isSystem ? '，系统通知' : ''}）：${(t.messages[0]?.text || '').slice(0, 50)}`)
  }
}

// ⭐ 发私信的署名（dry：只拼不发，不往 B 站扔消息）
const dry = await call('bili_call', {
  op: 'im_send',
  args: { talkerId: '999999999999', text: '署名冒烟', dry: true },
})
console.log('\nim_send(dry) isError =', dry.isError, '｜ 正文 =', JSON.stringify(dry.data.sent))
// ⚠️ 这条是这一整套的关键：署名必须是**服务端按 MCP 身份补的**，
//    不是冒烟脚本自己塞的 —— 所以这里传的 args 里**故意没有 sender**。
// ⭐ 而且必须在**开头**（用户：「回我的时候记得先说我是谁」）——
//    末尾署名在 B 站列表里根本看不见，得点开才知道谁发的。
const sentText = String(dry.data.sent || '')
const signedRight = sentText.startsWith('【') && sentText.includes('（') && sentText.includes('\n')
console.log(signedRight ? '✅ 服务端自动补了署名，且在开头' : '❌ 署名没带或被放到了末尾')

p.kill()
process.exit(inbox.isError || !signedRight ? 1 : 0)
