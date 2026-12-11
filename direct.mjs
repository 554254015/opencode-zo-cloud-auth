// Zo Cloud over the DIRECT model path: OpenAI /chat/completions -> zo.model.generate_text.
//
// Why this exists: chat.mjs drives a Zo *agent session*, which packs the whole history into ONE Zo message and Zo
// refuses anything over 99,000 characters on the first message of a session. The model itself has a 1,000,000 token
// window, and zo.model.generate_text takes the full messages array, so this path uses the real window.
//
// The trade-off: zo.model.generate_text has no native tool channel (it rejects `tools` with additional_properties),
// and it is stateless. So the client's tools are offered as text through tools.mjs — the same bridge chat.mjs uses —
// and every request carries the whole conversation, the way any stateless chat API does.
import {
  generateOnce,
  buildInput,
  catalogOf,
  stripProvider,
  ZoError,
  errorResponse,
  usageOf,
} from './lib.mjs'
import {
  normalizeTools,
  buildPreamble,
  renderCalls,
  renderResult,
  callsOfMessage,
  createToolParser,
  toolCallsOut,
} from './tools.mjs'

// ---------------------------------------------------------------- request translation

function textOf(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p
        if (['text', 'input_text', 'output_text'].includes(p?.type)) return p.text ?? ''
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return String(content)
}

// Images the client inlines as data: URLs become Zo `file` parts; anything else is noted in the text.
function imageParts(content) {
  const out = []
  for (const p of Array.isArray(content) ? content : []) {
    if (!p || typeof p === 'string') continue
    if (!['image_url', 'input_image'].includes(p?.type)) continue
    const url = typeof p.image_url === 'string' ? p.image_url : (p.image_url?.url ?? p.url ?? '')
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url)
    if (m) out.push({ type: 'file', data: m[2], media_type: m[1] })
  }
  return out
}

export function buildTurns(messages) {
  const system = []
  const turns = []
  const names = new Map()
  const push = (role, text) => {
    const prev = turns[turns.length - 1]
    if (prev && prev.role === 'user' && role === 'user') prev.text += '\n\n' + text
    else turns.push({ role, text })
  }
  for (const m of messages ?? []) {
    const t = textOf(m.content)
    if (m.role === 'system' || m.role === 'developer') {
      if (t) system.push(t)
    } else if (m.role === 'user') {
      if (t) push('user', t)
    } else if (m.role === 'assistant') {
      for (const tc of m.tool_calls ?? []) if (tc?.id) names.set(tc.id, tc.function?.name)
      const calls = callsOfMessage(m)
      const text = [t, calls.length ? renderCalls(calls) : ''].filter(Boolean).join('\n\n')
      if (text) push('assistant', text)
    } else if (m.role === 'tool') {
      push('user', renderResult(m.name ?? names.get(m.tool_call_id), t))
    }
  }
  // The conversation must end with a user message.
  if (!turns.length || turns[turns.length - 1].role !== 'user') turns.push({ role: 'user', text: 'Continue.' })
  return { system: system.join('\n\n'), turns }
}

function toZoMessages(turns, images) {
  const out = []
  for (const t of turns) {
    const parts = []
    if (t.text) parts.push({ type: 'text', text: t.text })
    if (t.role === 'user' && images.length) parts.push(...images)
    if (!parts.length) continue
    const last = out[out.length - 1]
    if (last && last.role === t.role) last.content.push(...parts)
    else out.push({ role: t.role, content: parts })
  }
  return out
}

const FINISH = { stop: 'stop', length: 'length', content_filter: 'content_filter', deadline: 'length', other: 'stop' }

function toolCallsFor(calls) {
  return toolCallsOut(calls).map(({ index, ...rest }) => rest)
}

// ---------------------------------------------------------------- the fetch magpie hands us

export async function handleChat(auth, input, init) {
  try {
    const url = String(input?.url ?? input)
    if (!/\/chat\/completions(\?|$)/.test(url)) {
      return new Response(
        JSON.stringify({ error: { message: `zo-cloud only serves /chat/completions, got ${url}`, type: 'not_found' } }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      )
    }
    let raw = init?.body
    if (raw == null && typeof input?.text === 'function') raw = await input.text()
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw)
    const body = JSON.parse(raw)
    const signal = init?.signal

    const tools = normalizeTools(body.tools, body.tool_choice)
    const { system, turns } = buildTurns(body.messages)
    const offer = tools.length ? buildPreamble(tools, body.tool_choice) : ''
    const instructions = [system, offer].filter(Boolean).join('\n\n')

    const images = (body.messages ?? []).flatMap((m) => (m.role === 'user' ? imageParts(m.content) : []))

    const info = catalogOf(auth, body.model)
    const { base, sampling } = buildInput({ ...body, messages: [] }, info)
    const input_ = {
      ...base,
      messages: toZoMessages(turns, images),
      ...(instructions ? { instructions } : {}),
      ...sampling,
    }

    let r
    try {
      r = await generateOnce(auth, input_, signal)
    } catch (e) {
      // Settings a model refuses (temperature on a reasoning model, an unsupported effort) are rejected before
      // billing: retry bare, the same way lib.mjs generate() does.
      const hasExtras = Object.keys(sampling).length > 0 || base.reasoning
      if (e?.code === 'invalid_input' && hasExtras) {
        const { reasoning, ...rest } = input_
        r = await generateOnce(auth, rest, signal)
      } else throw e
    }

    // Tool calls the model writes as a need_tool block are cut out of the text and returned as OpenAI tool_calls.
    const parser = tools.length ? createToolParser(tools.map((t) => t.name)) : null
    const visible = parser ? parser.push(r.text ?? '') + parser.end() : (r.text ?? '')
    const calls = parser?.calls ?? []

    const id = `chatcmpl-zo-${globalThis.crypto.randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const model = r.model || stripProvider(body.model)
    const finish = calls.length ? 'tool_calls' : (FINISH[r.finish_reason] ?? 'stop')
    const usage = usageOf(r.usage)

    const message = {
      role: 'assistant',
      content: visible,
      ...(r.reasoning ? { reasoning_content: r.reasoning } : {}),
      ...(calls.length ? { tool_calls: toolCallsFor(calls) } : {}),
    }

    if (!body.stream) {
      return new Response(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message, finish_reason: finish }],
          usage,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const chunk = (delta, fin, extra = {}) =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: fin }],
        ...extra,
      })}\n\n`
    let s = chunk({ role: 'assistant', content: '' }, null)
    if (r.reasoning) s += chunk({ reasoning_content: r.reasoning }, null)
    for (let i = 0; i < visible.length; i += 512) s += chunk({ content: visible.slice(i, i + 512) }, null)
    if (calls.length) s += chunk({ tool_calls: toolCallsOut(calls) }, null)
    s += chunk({}, finish)
    if (body.stream_options?.include_usage) {
      s += `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`
    }
    s += 'data: [DONE]\n\n'
    return new Response(s, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
  } catch (e) {
    if (e instanceof SyntaxError) return errorResponse(new ZoError('Request body is not valid JSON', { status: 400, code: 'invalid_input' }))
    return errorResponse(e)
  }
}
