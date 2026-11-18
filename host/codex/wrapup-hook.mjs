import { readFileSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url))
const memoryCheck = '有值得以后找回的结论、踩坑或待办才调用 unified_console_v4 的 pool_write，' +
  '使用当前工作区，按一条一个事实填写 kind 和 body。跳过本轮已记的内容、敏感信息和临时过程。' +
  '没有值得记的内容或工具不可用，就继续原任务。'

function reminder(input) {
  if (typeof input?.cwd !== 'string' || !isAbsolute(input.cwd)) return {}

  const workspacePath = relative(workspaceRoot, input.cwd)
  if (workspacePath === '..' || workspacePath.startsWith('..' + sep) ||
      isAbsolute(workspacePath)) return {}

  if (input.hook_event_name === 'PostToolUse' &&
      input.tool_name === 'mcp__unified_console_v4__memory_write' &&
      input.tool_input?.domain === 'handover') {
    const result = input.tool_response?.structuredContent
    if (input.tool_response?.isError || result?.ok !== true ||
        result.mode === 'dry-run' || !Number.isInteger(result.id)) return {}
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: '【统一控制台 · 交接收尾提醒】交接已写入。' + memoryCheck,
      },
    }
  }

  if (input.hook_event_name === 'Stop' && input.stop_hook_active === false) {
    return {
      decision: 'block',
      reason: '【统一控制台 · 收尾提醒】' + memoryCheck + '这是原回合的收尾，完成判断后结束本轮。',
    }
  }
  return {}
}

let input
try {
  input = JSON.parse(readFileSync(0, 'utf8'))
} catch {
  // Invalid or missing lifecycle input should never interrupt the turn.
}

process.stdout.write(JSON.stringify(reminder(input)) + '\n')
