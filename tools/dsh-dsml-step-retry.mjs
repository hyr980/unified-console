export const name = 'dsh-dsml-step-retry'
export const inject = ['llm', 'agents']

const provider = 'workbuddy1'
const model = 'deepseek-v4.1-flash'
const message = 'DeepSeek returned only DSML closing tags; no tool call was received.'
const closer = /<\/｜{1,2}DSML｜{1,2}\s*(?:invoke|parameter|calls|tool_calls)\s*>/gu

export function isOnlyDsmlClosers(text) {
  const trimmed = text.trim()
  return trimmed.startsWith('</｜') && trimmed.replace(closer, '').trim() === ''
}

export async function* detectDsmlStop(stream, signal) {
  let pending = []
  let text = ''
  for await (const chunk of stream) {
    if (!pending) {
      yield chunk
      continue
    }
    if (chunk.type === 'text-delta') text += chunk.text
    const isText = (chunk.type === 'block-start' && chunk.blockType === 'text')
      || chunk.type === 'text-delta'
      || (chunk.type === 'block-end' && chunk.block?.type === 'text')
    if (chunk.type === 'finish' && chunk.reason.kind === 'stop' &&
        !signal?.aborted && isOnlyDsmlClosers(text)) {
      yield* pending.filter(item => item.type === 'usage')
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message } } }
      return
    }
    const candidateText = text.trimStart()
    const couldBeCloser = !candidateText || '</｜'.startsWith(candidateText) || candidateText.startsWith('</｜')
    if ((isText || chunk.type === 'usage') && couldBeCloser && text.length <= 256 && pending.length < 64) {
      pending.push(chunk)
      continue
    }
    yield* pending
    pending = null
    yield chunk
  }
  if (pending) yield* pending
}

export function apply(ctx) {
  const retried = new WeakMap()
  ctx.on('llm/stream', (options, next) => {
    const stream = next()
    if (options.provider !== provider || options.model !== model || options.purpose) return stream
    return detectDsmlStop(stream, options.signal)
  })

  ctx.on('agent/request-error', async ({ agent, turn, step, provider: route, failure, signal }, next) => {
    if (route !== provider || failure.code !== 'MALFORMED_RESPONSE' || failure.message !== message) return next()
    const previous = retried.get(agent)
    if (signal.aborted || (previous?.turn === turn && previous.step === step)) return
    retried.set(agent, { turn, step })
    ctx.logger.warn('DSML closing tags in %s at turn %d, step %d. Retrying this step once.', route, turn, step)
    return { kind: 'retry' }
  }, { prepend: true })
}
