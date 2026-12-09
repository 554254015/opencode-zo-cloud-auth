// Zo agent chat for magpie: continuous conversations on a Zo agent session.
// This is the protocol the Zo web app itself uses (captured from cloud.zo.computer):
//   send   : POST {api}/invoke  action zo.agent.send  -> { message_id, session_id }   (session_id in the input continues a session)
//   stream : GET  {api}/agent-sessions/{session_id}/stream?cursor=<seq>  (text/event-stream)
//            reconnect with ?last_event_id=<id of the last event seen>
//   events : turn_state | turn_started | turn_renewed | output | row | turn
// The Zo agent runs its own tools on the Zo side. Here its text is forwarded as the reply and its tool
// activity is shown as reasoning, so the client sees a normal streaming chat.
import { createHash, randomUUID } from 'node:crypto'
import { ZoError, credsOf, getToken, apiBase, errorResponse, stripProvider } from './lib.mjs'
import {
  normalizeTools,
  buildPreamble,
  reminder,
  renderCalls,
  renderResult,
  callsOfMessage,
  createToolParser,
  toolCallsOut,
  REANCHOR_EVERY,
} from './tools.mjs'

const MAX_SYSTEM = 30000
const MAX_SESSIONS = 300
const TURN_DEADLINE_MS = 15 * 60_000
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// signature of a conversation prefix -> { sessionId, agentId, lastEventId, lastTurnId }
const sessions = new Map()
// workspace -> default agent id
const agents = new Map()
// history signatures that were already refused once for being too long (the retry of the same history is let through, trimmed)
const overflowed = new Set()
export const _state = { sessions, agents, overflowed }

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason ?? new Error('aborted'))), { once: true })
  })

async function readError(res) {
  const j = await res.json().catch(() => null)
  const e = j?.error ?? {}
  const extra = e.details && Object.keys(e.details).length ? ' ' + JSON.stringify(e.details).slice(0, 600) : ''
  return new ZoError((e.message || `Zo Cloud answered ${res.status}`) + extra, {
    status: res.status,
    code: e.code || 'provider_failure',
    outcome: e.details?.outcome,
    details: e.details,
    retryAfter: Number(res.headers?.get?.('retry-after')) || undefined,
    signIn: res.status === 401 ? 'expired' : undefined,
  })
}

// Runs `make(token)`; on 401 renews the token once.
// A browser sign-in token lives about 5 minutes but one Zo turn can run for 15, so the saved sign-in is re-read from
// magpie (which renews it) shortly before it lapses and again whenever Zo answers 401. Works on a private copy of the auth.
function withRenew(auth, getAuth) {
  const copy = { ...auth }
  Object.defineProperty(copy, 'renew', { value: getAuth, enumerable: false, writable: true })
  return copy
}

async function renewAuth(auth) {
  if (auth?.type !== 'oauth' || typeof auth.renew !== 'function') return false
  const fresh = await auth.renew()
  if (!fresh?.access) return false
  const changed = fresh.access !== auth.access
  auth.access = fresh.access
  if (fresh.refresh) auth.refresh = fresh.refresh
  if (fresh.expires) auth.expires = fresh.expires
  if (fresh.workspace_id) auth.workspace_id = fresh.workspace_id
  return changed
}

async function authed(auth, make) {
  if (auth?.type === 'oauth' && auth.expires && auth.expires - Date.now() < 30000) await renewAuth(auth).catch(() => false)
  let res = await make(await getToken(credsOf(auth)))
  if (res.status === 401) {
    await renewAuth(auth).catch(() => false)
    const c = credsOf(auth)
    res = await make(await getToken(c, { force: true }))
  }
  if (!res.ok) throw await readError(res)
  return res
}

async function call(auth, action, input, { query, signal } = {}) {
  const c = credsOf(auth)
  const res = await authed(auth, (token) =>
    fetch(`${apiBase()}/invoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'zo-workspace-id': c.workspaceId, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ action, input, options: { version: 1, ...(query ? { query } : {}) } }),
      signal,
    }),
  )
  return (await res.json()).result
}

async function resolveAgent(auth, signal) {
  const c = credsOf(auth)
  const fixed = process.env.ZO_CLOUD_AGENT_ID || auth?.metadata?.agent_id
  if (fixed) return fixed
  if (agents.has(c.workspaceId)) return agents.get(c.workspaceId)
  const r = await call(auth, 'zo.agent.list', { workspace_id: c.workspaceId }, { query: { limit: 50 }, signal })
  const id = r?.agents?.[0]?.id
  if (!id) throw new ZoError('No Zo agent found in this workspace. Create one in Zo, or set ZO_CLOUD_AGENT_ID.', { status: 404, code: 'resource_not_found' })
  agents.set(c.workspaceId, id)
  return id
}

// ---------------------------------------------------------------- conversation planning

function textOf(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p
        if (['text', 'input_text', 'output_text'].includes(p?.type)) return p.text ?? ''
        if (['image_url', 'input_image'].includes(p?.type)) return '[image omitted]'
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return String(content)
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
export const sigOf = (turns) =>
  createHash('sha1')
    .update(turns.map((t) => t.role + ':' + norm(t.text)).join('\u0001'))
    .digest('hex')

const assistantText = (text, calls) => [text, calls.length ? renderCalls(calls) : ''].filter(Boolean).join('\n\n')

export function planTurns(messages) {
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
      const text = assistantText(t, callsOfMessage(m))
      if (text) push('assistant', text)
    } else if (m.role === 'tool') {
      push('user', renderResult(m.name ?? names.get(m.tool_call_id), t))
    }
  }
  if (!turns.length || turns[turns.length - 1].role !== 'user') turns.push({ role: 'user', text: 'Continue.' })
  return { system: system.join('\n\n'), turns }
}

// First message of a brand new Zo session: carry the client's instructions, the tool offer and any earlier history.
// Zo rejects a message whose text is longer than 100000 characters (max_length on /content/0/text).
const HARD_MAX = 99000
const MAX_TEXT = 90000
const MAX_ITEM = 6000

// Keeps the start and the end of an over-long text and drops the middle.
export function clip(s, max) {
  s = String(s ?? '')
  if (s.length <= max) return s
  const head = Math.floor(max * 0.4)
  const tail = Math.max(0, max - head - 60)
  return s.slice(0, head) + `\n...[${s.length - head - tail} characters omitted]...\n` + (tail ? s.slice(-tail) : '')
}

function compose(system, prior, last, preamble) {
  const parts = []
  if (system) parts.push('Instructions from the client application (follow them as far as they apply):\n' + clip(system, MAX_SYSTEM))
  if (preamble) parts.push(preamble)
  const lastText = clip(last.text, Math.floor(MAX_TEXT * 0.4))
  const used = parts.join('\n\n').length + lastText.length + 200
  let budget = MAX_TEXT - used
  // Earlier history: newest first, as much as fits; the oldest turns are dropped.
  const kept = []
  for (let i = prior.length - 1; i >= 0 && budget > 300; i--) {
    const item = `[${prior[i].role}]\n${clip(prior[i].text, Math.min(MAX_ITEM, budget))}`
    if (item.length + 2 > budget) break
    kept.unshift(item)
    budget -= item.length + 2
  }
  const dropped = prior.length - kept.length
  if (kept.length) {
    parts.push('Conversation so far' + (dropped ? ` (${dropped} older turns omitted)` : '') + ':\n' + kept.join('\n\n'))
  }
  parts.push(parts.length ? 'Current message:\n' + lastText : lastText)
  return { text: clip(parts.join('\n\n'), HARD_MAX), dropped }
}

// A brand new Zo session can only take about HARD_MAX characters. When the history does not fit, the first attempt is
// refused with context_length_exceeded so the client (opencode) compacts the conversation into a summary instead of
// silently losing the oldest turns. The retry of the same history, or the compaction request that carries it, is let
// through with the oldest turns trimmed.
function composeOrOverflow(system, prior, last, offer) {
  const { text, dropped } = compose(system, prior, last, offer)
  if (!dropped) return text
  const key = sigOf(prior)
  if (overflowed.has(key)) return text
  overflowed.add(key)
  overflowed.add(sigOf([...prior, last]))
  while (overflowed.size > MAX_SESSIONS) overflowed.delete(overflowed.values().next().value)
  throw new ZoError(
    'Input exceeds the context window of this model (context_length_exceeded): ' + dropped + ' earlier turns of the conversation do not fit in one Zo message (' + HARD_MAX + ' characters). Compact the conversation to continue.',
    { status: 400, code: 'context_length_exceeded' },
  )
}

// ---------------------------------------------------------------- streaming

async function* parseSse(body) {
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let m
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const block = buf.slice(0, m.index)
        buf = buf.slice(m.index + m[0].length)
        let id, event, data = []
        for (const line of block.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue
          const i = line.indexOf(':')
          const k = i < 0 ? line : line.slice(0, i)
          const v = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '')
          if (k === 'id') id = v
          else if (k === 'event') event = v
          else if (k === 'data') data.push(v)
        }
        if (!event && !data.length) continue
        let parsed
        try { parsed = JSON.parse(data.join('\n')) } catch { parsed = null }
        yield { id, event, data: parsed }
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

async function* events(auth, sessionId, start, signal) {
  const c = credsOf(auth)
  let lastId = start.lastEventId
  let failures = 0
  const deadline = Date.now() + TURN_DEADLINE_MS
  while (Date.now() < deadline) {
    const q = lastId ? 'last_event_id=' + encodeURIComponent(lastId) : start.cursor ? 'cursor=' + start.cursor : ''
    const url = `${apiBase()}/agent-sessions/${encodeURIComponent(sessionId)}/stream${q ? '?' + q : ''}`
    try {
      const res = await authed(auth, (token) =>
        fetch(url, { headers: { authorization: `Bearer ${token}`, 'zo-workspace-id': c.workspaceId, accept: 'text/event-stream' }, signal }),
      )
      for await (const ev of parseSse(res.body)) {
        if (ev.id) lastId = ev.id
        failures = 0
        yield ev
      }
    } catch (e) {
      if (signal?.aborted || e instanceof ZoError || ++failures > 5) throw e
    }
    await sleep(500, signal)
  }
  throw new ZoError('Zo agent turn did not finish within 15 minutes', { status: 504, code: 'execution_deadline_exceeded' })
}

async function appliedSeq(auth, agentId, sessionId, messageId, signal) {
  for (let i = 0; i < 10; i++) {
    const r = await call(auth, 'zo.agent.list_messages', { agent_id: agentId, session_id: sessionId }, { query: { limit: 100 }, signal }).catch(() => null)
    const m = r?.messages?.find?.((x) => x.id === messageId)
    const n = Number(m?.delivery?.applied_seq)
    if (n > 0) return n
    await sleep(300, signal)
  }
  return undefined
}

// Yields { kind: 'text' | 'reasoning', text } for one agent turn; keeps state.lastEventId / state.lastTurnId current.
async function* deltas(auth, sessionId, start, prevTurn, signal, state) {
  const streamed = new Set()
  const tools = new Set()
  let ourTurn = null
  let curMsg = null
  let wrote = false

  function* fromUpdates(updates, fallbackMsg, onlyUnstreamed) {
    for (const u of updates ?? []) {
      const msgId = u?._meta?.zo?.messageId ?? fallbackMsg
      if (u.sessionUpdate === 'agent_message_chunk') {
        if (onlyUnstreamed && streamed.has(msgId)) continue
        if (!onlyUnstreamed) streamed.add(msgId)
        const t = u.content?.text
        if (!t) continue
        if (curMsg && curMsg !== msgId && wrote) yield { kind: 'text', text: '\n\n' }
        curMsg = msgId
        wrote = true
        yield { kind: 'text', text: t }
      } else if (u.sessionUpdate === 'agent_thought_chunk') {
        if (u.content?.text) yield { kind: 'reasoning', text: u.content.text }
      } else if (u.sessionUpdate === 'tool_call' && u.toolCallId && !tools.has(u.toolCallId)) {
        tools.add(u.toolCallId)
        yield { kind: 'reasoning', text: `\n[tool] ${u.title ?? u._meta?.zo?.toolName ?? 'tool'}\n` }
      }
    }
  }

  for await (const ev of events(auth, sessionId, start, signal)) {
    if (ev.id) state.lastEventId = ev.id
    const d = ev.data
    if (ev.event === 'turn_started') {
      if (d?.turnId && d.turnId !== prevTurn && !ourTurn) ourTurn = d.turnId
    } else if (ev.event === 'output') {
      yield* fromUpdates(d?.updates, d?.messageId, false)
    } else if (ev.event === 'row' && d?.kind === 'response') {
      yield* fromUpdates(d.updates, undefined, true)
    } else if (ev.event === 'turn') {
      if (d?.turnId && d.turnId === prevTurn) continue
      if (ourTurn && d?.turnId && d.turnId !== ourTurn) continue
      state.lastTurnId = d?.turnId ?? ourTurn
      if (d?.outcome && d.outcome !== 'completed') {
        throw new ZoError(`Zo agent turn ${d.outcome}${d.reason ? ': ' + d.reason : ''}`, { status: 502, code: 'provider_failure' })
      }
      return
    }
  }
}

// ---------------------------------------------------------------- OpenAI-shaped output

// Rough token estimate: about one token per CJK character, one per four of anything else.
export const approxTokens = (s) => {
  const t = String(s ?? '')
  let cjk = 0
  for (const ch of t) {
    const c = ch.codePointAt(0)
    if (c >= 0x2e80 && c <= 0xffef) cjk++
  }
  return cjk + Math.ceil((t.length - cjk) / 4)
}

export async function handleChat(auth, input, init, getAuth) {
  if (auth?.type === 'oauth' && typeof getAuth === 'function') auth = withRenew(auth, getAuth)
  try {
    const url = String(input?.url ?? input)
    if (!/\/chat\/completions(\?|$)/.test(url)) {
      return new Response(JSON.stringify({ error: { message: `zo-cloud only serves /chat/completions, got ${url}`, type: 'not_found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }
    let raw = init?.body
    if (raw == null && typeof input?.text === 'function') raw = await input.text()
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw)
    const body = JSON.parse(raw)
    const signal = init?.signal

    const agentId = await resolveAgent(auth, signal)
    const { system, turns } = planTurns(body.messages)
    const last = turns[turns.length - 1]
    const prior = turns.slice(0, -1)
    const known = prior.length ? sessions.get(sigOf(prior)) : undefined
    const cont = known && known.agentId === agentId ? known : undefined

    const tools = normalizeTools(body.tools, body.tool_choice)
    const reanchor = !cont || (cont.count ?? 0) % REANCHOR_EVERY === 0
    const offer = tools.length ? (reanchor ? buildPreamble(tools, body.tool_choice) : reminder(tools, body.tool_choice)) : ''
    const text = cont
      ? clip([clip(last.text, Math.max(1000, MAX_TEXT - offer.length - 200)), offer].filter(Boolean).join('\n\n'), HARD_MAX)
      : composeOrOverflow(system, prior, last, offer)

    const model = stripProvider(body.model)
    const msg = {
      agent_id: agentId,
      content: [{ type: 'text', text }],
      client_id: randomUUID(),
      priority: 'steer',
      model: model.startsWith('zo:') ? model : 'zo:' + model,
      reasoning: EFFORTS.includes(body.reasoning_effort) ? body.reasoning_effort : null,
    }
    if (cont) msg.session_id = cont.sessionId

    const sent = await call(auth, 'zo.agent.send', msg, { signal }).catch((e) => {
      if (!msg.reasoning || msg.reasoning === 'high' || !/unsupported_reasoning/.test(e?.message)) throw e
      return call(auth, 'zo.agent.send', { ...msg, reasoning: 'high' }, { signal })
    })
    const sessionId = sent?.session_id ?? cont?.sessionId
    if (!sessionId) throw new ZoError('Zo did not return a session id', { status: 502, code: 'provider_failure' })
    const start = cont ? { lastEventId: cont.lastEventId } : { cursor: await appliedSeq(auth, agentId, sessionId, sent.message_id, signal) }
    const state = { lastEventId: cont?.lastEventId, lastTurnId: cont?.lastTurnId }
    const gen = deltas(auth, sessionId, start, cont?.lastTurnId, signal, state)

    // Tool calls the Zo agent writes as a need_tool block are cut out of the text and returned as OpenAI tool_calls.
    const parser = tools.length ? createToolParser(tools.map((t) => t.name)) : null
    const feed = (t) => (parser ? parser.push(t) : t)
    const finish = () => (parser ? parser.end() : '')

    const remember = (full, calls = []) => {
      sessions.set(sigOf([...prior, last, { role: 'assistant', text: assistantText(full, calls) }]), {
        sessionId,
        agentId,
        lastEventId: state.lastEventId,
        lastTurnId: state.lastTurnId,
        count: (cont?.count ?? 0) + 1,
      })
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
    }

    const id = `chatcmpl-zo-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const promptTokens = approxTokens(msg.content[0].text)
    const usage = (full) => ({ prompt_tokens: promptTokens, completion_tokens: approxTokens(full), total_tokens: promptTokens + approxTokens(full) })
    const chunk = (delta, finish, extra = {}) =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`

    if (body.stream) {
      const enc = new TextEncoder()
      const stream = new ReadableStream({
        async start(controller) {
          const send = (s) => { try { controller.enqueue(enc.encode(s)) } catch {} }
          let full = ''
          try {
            send(chunk({ role: 'assistant', content: '' }, null))
            const show = (t) => {
              if (t) { full += t; send(chunk({ content: t }, null)) }
            }
            for await (const dl of gen) {
              if (dl.kind === 'text') show(feed(dl.text))
              else send(chunk({ reasoning_content: dl.text }, null))
            }
            show(finish())
            const calls = parser?.calls ?? []
            remember(full, calls)
            if (calls.length) {
              send(chunk({ tool_calls: toolCallsOut(calls) }, null))
              send(chunk({}, 'tool_calls'))
            } else send(chunk({}, 'stop'))
            if (body.stream_options?.include_usage) send(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usage(full) })}\n\n`)
          } catch (e) {
            send(chunk({ content: `\n[Zo error: ${e?.message ?? e}]` }, null))
            send(chunk({}, 'stop'))
          }
          send('data: [DONE]\n\n')
          try { controller.close() } catch {}
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
    }

    let full = ''
    let reasoning = ''
    for await (const dl of gen) {
      if (dl.kind === 'text') full += feed(dl.text)
      else reasoning += dl.text
    }
    full += finish()
    const calls = parser?.calls ?? []
    remember(full, calls)
    return new Response(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: full || (calls.length ? null : ''),
              ...(calls.length ? { tool_calls: toolCallsOut(calls) } : {}),
              ...(reasoning ? { reasoning_content: reasoning } : {}),
            },
            finish_reason: calls.length ? 'tool_calls' : 'stop',
          },
        ],
        usage: usage(full),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  } catch (e) {
    if (e instanceof SyntaxError) return errorResponse(new ZoError('Request body is not valid JSON', { status: 400, code: 'invalid_input' }))
    return errorResponse(e)
  }
}
