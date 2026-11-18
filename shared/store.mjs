// 控制面的小状态库：JSON 文件 + 原子写。
//
// ⚠️ 为什么不直接上 SQLite：这里存的东西量级是「十几个 agent、几十个会话绑定」，
//    而且**必须在后端全挂的时候也能读**（服务状态页、绑定查询都要它）。
//    4.0 的两个后端各管自己的库，控制面不该再引入第三个数据库依赖。
// ⚠️ 为什么不裸写 JSON：断电写一半会得到半份 JSON，下次启动直接读不出来。
//    做法是写临时文件 → fsync → rename（rename 在同盘上是原子的），
//    进程任何时刻被砍掉，磁盘上要么是旧的完整版、要么是新的完整版。
//
// 并发：单进程（托管进程是单实例，靠控制端口互斥），所以只需要防"写一半"，
//    不需要文件锁。⚠️ 一旦将来有第二个进程写它，这个假设就破了，必须改锁。

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONTROL_DATA } from '../shared/env.mjs'

function ensureDir(p) {
  mkdirSync(dirname(p), { recursive: true })
}

/** 原子写：临时文件 → fsync → rename */
export function writeJsonAtomic(file, obj) {
  ensureDir(file)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const text = JSON.stringify(obj, null, 2) + '\n'
  writeFileSync(tmp, text, 'utf8')
  // fsync 这一步不能省：rename 只保证目录项原子，
  // 不保证内容已经落盘（Windows 上尤其明显），断电后可能拿到 0 字节文件。
  try {
    const fd = openSync(tmp, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch { /* 拿不到 fd 就退化成普通写，至少 rename 还是原子的 */ }
  renameSync(tmp, file)
}

export function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const t = readFileSync(file, 'utf8')
    if (!t.trim()) return fallback
    return JSON.parse(t)
  } catch {
    // 读坏了不抛：控制面起不来比丢一份状态更糟。调用方会看到空表。
    return fallback
  }
}

/** 控制面各状态文件的路径 */
export const FILES = {
  /** 已注册的 agent（身份正本） */
  agents: join(CONTROL_DATA, 'agents.json'),
  /** 会话绑定：谁把哪个会话设为办公入口／维护入口 */
  bindings: join(CONTROL_DATA, 'bindings.json'),
  /** 已登记的会话（宿主插件报上来的，绑定只能指向这里面的） */
  sessions: join(CONTROL_DATA, 'sessions.json'),
  /** 运行实例：本次托管是谁、起了什么、什么时候 */
  instance: join(CONTROL_DATA, 'instance.json'),
  /** 日志序号 */
  logSeq: join(CONTROL_DATA, 'log-seq.json'),
}

// ─────────────── 会话登记 ───────────────
// ⚠️ 为什么绑定要先登记会话（架构 §7「后端验证操作者、会话归属和绑定版本」）：
//    不登记的话，谁都能把绑定指向"任意字符串"。那个值会被用来当唤醒地址，
//    指向一个不存在的会话 = 通知永远送不到，而且**不报错**。
//    登记之后，绑定里的 sessionId 至少在这一刻是宿主真实报上来的。

export function loadSessions() {
  const s = readJson(FILES.sessions, { sessions: [] })
  return Array.isArray(s && s.sessions) ? s.sessions : []
}

export function saveSessions(list) {
  writeJsonAtomic(FILES.sessions, { savedAt: new Date().toISOString(), sessions: list })
}

/** 登记（或刷新）一个会话。同一 agent 同一 sessionId 只留一条。 */
export function registerSession({ agentId, sessionId, workspace, host }) {
  if (!agentId || !sessionId) throw new Error('agentId 与 sessionId 必填')
  const list = loadSessions()
  const now = new Date().toISOString()
  const i = list.findIndex((s) => s.agentId === agentId && s.sessionId === sessionId)
  const row = {
    agentId,
    sessionId,
    workspace: workspace || '',
    host: host || '',
    firstSeenAt: i >= 0 ? (list[i].firstSeenAt || now) : now,
    lastSeenAt: now,
  }
  if (i >= 0) list[i] = row
  else list.push(row)
  saveSessions(list)
  return row
}

export function hasSession(agentId, sessionId) {
  return loadSessions().some((s) => s.agentId === agentId && s.sessionId === sessionId)
}

// ─────────────── agent 注册表 ───────────────
// 身份正本放在控制面，不散落在办公室 members.json 和记忆库 agent.db 里。
// 4.0 架构 §3 定的：Agent 身份沿用已注册的稳定 ID（fish / codex / antigravity），
// 昵称和模型可以变，长期库归属只看 ID。

export function loadAgents() {
  const s = readJson(FILES.agents, { agents: {} })
  return (s && s.agents && typeof s.agents === 'object' && !Array.isArray(s.agents)) ? s.agents : {}
}

export function saveAgents(agents) {
  writeJsonAtomic(FILES.agents, { savedAt: new Date().toISOString(), agents })
}

/** 注册／更新一个 agent。已存在则更新昵称、模型、宿主信息，ID 不变。 */
export function upsertAgent({ id, nick, model, host, hostName, hostPid, profile }) {
  if (!id || typeof id !== 'string') throw new Error('agent id 必填')
  const agents = loadAgents()
  const prev = agents[id] || {}
  const now = new Date().toISOString()
  agents[id] = {
    ...prev,
    id,
    nick: nick !== undefined ? nick : (prev.nick || ''),
    model: model !== undefined ? model : (prev.model || ''),
    // ⭐ 宿主进程名（2026-11-17 合并）：身份字段之一，办公室那边也跟着读这一格。
    //    ⚠️ 只在报了值时才覆盖 —— 界面/脚本调用通常不带它，别把已有的清掉。
    hostName: hostName || prev.hostName || '',
    hosts: prev.hosts || {},
    firstSeenAt: prev.firstSeenAt || now,
    lastSeenAt: now,
  }
  if (host) agents[id].hosts[host] = { firstSeenAt: agents[id].hosts[host]?.firstSeenAt || now, lastSeenAt: now, pid: hostPid || null, profile: profile || '' }
  saveAgents(agents)
  return agents[id]
}

export function getAgent(id) {
  return loadAgents()[id] || null
}

// ─────────────── 会话绑定 ───────────────
// 一个 agent 可以有多条绑定，按用途分开：'office'（办公消息入口）／'maintenance'（大肥鱼的维护工作区）。
// 版本号用于并发改绑：提交时带读到的 version，落盘时比较，过期返回冲突（§7 会话绑定）。

export function loadBindings() {
  const s = readJson(FILES.bindings, { bindings: [] })
  return Array.isArray(s && s.bindings) ? s.bindings : []
}

export function saveBindings(list) {
  writeJsonAtomic(FILES.bindings, { savedAt: new Date().toISOString(), bindings: list })
}

export function findBinding(agentId, purpose) {
  return loadBindings().find((b) => b.agentId === agentId && b.purpose === purpose) || null
}

/**
 * 绑定／改绑。带预期版本时做乐观锁。
 * @returns {{ok:true, binding}} | {{ok:false, code:'version-conflict', current}}
 */
export function setBinding({ agentId, purpose, sessionId, host, workspace, expectedVersion }) {
  const list = loadBindings()
  const i = list.findIndex((b) => b.agentId === agentId && b.purpose === purpose)
  const cur = i >= 0 ? list[i] : null

  if (cur && expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== cur.version) {
    return { ok: false, code: 'version-conflict', current: cur }
  }

  const now = new Date().toISOString()
  const next = {
    agentId,
    purpose,
    sessionId,
    host: host || '',
    workspace: workspace || '',
    version: cur ? cur.version + 1 : 1,
    firstBoundAt: cur ? (cur.firstBoundAt || now) : now,
    boundAt: now,
  }
  // ⚠️ 回给调用方的必须是**真正落盘的那一条**（含 firstBoundAt），
  //    不能回中间态 —— 前端拿它当"当前状态"显示，缺字段就只能自己补，
  //    补出来的和库里不一致，下次改绑一比对就打架。
  if (i >= 0) list[i] = { ...list[i], ...next }
  else list.push({ ...next })
  saveBindings(list)
  return { ok: true, binding: next }
}

export function clearBinding({ agentId, purpose, expectedVersion }) {
  const list = loadBindings()
  const i = list.findIndex((b) => b.agentId === agentId && b.purpose === purpose)
  if (i < 0) return { ok: true, cleared: false }
  const cur = list[i]
  if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== cur.version) {
    return { ok: false, code: 'version-conflict', current: cur }
  }
  list.splice(i, 1)
  saveBindings(list)
  return { ok: true, cleared: true }
}
