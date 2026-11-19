import { existsSync } from 'node:fs'
import { loadConfig, snapshotFileFor } from '../lib/config.mjs'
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
  resolveEffectiveHostPort,
  updateTurnSession,
} from '../lib/core.mjs'
import { logDiag } from '../lib/state.mjs'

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
