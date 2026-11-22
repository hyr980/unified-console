import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, snapshotFileFor, statePaths } from '../lib/config.mjs'
import {
  checkServicesAndEnsure,
  claimQueuedWakesForSession,
  confirmHookDelivery,
  consumeWrapupReminder,
  evaluateWrapupReminder,
  fetchAndFreezeSnapshot,
  fetchMoodTextForTurn,
  flushEmotionRound,
  recordToolResult,
  registerAgent,
  registerSession,
  resolveBinding,
  resolveEffectiveHostPort,
  updateTurnSession,
} from '../lib/core.mjs'
import { defaultTurnsState, logDiag, readJson } from '../lib/state.mjs'
// ⭐ B 站私信自动交接（2026-11-22）—— 判据层照 DSH 那份移过来，一字不改；
//    用量读取是本宿主独有的（没有 tokenMeter，只能读会话库的 protobuf）。
import { biliAutoReminderText, handoverLabelFor, judgeThreshold, pickBiliImWakes } from '../lib/bili-auto-handover.mjs'
import { readContextUsage } from '../lib/ctx-usage.mjs'

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function formatQueuedWakeMessage(items) {
  const lines = [
    `[Unified Console 4.0 办公室通知] 收到 ${items.length} 条定向到当前绑定会话的提醒（仅含事件编号与寻址字段，正式正文请通过统一 MCP 读取）：`,
  ]
  for (const it of items) {
    lines.push(`- eventId=${it.eventId || it.id} kind=${it.kind} msgId=${it.msgId ?? '-'} seq=${it.seq ?? '-'} sessionId=${it.sessionId} bindingVersion=v${it.bindingVersion ?? '-'} receivedAt=${it.receivedAt}`)
  }
  lines.push('请调用 MCP 工具 `office_call(tool="read_messages")` 或 `office_members` 读取办公室正式正文与任务账本。')
  return lines.join('\n')
}

/**
 * B 站私信自动交接：这批唤醒里有 B 站私信时，判用量，到阈值就返回该注入的那句话。
 *
 * @returns {Promise<string>} 要注入的提醒文本；空串＝不用提醒
 *
 * ⚠️ 与 DSH 侧的差别只有两处，其余判据完全相同：
 *   ① **数据来源**：DSH 从 `ctx.get('tokenMeter')` 拿用量；
 *      这边没有那个接口，只能读会话库的 protobuf（`lib/ctx-usage.mjs`）。
 *   ② **唤醒是批量的**：这边一次可能领到几条，要先用 `pickBiliImWakes` 筛一遍。
 *
 * ⚠️ 拿不到用量 ⇒ **不提醒**（不猜）。这条与 DSH 逐字一致：
 *    宁可少提醒一次，也不能凭猜报个假百分比去触发换会话。
 *
 * ⚠️ 连续计数要**落盘**（按工作区分桶）。不落盘的话钩子进程一退就忘，
 *    永远打"第 1 次"的标签 —— 那正是 README §3 要区分的东西。
 */
async function maybeBiliAutoReminder(cfg, { sessionId, wakes }) {
  if (!cfg.biliAutoHandover) return ''
  const bili = pickBiliImWakes(wakes || [])
  if (!bili.length) return ''

  // 用量：读会话库。读不到就是 null（判据层会当 known:false，不提醒）
  const usage = readContextUsage(sessionId, { conversationsDir: cfg.conversationsDir || undefined })
  const verdict = judgeThreshold(usage, cfg.biliAutoThresholdPercent)

  // 诊断留痕：为什么提醒 / 为什么没提醒，事后都能查（与 DSH 的 remindDiag 同一个用途）
  logDiag(cfg, verdict.known ? 'bili_auto_judged' : 'bili_auto_no_pressure', {
    sessionId,
    eventIds: bili.map((w) => w.eventId),
    known: verdict.known,
    percent: verdict.percent,
    reached: verdict.reached,
    threshold: cfg.biliAutoThresholdPercent,
    switch: cfg.biliAutoSwitch !== false,
  })
  if (!verdict.known || !verdict.reached) return ''

  // 工作区：本条轮次的 workspace 在 hook.mjs 主流程里已算出，这里现取一次
  // （钩子进程每次都是新进程，不缓存 —— 缓存反而会在换工作区后给出旧值）
  const ws = await resolveWorkspaceForChain(cfg, sessionId)
  const chain = readChain(cfg, ws)
  const labeled = handoverLabelFor({ done: chain.done }) !== ''
  return biliAutoReminderText({ labeled, switch: cfg.biliAutoSwitch !== false })
}

/**
 * 连续自动交接的落盘状态：`<stateDir>/bili-auto-chain.json`。
 * 形状 `{ "<工作区小写路径>": { done: number, at: iso } }` —— 与 DSH 侧同构，
 * 方便以后两边对着看。
 */
function chainFilePath(cfg) {
  return join(statePaths(cfg).stateDir, 'bili-auto-chain.json')
}

function readChain(cfg, workspace) {
  const all = readJson(chainFilePath(cfg), {})
  const key = String(workspace || '').toLowerCase()
  const row = all && typeof all === 'object' ? all[key] : null
  return { done: Number(row && row.done) || 0, workspace: String(workspace || '') }
}

/**
 * 工作区从哪来：绑定记录 → 会话登记。
 * ⚠️ 两路都取不到就返回空串 —— 那时计数会落在空串这个桶里，
 *    但它至少一致（不会一会儿落空串、一会儿落真实路径导致计数乱跳）。
 */
async function resolveWorkspaceForChain(cfg, sessionId) {
  try {
    const b = await resolveBinding(cfg, 'office').catch(() => null)
    if (b && b.ok && b.binding && b.binding.workspace && String(b.binding.sessionId) === String(sessionId)) {
      return String(b.binding.workspace)
    }
  } catch { /* 落到下面 */ }
  const { turnsFile } = statePaths(cfg)
  const st = readJson(turnsFile, defaultTurnsState())
  const row = st && st.sessions ? st.sessions[sessionId] : null
  return String((row && row.workspace) || '')
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

async function main() {
  const payload = await readStdin()
  const cfg = loadConfig()
  const event = String(payload.hookEventName || '')
  const sessionId = payload.conversationId ? String(payload.conversationId).slice(0, 128) : ''
  const workspace = Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]
    ? String(payload.workspacePaths[0])
    : String(payload.cwd || '')
  const modelName = payload.modelName ? String(payload.modelName) : cfg.model
  const invocationNum = payload.invocationNum != null ? Number(payload.invocationNum) : undefined
  const initialNumSteps = payload.initialNumSteps != null ? Number(payload.initialNumSteps) : undefined
  const lastUserInput = payload.lastUserInput != null ? String(payload.lastUserInput) : undefined
  const transcriptPath = payload.transcriptPath ? String(payload.transcriptPath) : undefined
  const hookMeta = {
    invocationNum,
    initialNumSteps,
    lastUserInput,
    transcriptPath,
  }

  if (!event || !sessionId) {
    return out({})
  }

  if (event === 'SessionStart') {
    await checkServicesAndEnsure(cfg).catch(() => {})
    const effectiveHost = await resolveEffectiveHostPort(cfg).catch(() => '')
    if (effectiveHost) await registerAgent(cfg, effectiveHost).catch(() => {})
    await registerSession(cfg, {
      sessionId,
      workspace,
      hostPort: effectiveHost,
      model: modelName,
    }).catch(() => {})
    await updateTurnSession(cfg, sessionId, (row) => {
      row.registeredAt = new Date().toISOString()
      if (effectiveHost) row.registeredHost = effectiveHost
    }).catch(() => {})

    const snap = await fetchAndFreezeSnapshot(cfg, sessionId)
    const wakes = await claimQueuedWakesForSession(cfg, sessionId, { hookEvent: 'SessionStart', invocationNum: 0, initialNumSteps, lastUserInput, transcriptPath })
    const injectSteps = []
    if (snap.text) {
      injectSteps.push({ systemMessage: { systemMessage: snap.text } })
    }
    injectSteps.push({
      systemMessage: {
        systemMessage: `[Unified Console 4.0] agentId=${cfg.agentId} sessionId=${sessionId} control=${cfg.consolePort} hostPort=${effectiveHost || 'pending'} snapshotChars=${snap.chars} snapshotVersion=${snap.version || 'none'} timedOut=${Boolean(snap.timedOut)} wakeCapability=queue-and-poll-only`,
      },
    })
    if (wakes.length) {
      injectSteps.push({ systemMessage: { systemMessage: formatQueuedWakeMessage(wakes) } })
    }
    return out({ injectSteps })
  }

  if (event === 'PreInvocation') {
    await confirmHookDelivery(cfg, sessionId, {
      hookEvent: 'PreInvocation',
      ...hookMeta,
    }).catch(() => {})

    const turnInfo = await updateTurnSession(cfg, sessionId, (row) => {
      row.activeTurn = true
      row.activeUpdatedAt = Date.now()
      row.invocationNum = Number(invocationNum || 0)
      if (initialNumSteps != null && Number.isFinite(initialNumSteps)) {
        row.roundBaseStep = Number(initialNumSteps)
        row.lastSeenStepIdx = Math.max(Number(row.lastSeenStepIdx) || 0, Number(initialNumSteps))
      } else if (row.lastSeenStepIdx != null) {
        row.roundBaseStep = Number(row.lastSeenStepIdx) || 0
      }
      if (lastUserInput && lastUserInput.trim()) {
        row.lastUserInput = lastUserInput.trim()
      }
      return { registeredAt: row.registeredAt, registeredHost: row.registeredHost }
    })

    const effectiveHost = await resolveEffectiveHostPort(cfg).catch(() => '')
    if (!turnInfo.registeredAt || (effectiveHost && turnInfo.registeredHost !== effectiveHost)) {
      if (effectiveHost) await registerAgent(cfg, effectiveHost).catch(() => {})
      await registerSession(cfg, {
        sessionId,
        workspace,
        hostPort: effectiveHost,
        model: modelName,
      }).catch(() => {})
      await updateTurnSession(cfg, sessionId, (row) => {
        row.registeredAt = row.registeredAt || new Date().toISOString()
        if (effectiveHost) row.registeredHost = effectiveHost
      }).catch(() => {})
    }

    const injectSteps = []
    const snapFile = snapshotFileFor(cfg, sessionId)
    if (!existsSync(snapFile)) {
      const snap = await fetchAndFreezeSnapshot(cfg, sessionId)
      if (snap.text) {
        injectSteps.push({ systemMessage: { systemMessage: snap.text } })
      }
      injectSteps.push({
        systemMessage: {
          systemMessage: `[Unified Console 4.0] agentId=${cfg.agentId} sessionId=${sessionId} control=${cfg.consolePort} hostPort=${effectiveHost || 'pending'} snapshotChars=${snap.chars} snapshotVersion=${snap.version || 'none'} timedOut=${Boolean(snap.timedOut)} wakeCapability=queue-and-poll-only`,
        },
      })
    }

    const [wakes, wrapupMsg, moodMsg] = await Promise.all([
      claimQueuedWakesForSession(cfg, sessionId, { hookEvent: 'PreInvocation', ...hookMeta }),
      consumeWrapupReminder(cfg, sessionId).catch(() => ''),
      fetchMoodTextForTurn(cfg, sessionId).catch(() => ''),
    ])
    if (wakes.length) {
      injectSteps.push({ systemMessage: { systemMessage: formatQueuedWakeMessage(wakes) } })
    }
    // ⭐ B 站私信自动交接（2026-11-22）
    //    ⚠️ 只在**这批唤醒里真有 B 站私信**时才判用量（README §1）。
    //    ⚠️ 失败一律静默：唤醒是主链路，判用量只是附加动作，绝不能让它的异常影响对话。
    try {
      const biliMsg = await maybeBiliAutoReminder(cfg, { sessionId, wakes })
      if (biliMsg) injectSteps.push({ systemMessage: { systemMessage: biliMsg } })
    } catch { /* 静默 */ }
    if (wrapupMsg) {
      injectSteps.push({ systemMessage: { systemMessage: wrapupMsg } })
    }
    if (moodMsg) {
      injectSteps.push({ systemMessage: { systemMessage: moodMsg } })
    }

    return out(injectSteps.length ? { injectSteps } : {})
  }

  if (event === 'PostToolUse') {
    await confirmHookDelivery(cfg, sessionId, { hookEvent: 'PostToolUse', ...hookMeta }).catch(() => {})
    await recordToolResult(cfg, {
      sessionId,
      stepIdx: Number(payload.stepIdx || 0),
      isError: Boolean(payload.error),
      toolName: String(payload.toolName || payload.tool_name || payload.name || ''),
      toolInput: payload.toolInput || payload.tool_input || payload.input || payload.arguments || null,
    })
    return out({})
  }

  if (event === 'PostInvocation') {
    await confirmHookDelivery(cfg, sessionId, { hookEvent: 'PostInvocation', ...hookMeta }).catch(() => {})
    await updateTurnSession(cfg, sessionId, (row) => {
      row.activeTurn = true
      row.activeUpdatedAt = Date.now()
    })
    const wakes = await claimQueuedWakesForSession(cfg, sessionId, { hookEvent: 'PostInvocation', ...hookMeta })
    if (wakes.length) {
      return out({
        injectSteps: [{ systemMessage: { systemMessage: formatQueuedWakeMessage(wakes) } }],
        terminationBehavior: 'force_continue',
      })
    }
    return out({})
  }

  if (event === 'Stop') {
    const reason = String(payload.terminationReason || '')
    const continuationActive = Boolean(payload.continuationActive)
    await confirmHookDelivery(cfg, sessionId, {
      hookEvent: 'Stop',
      ...hookMeta,
      terminationReason: reason,
      continuationActive,
    }).catch(() => {})

    const emotionRes = await flushEmotionRound(cfg, { sessionId })
    if (!continuationActive && reason === 'NO_TOOL_CALL') {
      const wakes = await claimQueuedWakesForSession(cfg, sessionId, { hookEvent: 'Stop', ...hookMeta })
      if (wakes.length) {
        await updateTurnSession(cfg, sessionId, (row) => {
          row.activeTurn = true
          row.activeUpdatedAt = Date.now()
        })
        return out({
          decision: 'continue',
          reason: formatQueuedWakeMessage(wakes),
        })
      }
      const wrapup = await evaluateWrapupReminder(cfg, { sessionId, acc: emotionRes?.acc || null }).catch(() => ({ remind: false }))
      if (wrapup?.remind && wrapup.immediate && wrapup.message) {
        logDiag(cfg, 'wrapup-reminder-immediate', { sessionId, code: wrapup.code, reason: wrapup.reason })
        await updateTurnSession(cfg, sessionId, (row) => {
          row.activeTurn = true
          row.activeUpdatedAt = Date.now()
        })
        return out({
          decision: 'continue',
          reason: wrapup.message,
        })
      }
      if (wrapup?.remind) {
        logDiag(cfg, 'wrapup-reminder-pending', { sessionId, code: wrapup.code, reason: wrapup.reason })
      }
    }
    return out({})
  }

  return out({})
}

main().catch((e) => {
  try {
    const cfg = loadConfig()
    logDiag(cfg, 'hook-unhandled-error', { error: String(e?.message || e) })
  } catch { /* ignore */ }
  out({})
})
