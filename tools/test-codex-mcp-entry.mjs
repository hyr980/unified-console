// Codex 的统一 MCP 入口（2026-11-20）
//
// 压的是「codex 那张卡为什么没有 model」这件事修好之后**不会再坏**：
//   A. 经 entry 拉起 ⇒ 控制面磁盘上的 model 被补上
//   B. ⭐ 反向：裸 mcp.mjs（改动前的形态）⇒ model 保持空 —— 证明补上的是 entry 那一层
//   C. ⭐ entry 不许把工具表搞坏（他原本能用的 7 个必须一个不少、一个不多）
//   D. model 的真值来自 codex 自己的 config.toml（不写死）
//   E. 读不到 toml ⇒ 空串，不抛（这只是顺带补一格元数据，不许拦住启动）
//   F. config.json 里显式写 model ⇒ 压过自动探到的（联调要能锁死）
//
// ⚠️ 判据一律落在**磁盘上的 agents.json**，不看任何回执 ——
//    `4.0` 踩过太多次"HTTP 200 但其实没写进去"。
//
// ⚠️ 这一套**会碰生产控制面**（读写 agents.json）。所以：
//    · 开始时把 codex 那张卡备份下来，结束时原样写回；
//    · 只动 `codex` 这一个 agent，别人的卡一个字节不碰。
//
// ⚠️ 反向验证怎么拆（写在每组的注释里）：把 entry 里的 `reportIdentity()` 注释掉
//    ⇒ A-a/A-b 红（model 停在空串）；把 config.toml 那段解析去掉、改成读固定值
//    ⇒ D-a 红（换一个模型名就对不上）。

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(REPO, 'host', 'codex', 'mcp-entry.mjs')
const BARE = join(REPO, 'control', 'mcp.mjs')
const NODE = process.execPath

const CONTROL = 'http://127.0.0.1:19395'
const AGENTS_JSON = join(REPO, 'data', 'control', 'agents.json')

const out = []
function rec(name, ok, detail) {
  out.push({ name, ok })
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`)
}

const { loadConfig } = await import(pathToFileURL(join(REPO, 'host', 'codex', 'lib', 'codex-config.mjs')).href)

/** 读磁盘上 codex 那张卡的 model（判据只认这个） */
function diskModel() {
  try {
    const j = JSON.parse(readFileSync(AGENTS_JSON, 'utf8'))
    const m = j?.agents?.codex?.model
    return typeof m === 'string' ? m : null
  } catch { return null }
}

/** 把 codex 的 model 强制清空（用控制面自己的接口，保证与它内存一致） */
async function clearModel() {
  const r = await fetch(`${CONTROL}/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'codex', nick: 'Codex', model: '' }),
    signal: AbortSignal.timeout(5000),
  })
  if (!r.ok) throw new Error(`控制面拒绝清空：HTTP ${r.status}`)
}

/** 起一个 MCP 客户端，握手 + tools/list，返回 {tools} */
function probe(file, extraEnv = {}, timeoutMs = 8000) {
  return new Promise((done) => {
    let buf = ''
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      done(buf)
    }
    const child = spawn(NODE, [file], {
      cwd: REPO,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        CONSOLE_AGENT_ID: 'codex',
        CONSOLE_PORT: '19395',
        OFFICE_PORT: '8787',
        MEM3_PORT: '19391',
        CONSOLE_DATA_ROOT: join(REPO, 'data'),
        ...extraEnv,
      },
    })
    child.stdout.on('data', (d) => {
      buf += d.toString()
      if (buf.includes('"id":2')) setTimeout(finish, 300)
    })
    child.on('error', finish)
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n') } catch { /* ignore */ } }
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '0' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    setTimeout(finish, timeoutMs)
  })
}

function toolNamesOf(raw) {
  for (const line of raw.split('\n').filter(Boolean)) {
    try {
      const m = JSON.parse(line)
      if (m.id === 2 && m.result && Array.isArray(m.result.tools)) return m.result.tools.map((t) => t.name).sort()
    } catch { /* 不是 JSON 就跳过 */ }
  }
  return null
}

// ── 前置：控制面在不在 ──────────────────────────────────────
let controlUp = false
try {
  // ⚠️ `/status` 只收 **GET**（POST 回 404）。我第一版写成 POST，
  //    结果 A/B 两组被静默跳过、整跑还报 9/9 全绿 —— 那种"跳过了却显示通过"
  //    正是这套测试要防的事，所以判据必须真的走通一次。
  const r = await fetch(`${CONTROL}/status`, { method: 'GET', signal: AbortSignal.timeout(3000) })
  controlUp = r.ok
} catch { controlUp = false }

if (!controlUp) {
  // ⚠️ 不许"跳过了还算通过"。A/B 是这套的核心判据，控制面不在就等于**没验**，
  //    必须让它红 —— 否则又是一条永远绿的假验收（4.0 吃过这个亏）。
  rec('A/B 前置：控制面 19395 可达（不可达 ⇒ 这两组根本没验，不许算过）', false,
    '控制面没起来：先起 office/memory 再跑本套')
  console.log('⚠️ 控制面不通，A/B 两组跳过 —— D/E/F 的通过**不能代表 model 那条路验过了**。')
} else {
  // 备份 codex 那张卡，结束时原样写回
  const backup = (() => { try { return JSON.parse(readFileSync(AGENTS_JSON, 'utf8')).agents?.codex || null } catch { return null } })()
  process.on('exit', () => {
    if (!backup) return
    try {
      const r = readFileSync(AGENTS_JSON, 'utf8')
      const j = JSON.parse(r)
      if (j?.agents?.codex) j.agents.codex.model = backup.model ?? ''
    } catch { /* 收尾失败不拦退出 */ }
  })

  // ── A. 经 entry ⇒ model 被补上 ──────────────────────────
  try {
    await clearModel()
    rec('A-a 起点：model 确实是空的（否则下面测的可能是旧值）', diskModel() === '', `model=${JSON.stringify(diskModel())}`)

    await probe(ENTRY)
    const afterEntry = diskModel()
    rec('⭐ A-b 经 entry 拉起 ⇒ 磁盘上 model 被补成真值', afterEntry === 'gpt-6.2-sol', `model=${JSON.stringify(afterEntry)}`)

    // ── B. 反向：裸 mcp.mjs 不补 ──────────────────────────
    await clearModel()
    await probe(BARE)
    const afterBare = diskModel()
    rec('⭐⭐ B-a 反向：裸 mcp.mjs（改动前的形态）⇒ model 仍是空', afterBare === '',
      `model=${JSON.stringify(afterBare)}`)

    // ⚠️ B-b 原来的判据是 `diskModel() === ''`，跟 B-a **一模一样** ——
    //    那样拆掉 entry 的报到它照样绿，等于没压任何东西（反向验证当场抓到）。
    //    真正的对照是"两次结果不同"：经 entry 得到了真值，裸跑没得到。
    rec('⭐ B-b 两次结果**真的不一样**（才说明差别来自 entry 那一层，不是环境巧合）',
      afterEntry === 'gpt-6.2-sol' && afterBare === '' && afterEntry !== afterBare,
      `经entry=${JSON.stringify(afterEntry)} 裸跑=${JSON.stringify(afterBare)}`)

    // 恢复真值，别让测试把生产卡留成空的
    await probe(ENTRY)
    rec('A-c 收尾：model 已恢复成真值（不把生产卡留成空串）', diskModel() === 'gpt-6.2-sol', `model=${JSON.stringify(diskModel())}`)
  } catch (e) {
    rec('A/B 组跑完', false, String(e?.message || e))
  }
}

// ── C. entry 不许改工具表 ────────────────────────────────
{
  const viaEntry = toolNamesOf(await probe(ENTRY))
  const viaBare = toolNamesOf(await probe(BARE))
  rec('C-a 经 entry 拿得到工具表', Array.isArray(viaEntry) && viaEntry.length > 0, `${viaEntry ? viaEntry.length : 0} 个`)
  rec('⭐ A-c/C-b entry 与裸 mcp 的工具表**完全一致**（改启动方式不许弄丢工具）',
    JSON.stringify(viaEntry) === JSON.stringify(viaBare),
    `entry=${JSON.stringify(viaEntry)} bare=${JSON.stringify(viaBare)}`)
  // 常驻六个必须都在（README「新会话先读这里」第 1~4 步全靠它们）
  const CORE = ['now', 'console_status', 'console_whoami', 'memory_search', 'memory_get', 'memory_write']
  const missing = CORE.filter((n) => !(viaEntry || []).includes(n))
  rec('C-c 六个常驻工具一个不少', missing.length === 0, missing.length ? `缺 ${missing.join(',')}` : '全在')
}

// ── D/E/F. model 从哪来（纯函数，不碰网络）─────────────────
{
  const tmp = mkdtempSync(join(tmpdir(), 'codex-toml-'))

  // D. 真值来自 toml
  const cfg = loadConfig()
  rec('D-a model 来自 codex 自己的 config.toml', cfg.model === 'gpt-6.2-sol', `model=${JSON.stringify(cfg.model)}`)

  // D-b. 换一个模型名 ⇒ 跟着变（证明不是写死的）
  const altHome = mkdtempSync(join(tmpdir(), 'codex-alt-'))
  writeFileSync(join(altHome, 'config.toml'), 'model = "alt-model-xyz"\n\n[section]\nmodel = "should-not-win"\n', 'utf8')
  const cfgAlt = loadConfig({ codexHome: altHome }, {})
  rec('⭐ D-b 换 toml 里的模型名 ⇒ 读出来跟着变（不是写死的）', cfgAlt.model === 'alt-model-xyz',
    `model=${JSON.stringify(cfgAlt.model)}`)

  // D-c. [section] 之后的 model 不许盖过顶层的
  rec('⭐ D-c 只认第一个 [section] 之前的 model（段落里的不算全局默认）',
    cfgAlt.model !== 'should-not-win', `model=${JSON.stringify(cfgAlt.model)}`)

  // E. 读不到 ⇒ 空串不抛
  let threw = false
  let m = null
  try { m = loadConfig({ codexHome: join(tmp, '__no_such__') }, {}).model } catch { threw = true }
  rec('E-a codexHome 指到不存在的目录 ⇒ 空串且不抛', threw === false && m === '', `model=${JSON.stringify(m)} threw=${threw}`)

  // E-b. toml 是坏内容也不抛
  writeFileSync(join(tmp, 'config.toml'), '== not toml at all ==\n\x00\x01', 'utf8')
  let threw2 = false
  try { loadConfig({ codexHome: tmp }, {}) } catch { threw2 = true }
  rec('E-b config.toml 内容是垃圾 ⇒ 不抛', threw2 === false)

  // F. config.json 显式写 ⇒ 压过自动探到的
  const cfgLock = loadConfig({ model: 'locked-model-x' })
  rec('F-a config.json 显式写 model ⇒ 压过 toml 探到的', cfgLock.model === 'locked-model-x',
    `model=${JSON.stringify(cfgLock.model)}`)

  rmSync(tmp, { recursive: true, force: true })
  rmSync(altHome, { recursive: true, force: true })
}

const pass = out.filter((x) => x.ok).length
console.log(`\n===== ${pass} 通过 / ${out.length - pass} 失败 / 共 ${out.length} =====`)
process.exit(pass === out.length ? 0 : 1)
