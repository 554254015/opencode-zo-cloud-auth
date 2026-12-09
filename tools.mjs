// Tool bridge for Zo Cloud.
// The Zo agent runs its own tools on the Zo side and has no channel for the client's tools. This module offers the
// client's tools to the agent as text and reads its answer back into standard OpenAI tool_calls:
//   offer  : a preamble that lists the tools and the reply format (buildPreamble, reminder)
//   reply  : the agent ends its answer with a json block {"status":"need_tool","calls":[{"name","input"}]}
//            (a <tool_call>{"name","arguments"}</tool_call> tag is accepted too) -> createToolParser
//   result : the client's tool results go back as 'Local tool output for <name>:' (renderResult)
import { randomUUID } from 'node:crypto'

const FENCE = '`'.repeat(3)
const FENCE_OPEN = FENCE + 'json'
const TAG_OPEN = '<tool_call>'
const TAG_CLOSE = '</tool_call>'
const BS = String.fromCharCode(92)
const NL = String.fromCharCode(10)
const CR = String.fromCharCode(13)
const TAB = String.fromCharCode(9)
const CLOSE_FENCE = /(^|\n)```[ \t]*(?:\r?\n|$)/

export const TOOLS_BUDGET = 24000 // bytes of tool description offered per message
export const REANCHOR_EVERY = 6 // resend the full tool list every N turns of a session
const MAX_SCHEMA = 3072

const bytes = (s) => Buffer.byteLength(String(s), 'utf8')
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

// ---------------------------------------------------------------- offering the tools

export function normalizeTools(tools, choice) {
  if (choice === 'none') return []
  const list = []
  for (const t of Array.isArray(tools) ? tools : []) {
    const f = t?.function
    if (f?.name) list.push({ name: String(f.name), description: oneLine(f.description), parameters: f.parameters })
  }
  return list
}

export const forcedName = (choice) => (choice && typeof choice === 'object' ? choice.function?.name : undefined)

const NOTE_KEYS = new Set(['description', 'title', 'examples', 'example', 'default', '$schema', 'additionalProperties'])
function slim(s) {
  if (Array.isArray(s)) return s.map(slim)
  if (!s || typeof s !== 'object') return s
  const o = {}
  for (const [k, v] of Object.entries(s)) {
    if (NOTE_KEYS.has(k)) continue
    o[k] = k === 'properties' && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, slim(b)])) : slim(v)
  }
  return o
}

function schemaOf(t) {
  const sc = slim(t.parameters ?? { type: 'object' })
  const s = JSON.stringify(sc)
  return bytes(s) <= MAX_SCHEMA ? s : JSON.stringify({ type: 'object', required: sc.required ?? [] })
}

function typeOf(sc) {
  if (!sc || typeof sc !== 'object') return 'any'
  if (Array.isArray(sc.enum) && sc.enum.length && sc.enum.length <= 8) return sc.enum.map((v) => JSON.stringify(v)).join('|')
  if (sc.type === 'array') return typeOf(sc.items) + '[]'
  if (Array.isArray(sc.type)) return sc.type.join('|')
  if (sc.type) return String(sc.type)
  const alt = sc.anyOf ?? sc.oneOf
  return Array.isArray(alt) ? alt.map(typeOf).join('|') : 'any'
}

function signature(t) {
  const props = t.parameters?.properties ?? {}
  const req = new Set(t.parameters?.required ?? [])
  return t.name + '(' + Object.entries(props).map(([k, v]) => k + (req.has(k) ? '!' : '') + ': ' + typeOf(v)).join(', ') + ')'
}

// From richest to leanest; the first level that fits the budget is used. '!' marks a required argument.
const LEVELS = [
  (t) => '- ' + t.name + (t.description ? ': ' + clip(t.description, 1200) : '') + NL + '  input schema: ' + schemaOf(t),
  (t) => '- ' + signature(t) + (t.description ? ': ' + clip(t.description, 400) : ''),
  (t) => '- ' + signature(t) + (t.description ? ': ' + clip(t.description, 120) : ''),
  (t) => '- ' + signature(t),
  (t) => '- ' + t.name,
]

export function buildPreamble(tools, choice, budget = TOOLS_BUDGET) {
  const forced = forcedName(choice)
  const head = [
    "You are being used through the user's local command-line client. Besides your own tools, the client offers LOCAL TOOLS that run on the user's own machine (files, shell, editors). You cannot run them yourself; you ask the client to run them.",
    'To use local tools, end your reply with exactly one fenced block and then stop writing:',
    FENCE_OPEN,
    '{"status":"need_tool","calls":[{"name":"<tool name>","input":{<arguments>}}]}',
    FENCE,
    "The client runs the calls and answers in the next message with 'Local tool output for <name>:'. Use the exact tool names and argument names listed below. You may put several calls in one block. When no local tool is needed, answer normally and do not write that block. Never write a tool's output yourself, and never describe a call instead of making it. For anything on the user's machine (reading, searching or editing files, running commands) use the local tools, not your own.",
  ]
  if (forced) head.push('In this reply you must call ' + forced + '.')
  else if (choice === 'required') head.push('In this reply you must call at least one local tool.')
  const base = head.join(NL) + NL + NL + 'Local tools:' + NL
  for (let i = 0; i < LEVELS.length; i++) {
    const body = tools.map(LEVELS[i]).join(NL)
    if (bytes(base + body) <= budget || i === LEVELS.length - 1) return base + body
  }
}

// Short note for turns that continue a session which already has the full list.
export function reminder(tools, choice) {
  const forced = forcedName(choice)
  const names = clip(tools.map((t) => t.name).join(', '), 1500)
  return '[Local tools are still available: ' + names + '. To use one, end your reply with the same json need_tool block as before.' + (forced ? ' You must call ' + forced + ' now.' : '') + ']'
}

// ---------------------------------------------------------------- history

export function parseJson(s) {
  const text = String(s ?? '')
  const tries = [text]
  const a = text.indexOf('{')
  const b = text.lastIndexOf('}')
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1))
  for (const x of [...tries]) tries.push(fixEscapes(x))
  for (const x of tries) {
    try {
      return JSON.parse(x)
    } catch {}
  }
  return null
}

// Models often leave raw line breaks inside strings and single backslashes in Windows paths.
function fixEscapes(s) {
  const valid = '"' + BS + '/bfnrtu'
  let out = ''
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (!inStr) {
      if (c === '"') inStr = true
      out += c
    } else if (c === BS) {
      const n = s[i + 1]
      if (n && valid.includes(n)) {
        out += c + n
        i++
      } else out += BS + BS
    } else if (c === '"') {
      inStr = false
      out += c
    } else if (c === NL) out += BS + 'n'
    else if (c === CR) out += BS + 'r'
    else if (c === TAB) out += BS + 't'
    else out += c
  }
  return out
}

export function renderCalls(calls) {
  const body = JSON.stringify({ status: 'need_tool', calls: calls.map((c) => ({ name: c.name, input: c.input })) })
  return [FENCE_OPEN, body, FENCE].join(NL)
}

export const renderResult = (name, text) => 'Local tool output for ' + (name || 'tool') + ':' + NL + FENCE + NL + text + NL + FENCE

export function callsOfMessage(m) {
  return (m?.tool_calls ?? []).map((tc) => {
    const raw = tc?.function?.arguments
    const input = raw && typeof raw === 'object' ? raw : parseJson(raw)
    return { name: tc?.function?.name ?? '?', input: input && typeof input === 'object' ? input : {} }
  })
}

// ---------------------------------------------------------------- reading the reply

function callsOf(o, loose) {
  if (!o || typeof o !== 'object') return null
  let list = null
  if (Array.isArray(o)) list = o
  else if (Array.isArray(o.calls)) list = o.calls
  else if (Array.isArray(o.tool_calls)) list = o.tool_calls
  else if (loose && (o.name || o.tool || o.function)) list = [o]
  if (!list?.length) return null
  if (!loose && !Array.isArray(o) && o.status && o.status !== 'need_tool') return null
  const out = []
  for (const c of list) {
    const name = c?.name ?? c?.tool ?? c?.function?.name
    if (typeof name !== 'string' || !name) return null
    let input = c.input ?? c.arguments ?? c.args ?? c.parameters ?? c.function?.arguments ?? {}
    if (typeof input === 'string') input = parseJson(input) ?? {}
    out.push({ name, input: input && typeof input === 'object' ? input : {} })
  }
  return out
}

// The client matches tool names exactly; the model may change case or add a prefix.
export function restoreName(name, names) {
  if (names.has(name)) return name
  const bare = String(name).replace(/^(functions?|tools?)[.:/]/i, '')
  if (names.has(bare)) return bare
  const low = bare.toLowerCase()
  for (const n of names) if (n.toLowerCase() === low) return n
  return null
}

// Streaming parser. push(text) returns the text that is safe to show; blocks that are tool calls are held back and
// turned into calls[]. A block that is not a valid call to a known tool is passed through as ordinary text.
// Everything after the first call block is dropped (the model would be inventing the tool's output).
// A call block starts with a ```json fence, a <tool_call> tag, or a bare {"status":"need_tool",...} object at a line
// start. Its end is found by brace matching (strings respected), not by the first closing fence line, so raw line
// breaks or ``` lines inside a string value do not cut the call short.
const BARE_OPEN = '{"status":"need_tool"'

// End index (exclusive) of the JSON object that starts at s[from] ('{'), or -1 while it is still incomplete.
function scanJson(s, from) {
  let depth = 0
  let inStr = false
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (c === BS) i++
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return -1
}

export function createToolParser(toolNames) {
  const names = new Set(toolNames)
  const calls = []
  let buf = ''
  let mode = 'text'
  let kind = ''
  let open = ''
  let lineStart = true
  let stopped = false

  // Earliest block start in buf: a ```json fence, a <tool_call> tag, or a bare need_tool object at a line start.
  const nextTrigger = () => {
    let best = null
    const first = (re, make) => {
      let m
      while ((m = re.exec(buf))) {
        if (m[1] === '' && !lineStart) continue
        const c = make(m)
        if (!best || c.idx < best.idx) best = c
        return
      }
    }
    first(/(^|\n)```json[ \t]*\r?\n/g, (m) => ({ idx: m.index + m[1].length, len: m[0].length - m[1].length, kind: 'fence' }))
    first(/(^|\n)([ \t]*)\{\s*"status"\s*:\s*"need_tool"/g, (m) => ({ idx: m.index + m[1].length + m[2].length, len: 0, kind: 'bare' }))
    const t = buf.indexOf(TAG_OPEN)
    if (t >= 0 && (!best || t < best.idx)) best = { idx: t, len: TAG_OPEN.length, kind: 'tag' }
    return best
  }

  // How many trailing characters might be the start of a block marker that has not fully arrived.
  const holdLen = () => {
    let h = 0
    const lt = buf.lastIndexOf('<')
    if (lt >= 0) {
      const tail = buf.slice(lt)
      if (tail.length < TAG_OPEN.length && TAG_OPEN.startsWith(tail)) h = tail.length
    }
    const nl = buf.lastIndexOf(NL)
    const ls = nl >= 0 ? nl + 1 : lineStart ? 0 : -1
    if (ls >= 0) {
      const tail = buf.slice(ls)
      if (tail && (FENCE_OPEN.startsWith(tail) || /^```json[ \t]*\r?$/.test(tail))) h = Math.max(h, tail.length)
      const t = tail.replace(/\s+/g, '')
      if (tail && (t === '' || (t.length < BARE_OPEN.length && BARE_OPEN.startsWith(t)))) h = Math.max(h, tail.length)
    }
    return h
  }

  const accept = (body) => {
    const cs = callsOf(parseJson(body.trim()), kind === 'tag')
    if (!cs) return false
    const fixed = cs.map((c) => ({ name: restoreName(c.name, names), input: c.input }))
    if (fixed.some((c) => !c.name)) return false
    calls.push(...fixed)
    return true
  }

  const drain = (final) => {
    let out = ''
    for (;;) {
      if (stopped) {
        buf = ''
        return out
      }
      if (mode === 'text') {
        const t = nextTrigger()
        if (!t) {
          const h = final ? 0 : holdLen()
          const emit = buf.slice(0, buf.length - h)
          if (emit) {
            out += emit
            lineStart = emit.endsWith(NL)
          }
          buf = buf.slice(buf.length - h)
          return out
        }
        out += buf.slice(0, t.idx)
        open = buf.slice(t.idx, t.idx + t.len)
        buf = buf.slice(t.idx + t.len)
        mode = 'block'
        kind = t.kind
        continue
      }
      // Block body that is a JSON object: find its end by brace matching.
      const lead = buf.length - buf.trimStart().length
      if (buf[lead] === '{') {
        const end = scanJson(buf, lead)
        if (end < 0) {
          if (!final) return out
          const body = buf // never completed: use it if it is complete JSON, otherwise show it
          buf = ''
          mode = 'text'
          if (accept(body)) stopped = true
          else out += open + body
          return out
        }
        const body = buf.slice(0, end)
        buf = buf.slice(end)
        mode = 'text'
        if (accept(body)) {
          stopped = true
          continue
        }
        out += open + body
        lineStart = false
        continue
      }
      if (lead === buf.length && !final) return out // only whitespace so far
      // Other bodies (a JSON array, or garbage): fall back to the closing marker.
      let cut = -1
      let after = 0
      if (kind === 'tag') {
        cut = buf.indexOf(TAG_CLOSE)
        after = cut + TAG_CLOSE.length
      } else {
        const m = CLOSE_FENCE.exec(buf)
        if (m) {
          cut = m.index
          after = m.index + m[0].length
        }
      }
      if (cut < 0) {
        if (!final) return out
        const body = buf
        buf = ''
        mode = 'text'
        if (accept(body)) stopped = true
        else out += open + body
        return out
      }
      const body = buf.slice(0, cut)
      const raw = buf.slice(cut, after)
      buf = buf.slice(after)
      mode = 'text'
      if (accept(body)) {
        stopped = true
        continue
      }
      out += open + body + raw
      lineStart = raw.endsWith(NL)
    }
  }

  return {
    push(chunk) {
      if (stopped) return ''
      buf += chunk
      return drain(false)
    },
    end() {
      return stopped ? '' : drain(true)
    },
    get calls() {
      return calls
    },
  }
}

export const toolCallsOut = (calls) =>
  calls.map((c, index) => ({
    index,
    id: 'call_' + randomUUID().replace(/-/g, '').slice(0, 24),
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
  }))
