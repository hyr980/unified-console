import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { settleRound } from '../plugin/lib/reminder.js'

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url))
const memoryCheck = '有值得以后找回的结论、踩坑或待办才调用 unified_console_v4 的 pool_write。' +
  '使用当前工作区，跳过重复内容、敏感信息和临时过程。没有值得记的内容或工具不可用，就结束本轮。'

function recordedMemory(input) {
  if (!/^mcp__unified_console_v4__(memory_write|pool_write)$/.test(input.tool_name)) return ''
  const response = input.tool_response
  const result = response?.structuredContent
  if (response?.isError || result?.ok !== true || result.dryRun ||
      result.mode === 'dry-run' || !Number.isInteger(result.id)) return ''
  return input.tool_name.endsWith('__memory_write') && input.tool_input?.domain === 'handover'
    ? 'handover'
    : 'memory'
}

function reminder(input) {
  if (typeof input?.cwd !== 'string' || !isAbsolute(input.cwd) ||
      !input.session_id || !input.turn_id) return {}
  const workspacePath = relative(workspaceRoot, input.cwd)
  if (workspacePath === '..' || workspacePath.startsWith('..' + sep) ||
      isAbsolute(workspacePath)) return {}

  const record = input.hook_event_name === 'PostToolUse' && input.tool_use_id
  const stop = input.hook_event_name === 'Stop' && input.stop_hook_active === false
  if (!record && !stop) return {}

  const dir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'unified-console-state')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'wrapup.db'))
  const session = input.session_id
  const turn = input.turn_id
  try {
    db.exec(`
      PRAGMA busy_timeout = 2000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS tools (
        session TEXT, turn TEXT, call TEXT, kind TEXT, seen INTEGER,
        PRIMARY KEY (session, turn, call)
      );
      CREATE TABLE IF NOT EXISTS gates (
        session TEXT PRIMARY KEY, turn TEXT, worked INTEGER, last_remind INTEGER
      );
    `)
    const gate = db.prepare('SELECT * FROM gates WHERE session = ?').get(session)
    let output = {}
    if (gate?.turn !== turn && record) {
      db.prepare('INSERT OR IGNORE INTO tools VALUES (?, ?, ?, ?, ?)')
        .run(session, turn, input.tool_use_id, recordedMemory(input), Date.now())
    } else if (gate?.turn !== turn && stop) {
      const round = db.prepare(`
        SELECT count(*) AS toolCalls,
               max(kind = 'memory') AS wroteMemory, max(kind = 'handover') AS wroteHandover
        FROM tools WHERE session = ? AND turn = ?
      `).get(session, turn)
      const result = settleRound(round, {
        workedSinceRemind: gate?.worked,
        lastRemindAt: gate?.last_remind,
      })
      db.prepare('INSERT OR REPLACE INTO gates VALUES (?, ?, ?, ?)')
        .run(session, turn, result.nextGate.workedSinceRemind, result.nextGate.lastRemindAt)
      db.prepare('DELETE FROM tools WHERE session = ? OR seen < ?')
        .run(session, Date.now() - 7 * 86400000)
      if (result.remind) {
        const reason = result.code === 'handover' ? '本轮已写交接。' : '最近几轮已完成多次工具操作。'
        output = { decision: 'block', reason: '【统一控制台 · 收尾提醒】' + reason + memoryCheck }
      }
    }
    db.exec('COMMIT')
    return output
  } finally {
    db.close()
  }
}

let output
try {
  output = reminder(JSON.parse(readFileSync(0, 'utf8')))
} catch {
  // A malformed event or unavailable state must not interrupt the turn.
  output = {}
}
process.stdout.write(JSON.stringify(output) + '\n')
