// 三桶里的「永久层」两个库：user（关于老大）／agent（关于我自己）
// 2026-11-01 老大定：**物理分开**，不参与主索引、不参与遗忘曲线、不建向量，检索走纯关键词。
//
// 设计铁律：
//   · 主库（events）是证据库，几万条都无所谓；这两个库是「每轮在场」的，必须小而精
//   · 查法是 LIKE '%词%'，有就是有没有就是没有，不做语义近似 —— 量级小，不需要 FTS5 分词
//   · 「当下心情」不属于这里（那是 emo_state，短时状态，不进记忆）

import { DatabaseSync } from 'node:sqlite'
import { userDbPath } from './paths.mjs'
import { agentDbPath, normalizeAgentId, DEFAULT_AGENT, ensureAgentDir } from './agents.mjs'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memos (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  topic         TEXT NOT NULL,            -- 身份 / 偏好 / 习惯 / 关系 / 设备 / 约定 / 性格 / 能力 / 风格
  content       TEXT NOT NULL,            -- 一句话，第一人称或"他…"
  detail        TEXT,                     -- 可空的补充
  keywords      TEXT,                     -- 空格分隔，给 LIKE 加命中率
  source_item_id INTEGER,                 -- 从主库哪条抽出来的（origin 链）
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER,
  status        TEXT NOT NULL DEFAULT 'active'   -- active / superseded
);
CREATE INDEX IF NOT EXISTS idx_memos_topic ON memos(topic, status);
-- ⭐ 4.0（2026-11-18）：这个 agent 自己的设置（目前只有注入预算）。
-- ⚠️ 为什么放在**永久层这个库**里、而不是主库或控制面：
--    这是「这个 agent 自己的东西」（跟人设卡同一个主人），换库/换机器该跟着它走；
--    放进主库就得再开一张按 agent 分行的表，等于把"按文件分红"这个前提拆掉。
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER
);
`

const ALLOWED = new Set(['user', 'agent'])

/**
 * 桶 → 库文件。
 * ⚠️ 3.1 起 `agent` 桶不再只有一份：每个 agent 一份人设卡（见 lib/agents.mjs 文件头）。
 *    user 桶仍然是**唯一一份**——「关于老大」对谁都一样，分开了才是事故：
 *    两个 agent 对同一个人的身份说法不一样，跟他说话就会精神分裂。
 */
function fileOf(which, agentId) {
  if (!ALLOWED.has(which)) throw new Error(`不认识这个桶：${which}（只允许 user / agent）`)
  if (which === 'user') return userDbPath()
  return agentDbPath(agentId)
}

const _conns = new Map()

/** 打开（或复用）某个桶的库。agent 桶的缓存键带 agentId，否则会串库 */
export function open(which, agentId = DEFAULT_AGENT) {
  const key = which === 'agent' ? `agent:${normalizeAgentId(agentId)}` : which
  if (_conns.has(key)) return _conns.get(key)
  // ⚠️ 先建目录再开库：node:sqlite 不会替你建父目录，
  //    数据目录不存在时报的是「unable to open database file」，看不出缺的是目录。
  if (which === 'agent') ensureAgentDir(agentId)
  const db = new DatabaseSync(fileOf(which, agentId))
  db.exec('PRAGMA journal_mode = wal')
  db.exec('PRAGMA synchronous = 2')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA)
  _conns.set(key, db)
  return db
}

export function closeAll() {
  for (const [, db] of _conns) { try { db.close() } catch {} }
  _conns.clear()
}

/** 写一条。同内容（去掉空白后相同）且 active 的就不重复写，返回 idempotent:true */
export function save(which, { topic, content, detail = null, keywords = null, sourceItemId = null } = {}, agentId = DEFAULT_AGENT) {
  const t = String(topic || '').trim()
  const c = String(content || '').trim()
  if (!t) throw new Error('topic 必填')
  if (!c) throw new Error('content 必填')
  const db = open(which, agentId)
  const now = Date.now()

  const dup = db.prepare(`SELECT id FROM memos WHERE status='active' AND topic=? AND content=?`).get(t, c)
  if (dup) return { id: dup.id, idempotent: true }

  const info = db.prepare(`
    INSERT INTO memos (topic, content, detail, keywords, source_item_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?)
  `).run(t, c, detail, keywords, sourceItemId, now, now)
  return { id: Number(info.lastInsertRowid), idempotent: false }
}

/** 关键词检索：content / detail / keywords 三个字段 LIKE，有就是有 */
export function find(which, q, { limit = 20, agentId = DEFAULT_AGENT } = {}) {
  const db = open(which, agentId)
  const kw = String(q || '').trim()
  if (!kw) {
    return db.prepare(`SELECT * FROM memos WHERE status='active' ORDER BY id LIMIT ?`).all(limit)
  }
  const like = `%${kw.replace(/[%_]/g, (m) => '\\' + m)}%`
  return db.prepare(`
    SELECT * FROM memos
    WHERE status='active'
      AND (content LIKE ? ESCAPE '\\' OR COALESCE(detail,'') LIKE ? ESCAPE '\\' OR COALESCE(keywords,'') LIKE ? ESCAPE '\\')
    ORDER BY updated_at DESC, id DESC
    LIMIT ?
  `).all(like, like, like, limit)
}

export function list(which, { limit = 500, agentId = DEFAULT_AGENT } = {}) {
  return open(which, agentId).prepare(`SELECT * FROM memos WHERE status='active' ORDER BY topic, id LIMIT ?`).all(limit)
}

/** 新旧矛盾：新的上来，旧的标 superseded（不删，但不再进注入） */
export function supersede(which, oldId, newId = null, agentId = DEFAULT_AGENT) {
  const db = open(which, agentId)
  const r = db.prepare(`UPDATE memos SET status='superseded', updated_at=? WHERE id=? AND status='active'`)
    .run(Date.now(), Number(oldId))
  return { superseded: Number(r.changes || 0), byId: newId }
}

/**
 * 拼成注入块。**上限 maxChars**：超了按 topic 优先级＋更新时间截断。
 * 老大定：user 1,500 字；agent **2,000 字**（2026-11-01 老大：「把你的上限提到 2000，没必要束手束脚的」）。
 * ⭐ topic 有固定顺序（不是按字符排），因为「身份」比「兴趣」该先被看见。
 */
const TOPIC_ORDER = {
  user: ['身份', '专业', '能力', '标准', '方式', '偏好', '关系', '设备', '兴趣'],
  agent: ['红线', '做事', '思考', '毛病', '交接', '能力传说'],
}

export function renderInject(which, { maxChars = which === 'user' ? 1500 : 2000, agentId = DEFAULT_AGENT, title: titleOverride } = {}) {
  const rows = open(which, agentId).prepare(`
    SELECT topic, content FROM memos WHERE status='active' ORDER BY id
  `).all()
  if (!rows.length) return { text: '', chars: 0, kept: 0, dropped: 0 }

  const order = TOPIC_ORDER[which] || []
  const rank = (t) => { const i = order.indexOf(t); return i < 0 ? 99 : i }
  rows.sort((a, b) => rank(a.topic) - rank(b.topic))

  // ⚠️ 3.1：标题可以覆盖。多个 agent 共存时，「## 我该怎么做」这句话对谁都成立，
  //    但读的人分不清这是谁的规矩 —— 调用方给 title 就用它的（例如「## 我该怎么做（codex）」）。
  const title = titleOverride || (which === 'user' ? '## 关于老大' : '## 我该怎么做')
  const lines = [title]
  let used = title.length
  let kept = 0
  for (const r of rows) {
    const line = `- [${r.topic}] ${r.content}`
    if (used + line.length + 1 > maxChars) continue   // 超了就跳过这条，试试下一条（不整段截断）
    lines.push(line)
    used += line.length + 1
    kept++
  }
  return { text: lines.join('\n'), chars: used, kept, dropped: rows.length - kept }
}

/** 统计（给状态页/体检用） */
export function stats(which, agentId = DEFAULT_AGENT) {
  const db = open(which, agentId)
  const all = db.prepare(`SELECT COUNT(*) c FROM memos`).get().c
  const act = db.prepare(`SELECT COUNT(*) c FROM memos WHERE status='active'`).get().c
  return { total: all, active: act, superseded: all - act }
}

// ─────────────── 每个 agent 自己的注入预算（2026-11-18） ───────────────
//
// ⭐ 老大定：「预算跟现在的 8000 统一，能自定义」。
//
// 口径（照架构文档 3 节「每个 Agent 设固定预算」）：
//   · **默认 8000**，跟当前全局那条一致 —— 不设就是跟以前一样，不会因为这次改动
//     让任何人的注入突然变多变少；
//   · **每个 agent 一份**，存在它自己的永久层库里（`settings` 表），换库/换机器跟着它走；
//   · 可自定义：给了就用给的，没给就用 8000；给 0/负数/垃圾 ⇒ 拒（不能拿它当"关掉注入"的暗号，
//     要关注入请用 inject_kind，那是另一件事）。
//
// ⚠️ 为什么不写进主库的 items 或者控制面：这是「这个 agent 自己的设置」，
//    主人跟人设卡是同一个。放进别人的库，就变成"谁都能改我的预算"。
// ⚠️ 为什么不直接用环境变量：环境变量是**整个进程**的，多 agent 共用一个后端进程时，
//    一个变量只能表达一个值 —— 那正好是"分库预算"要解决的反面。

/** 默认注入预算（字符）—— 跟全局那条报警线同值，别处不许再写第二个 8000 */
export const DEFAULT_AGENT_BUDGET = 8000

/** 预算的合法范围。上限防手滑（比如多打一个 0），下限防"等于没给" */
export const BUDGET_MIN = 500
export const BUDGET_MAX = 200000

/**
 * 这个 agent 的注入预算。没设过 ⇒ 默认 8000。
 * @returns {{chars:number, source:'custom'|'default', defaultChars:number, updatedAt:number|null}}
 */
export function getInjectBudget(agentId = DEFAULT_AGENT) {
  const db = open('agent', agentId)
  let row = null
  try { row = db.prepare(`SELECT value, updated_at FROM settings WHERE key='inject_budget_chars'`).get() } catch { row = null }
  if (!row) {
    return { chars: DEFAULT_AGENT_BUDGET, source: 'default', defaultChars: DEFAULT_AGENT_BUDGET, updatedAt: null }
  }
  const n = Number(row.value)
  // ⚠️ 库里被人手改坏了也要能起服务：读不出合理值就当没设，**不抛**
  //    （预算读错最多让注入多几条，抛出去会让整个 /inject 死掉）
  if (!Number.isFinite(n) || n < BUDGET_MIN || n > BUDGET_MAX) {
    return { chars: DEFAULT_AGENT_BUDGET, source: 'default', defaultChars: DEFAULT_AGENT_BUDGET, updatedAt: Number(row.updated_at) || null }
  }
  return { chars: n, source: 'custom', defaultChars: DEFAULT_AGENT_BUDGET, updatedAt: Number(row.updated_at) || null }
}

/**
 * 设这个 agent 的注入预算。
 * @param {number|string} chars 要设成多少（500..200000）
 * @returns {{ok:true, chars:number, previous:number}} 或抛（参数不合法）
 */
export function setInjectBudget(agentId = DEFAULT_AGENT, chars) {
  const n = Number(chars)
  if (!Number.isFinite(n)) throw new Error(`预算要是数字，收到 ${JSON.stringify(chars)}`)
  if (!Number.isInteger(n)) throw new Error(`预算要整数，收到 ${JSON.stringify(chars)}`)
  if (n < BUDGET_MIN) throw new Error(`预算太小：${n}（下限 ${BUDGET_MIN} —— 再小就等于关掉注入了，那该用 inject_kind 表达）`)
  if (n > BUDGET_MAX) throw new Error(`预算太大：${n}（上限 ${BUDGET_MAX}，防手滑多打一个 0）`)
  const db = open('agent', agentId)
  const prev = getInjectBudget(agentId).chars
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES ('inject_budget_chars', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
  `).run(String(n), Date.now())
  return { ok: true, chars: n, previous: prev }
}

/** 清掉自定义预算，回到默认 8000 */
export function clearInjectBudget(agentId = DEFAULT_AGENT) {
  const db = open('agent', agentId)
  const prev = getInjectBudget(agentId).chars
  db.prepare(`DELETE FROM settings WHERE key='inject_budget_chars'`).run()
  return { ok: true, chars: DEFAULT_AGENT_BUDGET, previous: prev }
}

export default {
  open, closeAll, save, find, list, supersede, renderInject, stats,
  getInjectBudget, setInjectBudget, clearInjectBudget, DEFAULT_AGENT_BUDGET,
}