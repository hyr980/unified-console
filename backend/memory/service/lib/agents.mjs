// agent 身份：同一个记忆库里，谁的人设卡是谁的（3.1 新增）
//
// ⚠️ 为什么要这一层（2026-11-17 老大定）：
//   3.0 的两个独立库分的是**人与人格**，不是**人格与人格** ——
//     user.db   关于老大           ← 所有 agent 看到的应该是同一份
//     agent.db  我的规矩（红线／做事／毛病…）  ← 这份只属于我
//   现在要让别的 agent 也接进来（办公室里有 codex、有小克），
//   它们不该读到我的红线，我也不该被它们的人设卡覆盖。
//   ⇒ 主库 mem.db、user.db、交接库 handover.db 全部共享；**只有 agent.db 按 agent 分**。
//
// ⚠️ 为什么按**文件**分，不按 memos 表加 agent_key 列（老大原话「人设卡分开」）：
//   跟交接库当初必须物理分开是同一条理由 —— 字段是**约定**，约定会被某个漏掉的调用点破掉
//   （2026-11-02 就漏过：remember 判重没传 domains）。
//   分文件之后，读错库这件事根本不可能悄悄发生：路是算出来的，id 就在文件名上。
//
// ⚠️ 存量兼容：默认 agent（lead）**继续用 data/agent.db**，一个字节都不搬。
//   新建的 agent 落在 data/agents/<id>.db。
//   这样 3.0 升 3.1 不需要迁移脚本，也不存在「升级那天人设卡读空」这种事故。

import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { PATHS, ROOT_DIR, dataDir, dataFile } from './paths.mjs'

/** 默认 agent —— 它的库就是存量的 data/agent.db（3.0 一直用的那份） */
export const DEFAULT_AGENT = 'lead'

/** 库根：data/agents/，只有「非默认 agent」才在这里有文件 */
const agentsDir = () => dataFile('agents')

/**
 * 规范化 agent id。
 * 允许的字符收得很窄：它会直接变成文件名，任何分隔符／点点都可能跳出目录。
 * @returns {string} 规范化后的 id；给空就返回默认 agent
 */
export function normalizeAgentId(input) {
  const raw = String(input == null ? '' : input).trim().toLowerCase()
  if (!raw) return DEFAULT_AGENT
  const id = raw.replace(/[^a-z0-9_-]/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '')
  if (!id) return DEFAULT_AGENT
  return id
}

/** 这个 id 的库文件在哪。默认 agent 走存量文件，其余走 data/agents/ */
export function agentDbPath(agentId) {
  const id = normalizeAgentId(agentId)
  if (id === DEFAULT_AGENT) return dataFile('agent.db')
  return join(agentsDir(), `${id}.db`)
}

/** 这个 agent 的库在不在（注入/读取前先问一句，别把「没这个 agent」当成「库空」） */
export function agentDbExists(agentId) {
  try { return existsSync(agentDbPath(agentId)) } catch { return false }
}

/**
 * 建一个 agent 的库目录并返回路径 —— **只建目录，不建表**。
 * 表由 buckets.mjs 的 SCHEMA 在第一次 open 时建（CREATE TABLE IF NOT EXISTS），
 * 这里再抄一份会变成两处各写一份 schema 的经典腐烂点。
 */
export function ensureAgentDir(agentId) {
  const id = normalizeAgentId(agentId)
  const dir = agentsDir()
  if (id === DEFAULT_AGENT) {
    // 默认 agent 的库就在 data/ 根下 ⇒ 要保证的是 data/ 本身在
    if (!existsSync(dataDir())) mkdirSync(dataDir(), { recursive: true })
    return agentDbPath(id)
  }
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return agentDbPath(id)
}

/**
 * 列出这台机器上所有「有人设卡」的 agent。
 * 默认 agent 永远在列表里（哪怕它的库还不存在）—— 否则前端下拉框会是空的。
 */
export function listAgents() {
  const dir = agentsDir()
  const defPath = agentDbPath(DEFAULT_AGENT)
  const out = [{ id: DEFAULT_AGENT, db: defPath, existed: existsSync(defPath) }]
  try {
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.db') || f.endsWith('-wal') || f.endsWith('-shm')) continue
        const id = f.slice(0, -3)
        if (id === DEFAULT_AGENT) continue
        out.push({ id, db: join(dir, f), existed: true })
      }
    }
  } catch { /* 目录读不了就当只有默认 agent，不抛 */ }
  return out
}

/**
 * 从一次请求里解析 agent 身份。
 * 优先级：显式参数 > 调用方头（x-mem3-agent）> 默认。
 * ⚠️ 刻意**不**从 URL 猜、不从上一次请求记 —— 无状态是 3.0 定的铁律
 *    （tree.mjs 文件头：「每次请求都带完整路径，后端不记你现在在哪」）。
 */
export function resolveAgent(headers, explicit) {
  if (explicit != null && String(explicit).trim()) return normalizeAgentId(explicit)
  try {
    const h = headers && (headers['x-mem3-agent'] || headers['X-Mem3-Agent'])
    if (h) return normalizeAgentId(h)
  } catch { /* 没有头就默认 */ }
  return DEFAULT_AGENT
}

export default { DEFAULT_AGENT, normalizeAgentId, agentDbPath, agentDbExists, ensureAgentDir, listAgents, resolveAgent }
