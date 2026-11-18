// 后台维护任务表：消化（冷条目整理提炼）＋ 做梦（静态回看）。
//
// 设计正本：`办公室与记忆库-4.0架构方案.md` §5。这里只落它写明的那些约束，不自己加规矩。
//
// ⚠️ 为什么要有这张表，而不是"到点直接推一条通知"（2026-11-18）：
//    推送是**一次性事件**，而维护工作可能持续几分钟到半小时、可能中途失败、
//    可能那个工作区根本没开。只靠推送的话，"没人在所以没干"和"干完了"在记录上是一样的
//    —— 事后谁都说不清那 100 条冷条目到底消化没消化。
//    表在，就能回答三个问题：这批料有没有人领（state）、谁领着（lease_owner）、
//    上次那个领的人提交回来了没有（attempts + result）。
//
// ⚠️ 为什么任务和通知分两张表、又在**同一个事务**里写（架构 §5 原文要求）：
//    "任务入库了但通知丢了" 和 "通知发了但任务没入库" 都是死局——
//    前者永远没人来领，后者会叫醒一个查不到任务的会话（它只能懵在那里）。
//    ⇒ 一次事务写两行：任务 + 待通知记录。发通知是**之后**的动作，
//      失败了就留着待通知记录等重试，不影响任务本身存在。
//
// ⚠️ 领取凭据（lease_token）为什么不可省：
//    一个任务领取有效期到了，被重派给另一个人；前一个人干到一半回来了，提交结果。
//    没有凭据的话他这一笔会**覆盖**掉新领取者的进度，而且看起来完全正常。
//    有了凭据：他手里那个 token 已经不是当前 token ⇒ 直接拒，并回"你的领取已过期"。
//
// 状态机（架构 §5 的六种）：
//    claimable ──claim──> in_progress ──submit──> pending_apply ──apply──> done
//        ↑                    │                      │
//        └──lease 到期─────────┘                      └──失败──> failed
//        └──cancel──> cancelled（任态可取消）

const HOUR = 3600_000

// ⚠️ 归一化与校验的**正本只有一处**（`shared/identity.mjs`）。这里要用它是因为
//    系统通知要落一个 agent id —— 拼错一个字就会通知到一个不存在的人身上，
//    而且不报错（多了一条没人认领的通知）。
import { normalizeAgentId, isValidAgentId } from '../../../../../shared/identity.mjs'

/** 任务类型。加新类型时**必须**同时给 `candidatesOf` 加一路取料，否则会建出空任务 */
export const KINDS = ['digest', 'dream']

/** 六种状态（架构 §5 原文） */
export const STATES = ['claimable', 'in_progress', 'pending_apply', 'done', 'failed', 'cancelled']

/**
 * 什么算「还开着」（没结束）。同一类型同时只留一件开着的，见 `createTask` 的去重规则。
 * ⚠️ `failed` 不算开着：失败的就是结束了，下一批该能重新建（否则一次失败永久堵死这一类）。
 */
export const OPEN_STATES = ['claimable', 'in_progress', 'pending_apply']

/** 领取有效期默认 30 分钟：消化一批 100 条 + 做梦 20 条都在这以内 */
export const DEFAULT_LEASE_MS = 30 * 60_000

/** 尝试次数上限：超了就判失败，别让一件任务无限重派（架构 §5「单个任务失败进入限次重试」） */
export const MAX_ATTEMPTS = 3

const SCHEMA = `
CREATE TABLE IF NOT EXISTS maint_tasks (
  id            TEXT PRIMARY KEY,          -- 任务 id（带类型前缀，日志里一眼看得出是哪类）
  kind          TEXT NOT NULL,             -- digest / dream
  state         TEXT NOT NULL,             -- 六种之一，见 STATES
  candidates    TEXT NOT NULL,             -- JSON：[{id, version}] 候选主键与版本（版本＝提交时校验用）
  total         INTEGER NOT NULL DEFAULT 0,
  -- 领取
  lease_owner   TEXT,                      -- 谁领着（agent id）
  lease_token   TEXT,                      -- 领取凭据；提交时必须对得上
  lease_until   INTEGER,                   -- 到期时间（ms）；过了就能被重派
  attempts      INTEGER NOT NULL DEFAULT 0,
  -- 去重：同一批料只建一件任务（重复建＝同一条被整理两遍，两次结果还冲突）
  dedupe_key    TEXT,
  result        TEXT,                      -- 提交回来的结构化结果（JSON）
  error         TEXT,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER,
  updated_at    INTEGER NOT NULL
);
-- ⚠️ 唯一性只约束**还开着**的那几件（2026-11-18 实撞）：
--    原来是无条件 UNIQUE(dedupe_key) ⇒ 一批料做完（done）或取消（cancelled）之后，
--    同一个 key 仍然占着索引，下次再建同一批就直接撞 UNIQUE 约束错误。
--    症状是"第二次想整理同一批料，直接报错"，而语义上本该允许（上一批已经结束了）。
--    ⇒ 改成部分索引：只在 claimable/in_progress/pending_apply 之间互斥，
--      跟 OPEN_STATES 是同一句话的两种写法。
CREATE UNIQUE INDEX IF NOT EXISTS idx_maint_dedupe_open ON maint_tasks(dedupe_key)
  WHERE dedupe_key IS NOT NULL AND state IN ('claimable','in_progress','pending_apply');
-- 老的无条件索引（如果装过老版本）要拆掉，否则它还在那儿卡着
DROP INDEX IF EXISTS idx_maint_dedupe;
CREATE INDEX IF NOT EXISTS idx_maint_state ON maint_tasks(state, kind);

-- 待通知：任务入库的**同一事务**里写一行；真正推给插件是之后的事，推失败就留着重试。
--
-- ⚠️⚠️ 为什么要有领取租约和退避（2026-11-18 GPT 评审第 3、4 条）：
--    原来这张表只有 delivered_at + attempts + last_error，等于「记了一笔失败，但没有下一步」：
--      ① **重复拉取挡不住**：pending 是"还没投过的全给我"，插件三个入口同时来就各拿一份，
--         同一批通知被投两遍。插件侧单飞只能挡住自己那一个进程，换个进程/重启就没了。
--      ② **失败没有退避**：attempts+1 之后仍然是 pending，下一轮轮询（60 秒）立刻重试。
--         对着一个"永远投不出去"的宿主，这是每 60 秒捶一次，日志刷屏而无进展。
--      ③ **成功但回执丢了会重投**：prompt 成功、回执 POST 失败 ⇒ 状态仍是 pending
--         ⇒ 下一轮又投一遍。要能认出"这一条已经被同一个领取者领走过"，
--         所以列表要带上 notify_token，回执必须原样带回。
--    ⇒ 加三组字段：
--      claim（lease_owner/notify_token/lease_until）＝ 谁领走了、凭据、到期
--      schedule（last_attempt_at/next_attempt_at）＝ 上次什么时候试、下次什么时候再试
--      error_code ＝ 结构化失败原因（宿主没起 / 没会话 / 超时 …），一眼看出该修哪
--    ⚠️ paused 是**人工叫停**：宿主坏了不值得每轮捶它，修好之前先挂着，任务本身留着。
CREATE TABLE IF NOT EXISTS maint_notify (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  delivered_at INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
);
CREATE INDEX IF NOT EXISTS idx_maint_notify_pending ON maint_notify(delivered_at, id);

-- 系统通知：**通知别人去看自己的永久层**（2026-11-18 老大定）。
--
-- ⚠️ 为什么不走办公室消息：专用维护工作区**没绑办公室会话**，office_send 要从那边发
--    就得先有一条绑定 —— 多绕两圈，而且"维护任务的产物"本来就不是办公消息。
--    正确的分工是：我弄完了对系统说一声"弄完了"，**由系统去叫**她们自己来看。
--
-- ⚠️ 为什么不替她们写：永久层里是红线与人设，是谁的东西就该谁写
--    （用 fish 的身份写 codex 的永久层曾经真的成功过，2026-11-18 修掉了）。
--    这里只递一句话：「你的永久层可能要加东西，来自己看看」。
--
-- ⚠️ 她不在就**留着**（2026-11-18 老大定）：通知不设过期、不因为"叫过没应"就扔。
--    等她自己过来时，pendingNotices 一次把没看的全给她。所以这里只有 delivered_at
--    （系统叫过没叫过，是投递状态）和 acked_at（她看过没看过），**没有过期字段**。
CREATE TABLE IF NOT EXISTS agent_notices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id     TEXT NOT NULL,             -- 该来看的人
  from_agent   TEXT,                      -- 谁提的（维护会话）
  task_id      TEXT,                      -- 哪件维护任务牵出来的（可空：手工通知）
  kind         TEXT NOT NULL DEFAULT 'permanent-layer',
  text         TEXT NOT NULL,             -- 一句话，给人看的
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER,                   -- 系统"叫过了"
  acked_at     INTEGER                    -- 她"看过了"
);
CREATE INDEX IF NOT EXISTS idx_notices_agent ON agent_notices(agent_id, acked_at);
CREATE INDEX IF NOT EXISTS idx_notices_pending ON agent_notices(delivered_at, id);
`

export function ensureTasks(db) {
  db.exec(SCHEMA)
  migrateNotify(db)
}

/**
 * 迁移：老库的 `maint_notify` 只有 delivered_at/attempts/last_error（4.0 初期）。
 * ⚠️ 只在真缺的时候 ALTER —— 新库由 SCHEMA 一次建好，走不到这里。
 * ⚠️ 新列全部可空、有默认值：老行为（不排期、不领取）继续成立，
 *    不让"加字段"变成"加字段必须同时改所有调用方"。
 */
function migrateNotify(db) {
  try {
    const cols = db.prepare('PRAGMA table_info(maint_notify)').all().map((c) => c.name)
    const add = (name, ddl) => { if (!cols.includes(name)) db.exec(`ALTER TABLE maint_notify ADD COLUMN ${ddl}`) }
    add('lease_owner', 'lease_owner TEXT')                    // 谁领走的（宿主/插件身份）
    add('notify_token', 'notify_token TEXT')                  // 领取凭据；回执必须带回
    add('lease_until', 'lease_until INTEGER')                 // 到期就能被别人领
    add('last_attempt_at', 'last_attempt_at INTEGER')
    add('next_attempt_at', 'next_attempt_at INTEGER')         // null＝立刻可试
    add('error_code', 'error_code TEXT')                      // 'no-session' / 'timeout' / 'host-down' …
    add('paused', 'paused INTEGER NOT NULL DEFAULT 0')        // 人工叫停
  } catch { /* 表刚建好、或者库是只读的：都不该挡住整个任务系统 */ }
}

// ───────────────────────── 取料 ─────────────────────────

/**
 * 消化任务的取料：竞争档里**实时**热度掉到 sinkPct 以下的活跃条目。
 *
 * ⚠️ 必须用 `realtimeSunk`（那个函数是"实时热度"的唯一正本）：
 *    直接读 `heat.heat_pct < 30` 会**恒回 0 条** —— 2026-11-09 实测全库最小 40，
 *    因为 heat_pct 是上次结算时贴的静态值，不会自己掉。这条坑在 lifecycle.mjs 里记过，
 *    摘要生成那条路已经踩过一次，这里不重复踩。
 *
 * @returns {Array<{id:number, version:number, title:string, heat:number}>}
 */
export function digestCandidates(db, opts = {}) {
  const { realtimeSunk } = opts.lifecycle
  const rows = realtimeSunk(db, { now: opts.now, sinkPct: opts.sinkPct, poolOnly: true, activeOnly: true })
  const take = Math.max(1, Number(opts.limit || 100))
  const picked = rows.slice(0, take)
  if (!picked.length) return []
  // 版本要现读：候选里不带版本，提交时就没法做"我读的这一版还算数吗"的校验
  const ids = picked.map((r) => Number(r.id))
  const ph = ids.map(() => '?').join(',')
  const ver = new Map(db.prepare(`SELECT id, version FROM items WHERE id IN (${ph})`).all(...ids).map((r) => [Number(r.id), Number(r.version || 1)]))
  return picked.map((r) => ({ id: Number(r.id), version: ver.get(Number(r.id)) ?? 1, title: r.title || '', heat: r.heat }))
}

/**
 * 做梦任务的取料：静态热/冷层抽少量，优先轮换久未使用和久未复核的条目。
 * 复用 nightly 的 `sampleCold`（"最久没被看见优先 + 池内随机"那条判据是实测调出来的，别另写一份）。
 */
export function dreamCandidates(db, opts = {}) {
  const { nightly } = opts
  const rows = nightly.sampleCold(db, { uptimeMs: Number(opts.uptimeMs || 0), top: Number(opts.limit || 20) })
  if (!rows.length) return []
  const ids = rows.map((r) => Number(r.id))
  const ph = ids.map(() => '?').join(',')
  const ver = new Map(db.prepare(`SELECT id, version FROM items WHERE id IN (${ph})`).all(...ids).map((r) => [Number(r.id), Number(r.version || 1)]))
  return rows.map((r) => ({ id: Number(r.id), version: ver.get(Number(r.id)) ?? 1, title: r.title || '', idleHours: r.idleHours }))
}

// ───────────────────────── 建任务 ─────────────────────────

function newId(kind, now) {
  // 时间前缀 + 随机尾巴：日志里按 id 排序就是按时间排序，排查时省一步
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `${kind}-${stamp}-${Math.random().toString(36).slice(2, 8)}`
}

/** 候选集合的指纹：同一批料 ⇒ 同一个 dedupe_key ⇒ 不会建出两件任务 */
export function batchKey(kind, candidates) {
  const ids = candidates.map((c) => `${c.id}@${c.version}`).sort().join(',')
  let h = 0
  for (let i = 0; i < ids.length; i++) h = (h * 31 + ids.charCodeAt(i)) | 0
  return `${kind}:${candidates.length}:${(h >>> 0).toString(36)}`
}

/**
 * 建一件任务（**连待通知一起**，同一个事务）。
 *
 * 去重规则：**同一类型同时只留一件开着的**（claimable / in_progress / pending_apply）。
 *
 * ⚠️ 为什么不是「按这批候选的指纹去重」（第一版那么写的，当场被自己的验收打回）：
 *    做梦的取料是**随机抽样**（`sampleCold` 那一套：最久没被看见优先 + 池内随机）。同一份库
 *    连调两次，抽出来的 id 集合就不一样 ⇒ 指纹不一样 ⇒ 每次调用都"合法地"新建一件。
 *    症状是每小时多一件做梦任务，谁都不报错，而队列越堆越长、同一批条目被反复复核。
 *    ⇒ 判据换成「这一类现在还有没有人没干完」，跟候选长什么样无关。
 *
 * @returns {{ok:true, task:object, created:boolean}}
 */
export function createTask(db, { kind, candidates, now = Date.now(), note = '' } = {}) {
  ensureTasks(db)
  if (!KINDS.includes(kind)) throw new Error(`不认识的任务类型：${kind}`)
  const list = Array.isArray(candidates) ? candidates : []
  if (!list.length) throw new Error('候选是空的：建任务没意义（会建出一个"去整理 0 条"的任务）')

  // ① 这类还有开着的 ⇒ 直接回那一件，不新建
  const openRow = db.prepare(
    `SELECT * FROM maint_tasks WHERE kind = ? AND state IN (${OPEN_STATES.map(() => '?').join(',')})
     ORDER BY created_at DESC LIMIT 1`,
  ).get(kind, ...OPEN_STATES)
  if (openRow) return { ok: true, task: parseTask(openRow), created: false }

  // ② 同一批料也别重复建 —— 但**只看还开着的那几件**
  //
  // ⚠️ 2026-11-18 实撞：原来判的是 `dup.state !== 'cancelled'`，于是**已做完（done）**的
  //    那一批仍然挡着 ⇒ 同一批料第二次要整理时 `create` 直接返回那件旧的 done 任务，
  //    调用方拿去 claim 必然失败（done 不能领），报错却像"领取坏了"。
  //    语义上：一批料干完了，就不该再占着这个名字。
  const dedupeKey = batchKey(kind, list)
  const dup = db.prepare('SELECT * FROM maint_tasks WHERE dedupe_key = ?').get(dedupeKey)
  if (dup && OPEN_STATES.includes(dup.state)) return { ok: true, task: parseTask(dup), created: false }

  const id = newId(kind, now)
  const payload = JSON.stringify(list.map((c) => ({ id: c.id, version: c.version })))
  db.exec('BEGIN')
  try {
    db.prepare(`
      INSERT INTO maint_tasks (id, kind, state, candidates, total, dedupe_key, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(id, kind, 'claimable', payload, list.length, dedupeKey, now, now)
    db.prepare('INSERT INTO maint_notify (task_id, kind, created_at) VALUES (?,?,?)').run(id, kind, now)
    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* 已经自己回滚了 */ }
    throw e
  }
  return { ok: true, task: parseTask(db.prepare('SELECT * FROM maint_tasks WHERE id = ?').get(id)), created: true, note }
}

function parseTask(r) {
  if (!r) return null
  let cands = []
  try { cands = JSON.parse(r.candidates || '[]') } catch { cands = [] }
  return {
    id: r.id, kind: r.kind, state: r.state,
    total: Number(r.total || 0),
    candidates: cands,
    leaseOwner: r.lease_owner || null,
    leaseUntil: r.lease_until == null ? null : Number(r.lease_until),
    attempts: Number(r.attempts || 0),
    result: r.result ? safeJson(r.result) : null,
    error: r.error || null,
    createdAt: Number(r.created_at),
    startedAt: r.started_at == null ? null : Number(r.started_at),
    finishedAt: r.finished_at == null ? null : Number(r.finished_at),
    updatedAt: Number(r.updated_at),
    // 有几条、什么类型 —— 推送过去只需要这两个（架构 §5「只带任务 ID 和类型」）
  }
}

function safeJson(s) { try { return JSON.parse(s) } catch { return String(s) } }

// ───────────────────────── 读 ─────────────────────────

export function listTasks(db, { state = null, kind = null, limit = 50 } = {}) {
  ensureTasks(db)
  const where = []
  const args = []
  if (state) { where.push('state = ?'); args.push(state) }
  if (kind) { where.push('kind = ?'); args.push(kind) }
  const sql = `SELECT * FROM maint_tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY created_at DESC LIMIT ?`
  return db.prepare(sql).all(...args, Math.min(Number(limit) || 50, 500)).map(parseTask)
}

export function getTask(db, id) {
  ensureTasks(db)
  return parseTask(db.prepare('SELECT * FROM maint_tasks WHERE id = ?').get(String(id)))
}

/**
 * 「看一眼有哪些待投的」—— **纯读，不改任何状态**。
 *
 * ⚠️⚠️ 为什么必须和「领取」分开（2026-11-18）：
 *    验收脚本、界面上看状态、排障，都是"看一眼"；如果看一眼就算领取，
 *    查询这个动作本身就会把通知锁走，把真正该投的插件挡在外面。
 *    ⇒ 想拿到投递资格必须走 `claimNotifications`（POST）。
 *
 * 过滤条件四句（与 claim 保持一致，别各写一份）：
 *   ① 还没投成功 ② 没被人工叫停 ③ 现在能试（没排期，或退避已过） ④ 没被别人领走
 */
export function pendingNotifications(db, { limit = 20, now = Date.now() } = {}) {
  ensureTasks(db)
  return db.prepare(`
    SELECT n.*, t.total, t.state FROM maint_notify n
    JOIN maint_tasks t ON t.id = n.task_id
    WHERE n.delivered_at IS NULL
      AND (t.state = 'claimable' OR (t.state = 'in_progress' AND t.lease_until < ?))
      AND COALESCE(n.paused, 0) = 0
      AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= ?)
      AND (n.lease_until IS NULL OR n.lease_until <= ?)
    ORDER BY n.id LIMIT ?
  `).all(now, now, now, Math.min(Number(limit) || 20, 200))
}

export const DEFAULT_NOTIFY_LEASE_MS = 10 * 60_000

/**
 * 领取待投通知：**原子**，每条打上 `notify_token` + 到期时间。
 *
 * ⚠️ 为什么不能"先查后改"：中间隔着事件循环，两个宿主/三个入口同时来
 *    就会都领到同一条 ⇒ 同一件事被投两遍。这里用带条件的 UPDATE，
 *    `changes===1` 才算真领到。
 *
 * ⚠️ 调用方拿到 `notify_token` 后**必须在回执里原样带回**（见 markNotified）：
 *    带不回来或对不上，说明这份已经被别人接手了，不能覆盖别人的进度。
 */
export function claimNotifications(db, { limit = 20, owner = null, leaseMs = DEFAULT_NOTIFY_LEASE_MS, now = Date.now() } = {}) {
  ensureTasks(db)
  const candidates = pendingNotifications(db, { limit, now })
  if (!candidates.length) return []

  const out = []
  for (const c of candidates) {
    const token = `nt-${c.id}-${now}-${Math.random().toString(36).slice(2, 8)}`
    const until = now + Math.max(60_000, Number(leaseMs) || DEFAULT_NOTIFY_LEASE_MS)
    const upd = db.prepare(`
      UPDATE maint_notify
      SET lease_owner = ?, notify_token = ?, lease_until = ?
      WHERE id = ? AND delivered_at IS NULL AND COALESCE(paused, 0) = 0
        AND EXISTS (
          SELECT 1 FROM maint_tasks t WHERE t.id = maint_notify.task_id
            AND (t.state = 'claimable' OR (t.state = 'in_progress' AND t.lease_until < ?))
        )
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        AND (lease_until IS NULL OR lease_until <= ?)
    `).run(owner, token, until, c.id, now, now, now)
    if (upd.changes !== 1) continue        // 刚被别人抢走，跳过这条
    const row = db.prepare(`
      SELECT n.*, t.total, t.state FROM maint_notify n
      LEFT JOIN maint_tasks t ON t.id = n.task_id
      WHERE n.id = ?
    `).get(c.id)
    if (row) out.push(row)
  }
  return out
}

/**
 * 报一次投递结果。
 *
 * ⚠️ 2026-11-18 扩（GPT 评审第 3、4 条）：
 *    ① **凭据要对得上**：`notifyToken` 给了就必须匹配当前 `notify_token`，
 *       否则是"你手里的领取已经过期/被别人接手了" ⇒ 拒（`stale-lease`），不改状态。
 *    ② **失败要排下次**：按 attempts 做指数退避（1/2/4 分钟，封顶 30 分钟），
 *       并且**释放租约**让它下轮能被（自己或别人）领到。
 *    ③ **error_code** 存结构化原因，`last_error` 存原文（给人看的）。
 *    ④ 超 MAX_ATTEMPTS 仍失败 ⇒ **paused**，别每 60 秒捶一个坏宿主；
 *       任务本身不动，修好后人工 `pauseNotification(id, false)` 恢复。
 */
export const NOTIFY_BACKOFF_STEPS_MS = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000]
/** 通知最多试几次就停下等人（约 45 分钟）。⚠️ 比任务的 MAX_ATTEMPTS 宽：
 *  任务的 3 次是「别把同一批料重派无限次」，通知的失败大多是宿主不在——那是临时状态，
 *  多给几轮；但也不能无限，否则一个坏宿主会一直被捶。 */
export const NOTIFY_MAX_ATTEMPTS = 6

export function markNotified(db, notifyId, {
  ok, error = null, errorCode = null, notifyToken = null, now = Date.now(),
} = {}) {
  ensureTasks(db)
  const id = Number(notifyId)
  const cur = db.prepare('SELECT * FROM maint_notify WHERE id = ?').get(id)
  if (!cur) return { ok: false, code: 'not-found' }
  if (notifyToken && cur.notify_token && String(notifyToken) !== String(cur.notify_token)) {
    return { ok: false, code: 'stale-lease', error: '领取凭据对不上：这份已经被别人领走或已过期' }
  }

  if (ok) {
    db.prepare(`
      UPDATE maint_notify
      SET delivered_at = ?, attempts = attempts + 1, last_error = NULL, error_code = NULL,
          last_attempt_at = ?, next_attempt_at = NULL, lease_owner = NULL, notify_token = NULL, lease_until = NULL
      WHERE id = ?
    `).run(now, now, id)
    return { ok: true }
  }

  const attempts = Number(cur.attempts || 0) + 1
  const step = NOTIFY_BACKOFF_STEPS_MS[Math.min(attempts - 1, NOTIFY_BACKOFF_STEPS_MS.length - 1)]
  const next = now + step
  const giveUp = attempts >= NOTIFY_MAX_ATTEMPTS
  db.prepare(`
    UPDATE maint_notify
    SET attempts = ?, last_error = ?, error_code = ?, last_attempt_at = ?, next_attempt_at = ?,
        lease_owner = NULL, notify_token = NULL, lease_until = NULL,
        paused = CASE WHEN ? THEN 1 ELSE COALESCE(paused, 0) END
    WHERE id = ?
  `).run(attempts, String(error || '').slice(0, 300), errorCode ? String(errorCode).slice(0, 60) : null,
    now, next, giveUp ? 1 : 0, id)
  return { ok: true, attempts, nextAttemptAt: next, paused: giveUp }
}

/** 人工叫停／恢复一条通知的投递（宿主坏了先别捶它，任务本身留着） */
export function pauseNotification(db, notifyId, paused = true, { now = Date.now() } = {}) {
  ensureTasks(db)
  const r = db.prepare(`
    UPDATE maint_notify SET paused = ?, lease_owner = NULL, notify_token = NULL, lease_until = NULL,
      next_attempt_at = CASE WHEN ? = 0 THEN NULL ELSE next_attempt_at END
    WHERE id = ?
  `).run(paused ? 1 : 0, paused ? 1 : 0, Number(notifyId))
  return { ok: r.changes === 1, changes: r.changes, now }
}

// ───────────────────────── 领取（原子） ─────────────────────────

/**
 * 领一件任务。**原子**：靠一条带条件的 UPDATE，`changes===1` 才算领到。
 *
 * ⚠️ 为什么不能"先 SELECT 看是不是 claimable，再 UPDATE"：
 *    中间隔着事件循环，两个人同时来就是都看到 claimable、都 UPDATE 成功 ⇒ 同一批料被整理两遍。
 *    这种 bug 在单机测试里几乎撞不出来，真撞上时表现是"库里有两条互相矛盾的整理结果"。
 *
 * 可领的两种：
 *   ① 从没被领过的（state='claimable'）
 *   ② 领了但过期了（state='in_progress' 且 lease_until < now）—— 架构 §5「到期可重派」
 *
 * @param {string} taskId 不给就随便挑一件最老的 claimable
 * @returns {{ok:true, task:object} | {ok:false, code:string, error:string}}
 */
export function claimTask(db, { taskId = null, owner, ttlMs = DEFAULT_LEASE_MS, now = Date.now() } = {}) {
  ensureTasks(db)
  const who = String(owner || '').trim()
  if (!who) return { ok: false, code: 'no-owner', error: '领取必须说清是谁领的（lease_owner）' }

  const pick = taskId
    ? db.prepare('SELECT * FROM maint_tasks WHERE id = ?').get(String(taskId))
    : db.prepare(`SELECT * FROM maint_tasks
                  WHERE state = 'claimable' OR (state = 'in_progress' AND lease_until < ?)
                  ORDER BY created_at LIMIT 1`).get(now)
  if (!pick) return { ok: false, code: 'no-task', error: '没有可领的任务' }

  const token = `${who}.${now.toString(36)}.${Math.random().toString(36).slice(2, 10)}`
  const until = now + Math.max(60_000, Number(ttlMs) || DEFAULT_LEASE_MS)

  // 一条语句同时表达"能领"和"领给它" —— 条件与状态转移写在同一处，没有中间态
  const r = db.prepare(`
    UPDATE maint_tasks
       SET state = 'in_progress', lease_owner = ?, lease_token = ?, lease_until = ?,
           attempts = attempts + 1, started_at = COALESCE(started_at, ?), updated_at = ?
     WHERE id = ?
       AND (state = 'claimable' OR (state = 'in_progress' AND lease_until < ?))
  `).run(who, token, until, now, now, pick.id, now)

  if (Number(r.changes || 0) !== 1) {
    // 走到这里说明有人抢先了（或这一件刚被取消/做完）
    const cur = db.prepare('SELECT state, lease_owner, lease_until FROM maint_tasks WHERE id = ?').get(pick.id)
    return {
      ok: false, code: 'not-claimable',
      error: `这件现在领不了（state=${cur?.state}，当前领取者=${cur?.lease_owner || '无'}）`,
    }
  }

  const task = getTask(db, pick.id)
  // 超过次数上限 ⇒ 直接判失败，别让人一遍遍领回来（架构 §5「限次重试」）
  if (task.attempts > MAX_ATTEMPTS) return { ok: false, code: 'too-many-attempts', error: `这件已经试过 ${task.attempts} 次`, task }
  return { ok: true, task, token }
}

/**
 * 交结果。凭据不对 ⇒ 409（"你手上的领取已经过期"），**绝不覆盖**新领取者的进度。
 */
export function submitTask(db, { taskId, token, result = null, now = Date.now() } = {}) {
  ensureTasks(db)
  const row = db.prepare('SELECT * FROM maint_tasks WHERE id = ?').get(String(taskId))
  if (!row) return { ok: false, code: 'no-task', error: `没有这件任务：${taskId}` }

  if (!token || String(token) !== String(row.lease_token || '')) {
    return {
      ok: false, code: 'stale-claim', status: 409,
      error: '领取凭据不对：这件任务已经被重派（或你那次领取已过期），这次提交不覆盖别人的进度',
      current: { state: row.state, leaseOwner: row.lease_owner || null, leaseUntil: row.lease_until || null },
    }
  }
  if (row.state !== 'in_progress') {
    return { ok: false, code: 'bad-state', error: `这件现在是 ${row.state}，交不了结果` }
  }

  db.prepare(`
    UPDATE maint_tasks SET state = 'pending_apply', result = ?, updated_at = ?
     WHERE id = ? AND lease_token = ?
  `).run(JSON.stringify(result == null ? null : result), now, String(taskId), String(token))
  return { ok: true, task: getTask(db, taskId) }
}

/**
 * 认了：待应用 → 已完成（真把改动写进库之后才调它）。
 *
 * ⭐ 4.0（2026-11-18 老大定）：完成时**顺手给需要通知的 agent 留系统通知**。
 *    「你弄完了直接给系统说你弄完了，让系统去叫」——所以 `notify` 是 complete 的参数，
 *    不是另一个动作：调用方不该记得"先 complete 再 notify"，漏一步就没人被叫。
 *
 * @param {string[]} notify 该来看自己永久层的人（agent id）
 * @param {string} reason   通知文案（不给就按任务类型生成一句）
 */
export function completeTask(db, { taskId, now = Date.now(), note = '', notify = [], reason = null } = {}) {
  ensureTasks(db)
  const r = db.prepare(`UPDATE maint_tasks SET state = 'done', finished_at = ?, updated_at = ?
                        WHERE id = ? AND state IN ('pending_apply','in_progress')`)
    .run(now, now, String(taskId))
  if (Number(r.changes || 0) !== 1) return { ok: false, code: 'bad-state', error: '这件不是待应用／进行中，不能标完成' }

  const list = (Array.isArray(notify) ? notify : [])
    .map((x) => normalizeAgentId(x))
    .filter((x) => x && isValidAgentId(x))
  const notices = []
  for (const who of [...new Set(list)]) {
    notices.push(pushNotice(db, {
      agentId: who, fromAgent: null, taskId: String(taskId),
      text: reason || `维护任务 ${taskId} 弄完了：你的永久层里可能有该加的东西，来自己看看想加什么（别等别人替你写）`,
      now,
    }))
  }
  return { ok: true, task: getTask(db, taskId), note, notices }
}

// ───────────────────────── 系统通知（通知她来看自己的永久层） ─────────────────────────

/**
 * 留一条系统通知。**只递话，不代写**：永久层是谁的就该谁写。
 * @returns {{id:number, agentId:string, text:string}}
 */
export function pushNotice(db, { agentId, fromAgent = null, taskId = null, kind = 'permanent-layer', text, now = Date.now() } = {}) {
  ensureTasks(db)
  const who = normalizeAgentId(agentId)
  if (!who || !isValidAgentId(who)) throw new Error(`通知要有收件人：${JSON.stringify(agentId)}`)
  const t = String(text || '').trim()
  if (!t) throw new Error('通知内容不能是空的')
  const info = db.prepare(`
    INSERT INTO agent_notices (agent_id, from_agent, task_id, kind, text, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(who, fromAgent ? String(fromAgent) : null, taskId ? String(taskId) : null, String(kind), t.slice(0, 500), now)
  return { id: Number(info.lastInsertRowid), agentId: who, text: t }
}

/** 某人还没看的通知（她进会话时系统喂给她的就是这份） */
export function pendingNotices(db, { agentId, limit = 20 } = {}) {
  ensureTasks(db)
  const who = normalizeAgentId(agentId)
  return db.prepare(`
    SELECT * FROM agent_notices WHERE agent_id = ? AND acked_at IS NULL
    ORDER BY id DESC LIMIT ?
  `).all(who, Math.min(Number(limit) || 20, 100))
}

/** 系统该叫但还没叫的（后台把这份取走、挨个叫醒，然后 markNoticed） */
export function undeliveredNotices(db, { limit = 20 } = {}) {
  ensureTasks(db)
  return db.prepare(`
    SELECT * FROM agent_notices WHERE delivered_at IS NULL ORDER BY id LIMIT ?
  `).all(Math.min(Number(limit) || 20, 200))
}

export function markNoticed(db, noticeId, { ok = true, now = Date.now() } = {}) {
  ensureTasks(db)
  if (ok) db.prepare('UPDATE agent_notices SET delivered_at = ? WHERE id = ?').run(now, Number(noticeId))
}

/** 她看过了（"我知道了"）。不给 id 就把这个人的全部标记为已看。 */
export function ackNotices(db, { agentId, noticeId = null, now = Date.now() } = {}) {
  ensureTasks(db)
  if (noticeId != null) {
    const r = db.prepare('UPDATE agent_notices SET acked_at = ? WHERE id = ? AND acked_at IS NULL').run(now, Number(noticeId))
    return { acked: Number(r.changes || 0) }
  }
  const who = normalizeAgentId(agentId)
  const r = db.prepare('UPDATE agent_notices SET acked_at = ? WHERE agent_id = ? AND acked_at IS NULL').run(now, who)
  return { acked: Number(r.changes || 0) }
}

/** 报失败（带原因）。凭据可选：领取者自己报要凭据，后台判超时不需要。 */
export function failTask(db, { taskId, token = null, error = '', now = Date.now(), requeue = false } = {}) {
  ensureTasks(db)
  const row = db.prepare('SELECT * FROM maint_tasks WHERE id = ?').get(String(taskId))
  if (!row) return { ok: false, code: 'no-task', error: `没有这件任务：${taskId}` }
  if (token != null && String(token) !== String(row.lease_token || '')) {
    return { ok: false, code: 'stale-claim', status: 409, error: '领取凭据不对，这次报失败不算你的' }
  }
  // requeue：还能再试就回到可领（保留 lease_owner 作痕迹，清掉凭据）
  const next = requeue && Number(row.attempts || 0) < MAX_ATTEMPTS ? 'claimable' : 'failed'
  db.prepare(`
    UPDATE maint_tasks SET state = ?, error = ?, lease_token = NULL, lease_until = NULL,
           updated_at = ?, finished_at = CASE WHEN ? = 'failed' THEN ? ELSE finished_at END
     WHERE id = ?
  `).run(next, String(error || '').slice(0, 500), now, next, now, String(taskId))
  return { ok: true, task: getTask(db, taskId), state: next }
}

export function cancelTask(db, { taskId, now = Date.now(), reason = '' } = {}) {
  ensureTasks(db)
  const r = db.prepare(`
    UPDATE maint_tasks SET state = 'cancelled', error = ?, lease_token = NULL, lease_until = NULL,
           updated_at = ?, finished_at = ?
     WHERE id = ? AND state NOT IN ('done','cancelled')
  `).run(String(reason || '').slice(0, 300), now, now, String(taskId))
  if (Number(r.changes || 0) !== 1) return { ok: false, code: 'bad-state', error: '这件已经完成或已取消' }
  return { ok: true, task: getTask(db, taskId) }
}

/**
 * 把过期的领取放回可领（架构 §5「到期可重派」）。
 * ⚠️ 只把**状态**放回去，`lease_token` 留着不清 —— 旧领取者迟到的提交靠它被拒，
 *    清掉就分不出"这个 token 是旧的"还是"这件压根没人领过"了。
 */
export function expireLeases(db, { now = Date.now() } = {}) {
  ensureTasks(db)
  const r = db.prepare(`
    UPDATE maint_tasks SET state = 'claimable', lease_owner = NULL, lease_until = NULL, updated_at = ?
     WHERE state = 'in_progress' AND lease_until IS NOT NULL AND lease_until < ?
  `).run(now, now)
  return { expired: Number(r.changes || 0) }
}

export function taskStats(db) {
  ensureTasks(db)
  const rows = db.prepare('SELECT kind, state, COUNT(*) c FROM maint_tasks GROUP BY kind, state').all()
  const out = {}
  for (const r of rows) {
    out[r.kind] = out[r.kind] || {}
    out[r.kind][r.state] = Number(r.c)
  }
  return out
}

export default {
  KINDS, STATES, DEFAULT_LEASE_MS, MAX_ATTEMPTS,
  ensureTasks, digestCandidates, dreamCandidates, batchKey, createTask,
  listTasks, getTask, pendingNotifications, markNotified,
  claimTask, submitTask, completeTask, failTask, cancelTask, expireLeases, taskStats,
}
