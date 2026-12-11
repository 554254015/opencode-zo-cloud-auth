// Zo Cloud provider logic for magpie (OpenCode provider plugin shape).
// Zo Cloud API: https://alpha-app.zo.computer/docs  (POST /zo-system-api/v1/invoke)
// Login: a service account's client_id + client_secret (OAuth client_credentials) + the workspace id.

export const PROVIDER_ID = "zo-cloud"
export const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5"
export const RESOURCE = "https://api.zo.computer/zo-system-api"

// Overridable so tests can point at a local mock.
export const apiBase = () => (process.env.ZO_CLOUD_API_BASE || "https://api.zo.computer/zo-system-api/v1").replace(/\/+$/, "")
export const authBase = () => (process.env.ZO_CLOUD_AUTH_BASE || "https://auth.zo.computer/zo-system-api").replace(/\/+$/, "")

export class ZoError extends Error {
  constructor(message, { status = 502, code = "provider_failure", outcome, details, signIn, retryAfter } = {}) {
    super(message)
    this.name = "ZoError"
    this.status = status
    this.code = code
    this.outcome = outcome
    this.details = details
    if (signIn) this.signIn = signIn
    if (retryAfter) this.retryAfter = retryAfter
  }
}

// ---------------------------------------------------------------- credentials

export function credsOf(auth) {
  // Browser sign-in (OAuth device flow): magpie stores { access, refresh, expires, workspace_id } and renews it via auth.refresh.
  if (auth?.type === "oauth") {
    const wsId = auth.workspace_id || auth.metadata?.workspace_id
    if (!wsId || !auth.access) {
      throw new ZoError("Zo Cloud is not signed in. Run: magpie plugin login zo-cloud", { status: 401, code: "unauthenticated", signIn: "expired" })
    }
    return { workspaceId: wsId, clientId: "oauth", secret: "", oauth: true, access: auth.access }
  }
  const m = auth?.metadata ?? {}
  const workspaceId = m.workspace_id
  const clientId = m.client_id
  const secret = m.client_secret
  if (auth?.type !== "api" || !workspaceId || !clientId || !secret) {
    throw new ZoError("Zo Cloud is not signed in. Run: magpie plugin login zo-cloud", {
      status: 401,
      code: "unauthenticated",
      signIn: "expired",
    })
  }
  return { workspaceId, clientId, secret }
}

const tokens = new Map() // clientId\0secret -> { token, expiresAt }
const pending = new Map()

async function exchangeToken(clientId, secret) {
  const res = await fetch(`${authBase()}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: secret,
      resource: RESOURCE,
    }).toString(),
  })
  const j = await res.json().catch(() => ({}))
  if (!res.ok || !j.access_token) {
    const why = j.error_description || j.error || `HTTP ${res.status}`
    if (res.status === 429) throw new ZoError(`Zo sign-in is rate limited: ${why}`, { status: 429, code: "rate_limited" })
    if (res.status >= 500) throw new ZoError(`Zo sign-in is unavailable: ${why}`, { status: 503, code: "provider_failure" })
    throw new ZoError(`Zo rejected the service account credentials: ${why}`, {
      status: 401,
      code: "unauthenticated",
      signIn: "expired",
    })
  }
  return { token: j.access_token, expiresAt: Date.now() + Math.min(Number(j.expires_in) || 300, 300) * 1000 }
}

export async function getToken({ clientId, secret, oauth, access }, { force = false } = {}) {
  // Browser sign-in: magpie renews the token through auth.refresh, so the stored access token is used as is.
  if (oauth) return access
  const k = `${clientId}\u0000${secret}`
  const hit = tokens.get(k)
  if (!force && hit && hit.expiresAt - Date.now() > 30_000) return hit.token
  let p = pending.get(k)
  if (!p) {
    p = exchangeToken(clientId, secret).finally(() => pending.delete(k))
    pending.set(k, p)
  }
  const t = await p
  tokens.set(k, t)
  return t.token
}

export function clearTokens() {
  tokens.clear()
  pending.clear()
}

// ---------------------------------------------------------------- Zo Cloud API

async function readError(res) {
  const j = await res.json().catch(() => null)
  const e = j?.error ?? {}
  const retryAfter = Number(res.headers?.get?.("retry-after")) || undefined
  return new ZoError(e.message || `Zo Cloud answered ${res.status}`, {
    status: res.status,
    code: e.code || "provider_failure",
    outcome: e.details?.outcome,
    details: e.details,
    retryAfter,
    signIn: res.status === 401 ? "expired" : undefined,
  })
}

export async function invoke(auth, action, input, { query, idempotencyKey, signal, version = 1 } = {}) {
  const c = credsOf(auth)
  const send = async (force) => {
    const token = await getToken(c, { force })
    const options = { version }
    if (query) options.query = query
    if (idempotencyKey) options.idempotency_key = idempotencyKey
    return fetch(`${apiBase()}/invoke`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "zo-workspace-id": c.workspaceId,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ action, input: { workspace_id: c.workspaceId, ...input }, options }),
      signal,
    })
  }
  let res = await send(false)
  if (res.status === 401) res = await send(true) // the 5-minute token may have lapsed early
  if (!res.ok) throw await readError(res)
  const j = await res.json()
  return j.result
}

export async function getSession(auth, { signal } = {}) {
  const c = credsOf(auth)
  const token = await getToken(c)
  const res = await fetch(`${apiBase()}/session`, { headers: { authorization: `Bearer ${token}` }, signal })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

// workspace -> Map(modelId -> catalog entry), filled by listModels
const catalogs = new Map()

export function modelEntry(m) {
  const media = m.input_media ?? []
  const images = media.some((t) => t === "image/*" || t.startsWith("image/"))
  return {
    id: m.id,
    name: m.display_name || m.id,
    attachment: images,
    reasoning: (m.reasoning_levels ?? []).length > 0,
    tool_call: false, // zo.model.generate_text is stateless text; tools need a Zo Agent
    temperature: true,
    modalities: { input: images ? ["text", "image"] : ["text"], output: ["text"] },
    limit: { context: m.context_window_tokens || 1000000, output: m.max_output_tokens || 32000 },
    ...(m.status === "deprecated" ? { status: "deprecated" } : {}),
  }
}

export async function listModels(auth, { signal } = {}) {
  const c = credsOf(auth)
  const found = []
  let cursor
  for (let page = 0; page < 20; page++) {
    const query = { limit: 200, filter: { capability: "text" } }
    if (cursor) query.cursor = cursor
    const r = await invoke(auth, "zo.model.list", {}, { query, signal })
    found.push(...(r.models ?? []))
    cursor = r.next_cursor
    if (!cursor) break
  }
  const text = found.filter((m) => (m.capabilities ?? []).includes("text"))
  catalogs.set(c.workspaceId, new Map(text.map((m) => [m.id, m])))
  return text.map(modelEntry)
}

// ---------------------------------------------------------------- request translation

function textOf(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : ["text", "input_text", "output_text"].includes(p?.type) ? (p.text ?? "") : ""))
      .filter(Boolean)
      .join("\n")
  }
  return String(content)
}

function userParts(content) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  const parts = []
  for (const p of Array.isArray(content) ? content : []) {
    if (typeof p === "string") {
      if (p) parts.push({ type: "text", text: p })
    } else if (["text", "input_text"].includes(p?.type)) {
      if (p.text) parts.push({ type: "text", text: p.text })
    } else if (["image_url", "input_image"].includes(p?.type)) {
      const url = typeof p.image_url === "string" ? p.image_url : (p.image_url?.url ?? p.url ?? "")
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(url)
      if (m) parts.push({ type: "file", data: m[2], media_type: m[1] })
      else if (url) parts.push({ type: "text", text: `[image: ${url}]` })
    }
  }
  return parts
}

export function convertMessages(messages) {
  const instructions = []
  const out = []
  const push = (role, parts) => {
    if (!parts.length) return
    const last = out[out.length - 1]
    if (last && last.role === role) last.content.push(...parts)
    else out.push({ role, content: parts })
  }
  for (const m of messages ?? []) {
    if (m.role === "system" || m.role === "developer") {
      const t = textOf(m.content)
      if (t) instructions.push(t)
    } else if (m.role === "user") {
      push("user", userParts(m.content))
    } else if (m.role === "assistant") {
      const parts = []
      const t = textOf(m.content)
      if (t) parts.push({ type: "text", text: t })
      for (const tc of m.tool_calls ?? []) {
        parts.push({ type: "text", text: `[called tool ${tc.function?.name ?? "?"}(${tc.function?.arguments ?? ""})]` })
      }
      push("assistant", parts)
    } else if (m.role === "tool") {
      push("user", [{ type: "text", text: `[tool result${m.tool_call_id ? ` ${m.tool_call_id}` : ""}]\n${textOf(m.content)}` }])
    }
  }
  // The conversation must end with a user message.
  if (!out.length || out[out.length - 1].role !== "user") out.push({ role: "user", content: [{ type: "text", text: "Continue." }] })
  return { instructions: instructions.join("\n\n"), messages: out }
}

// The catalog entry (context window, max output, reasoning levels) of one model, as zo.model.list gave it.
export function catalogOf(auth, model) {
  const c = credsOf(auth)
  return catalogs.get(c.workspaceId)?.get(stripProvider(model))
}

export function stripProvider(model) {
  return String(model ?? "").replace(new RegExp(`^${PROVIDER_ID}/`), "")
}

export function buildInput(body, info) {
  const { instructions, messages } = convertMessages(body.messages)
  const base = { model: stripProvider(body.model), messages }
  if (instructions) base.instructions = instructions
  const maxTok = Number(body.max_completion_tokens ?? body.max_tokens)
  if (maxTok > 0) base.max_output_tokens = info?.max_output_tokens ? Math.min(maxTok, info.max_output_tokens) : maxTok
  const effort = body.reasoning_effort
  if (effort && (info?.reasoning_levels ?? []).includes(effort)) base.reasoning = effort
  const sampling = {}
  if (typeof body.temperature === "number") sampling.temperature = body.temperature
  if (typeof body.top_p === "number") sampling.top_p = body.top_p
  if (typeof body.presence_penalty === "number") sampling.presence_penalty = body.presence_penalty
  if (typeof body.frequency_penalty === "number") sampling.frequency_penalty = body.frequency_penalty
  if (Number.isInteger(body.seed)) sampling.seed = body.seed
  const stop = typeof body.stop === "string" ? [body.stop] : Array.isArray(body.stop) ? body.stop : null
  if (stop?.length) sampling.stop_sequences = stop.slice(0, 16)
  return { base, sampling }
}

// ---------------------------------------------------------------- generation

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason ?? new Error("aborted"))), { once: true })
  })

async function pollRun(auth, first, signal) {
  const runId = first.run_id
  const deadline = Date.now() + 15 * 60_000
  let wait = first.poll_after_seconds ?? 5
  try {
    while (Date.now() < deadline) {
      await sleep(Math.min(Math.max(wait, 1), 10) * 1000, signal)
      const g = await invoke(auth, "zo.model.get_run", { run_id: runId }, { signal })
      if (g.status === "succeeded") return g.result ?? g
      if (g.status === "failed" || g.status === "cancelled") {
        throw new ZoError(g.error?.message || `Zo model run ${g.status}`, { status: 502, code: "provider_failure" })
      }
      wait = g.poll_after_seconds ?? wait
    }
    throw new ZoError("Zo model run did not finish within 15 minutes", { status: 504, code: "execution_deadline_exceeded" })
  } catch (e) {
    if (signal?.aborted) await invoke(auth, "zo.model.cancel_run", { run_id: runId }).catch(() => {})
    throw e
  }
}

const needsBackground = (e) =>
  e?.code === "execution_deadline_exceeded" && /use_background|background/i.test(`${e.message} ${JSON.stringify(e.details ?? {})}`)

export async function generateOnce(auth, input, signal) {
  try {
    const r = await invoke(auth, "zo.model.generate_text", input, { signal })
    return r.status === "accepted" ? pollRun(auth, r, signal) : r
  } catch (e) {
    if (!needsBackground(e)) throw e
    const key = `magpie-${globalThis.crypto.randomUUID()}`
    const r = await invoke(auth, "zo.model.generate_text", { ...input, mode: "background" }, { idempotencyKey: key, signal })
    return r.status === "accepted" ? pollRun(auth, r, signal) : r
  }
}

export async function generate(auth, body, { signal } = {}) {
  const c = credsOf(auth)
  const info = catalogs.get(c.workspaceId)?.get(stripProvider(body.model))
  const { base, sampling } = buildInput(body, info)
  try {
    return await generateOnce(auth, { ...base, ...sampling }, signal)
  } catch (e) {
    // Settings a model refuses (e.g. temperature on a reasoning model) are rejected before billing: retry bare.
    const hasExtras = Object.keys(sampling).length > 0 || base.reasoning
    if (e?.code === "invalid_input" && hasExtras) {
      const { reasoning, ...rest } = base
      return generateOnce(auth, rest, signal)
    }
    throw e
  }
}

// ---------------------------------------------------------------- OpenAI response shapes

const FINISH = { stop: "stop", length: "length", content_filter: "content_filter", deadline: "length", other: "stop" }

export function usageOf(u = {}) {
  const cached = u.cache_read_tokens ?? 0
  const prompt = (u.input_tokens ?? 0) + cached + (u.cache_write_tokens ?? 0)
  const completion = u.output_tokens ?? 0
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: u.reasoning_tokens ?? 0 },
  }
}

export function completionJson(id, created, model, r) {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: r.text ?? "", ...(r.reasoning ? { reasoning_content: r.reasoning } : {}) },
        finish_reason: FINISH[r.finish_reason] ?? "stop",
      },
    ],
    usage: usageOf(r.usage),
  }
}

export function completionSse(id, created, model, r, includeUsage) {
  const chunk = (delta, finish, extra = {}) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`
  let s = chunk({ role: "assistant", content: "" }, null)
  if (r.reasoning) s += chunk({ reasoning_content: r.reasoning }, null)
  const text = r.text ?? ""
  for (let i = 0; i < text.length; i += 512) s += chunk({ content: text.slice(i, i + 512) }, null)
  s += chunk({}, FINISH[r.finish_reason] ?? "stop")
  if (includeUsage) {
    s += `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: usageOf(r.usage) })}\n\n`
  }
  return s + "data: [DONE]\n\n"
}

const HTTP = { unauthenticated: 401, quota_exceeded: 402, permission_denied: 403, resource_not_found: 404, rate_limited: 429, invalid_input: 400 }

export function errorResponse(e) {
  const status = e?.code && HTTP[e.code] ? HTTP[e.code] : e?.status >= 400 && e.status < 600 ? e.status : 502
  const headers = { "content-type": "application/json" }
  if (e?.retryAfter) headers["retry-after"] = String(e.retryAfter)
  return new Response(
    JSON.stringify({ error: { message: e?.message ?? String(e), type: e?.code ?? "provider_failure", code: e?.code ?? "provider_failure" } }),
    { status, headers },
  )
}

// The fetch the loader hands to magpie: OpenAI /chat/completions in, Zo generate_text underneath.
export async function handleChat(auth, input, init) {
  try {
    const url = String(input?.url ?? input)
    if (!/\/chat\/completions(\?|$)/.test(url)) {
      return new Response(JSON.stringify({ error: { message: `zo-cloud only serves /chat/completions, got ${url}`, type: "not_found" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })
    }
    let raw = init?.body
    if (raw == null && typeof input?.text === "function") raw = await input.text()
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw)
    const body = JSON.parse(raw)
    const r = await generate(auth, body, { signal: init?.signal })
    const id = `chatcmpl-zo-${globalThis.crypto.randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const model = r.model || stripProvider(body.model)
    if (body.stream) {
      return new Response(completionSse(id, created, model, r, body.stream_options?.include_usage), {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })
    }
    return new Response(JSON.stringify(completionJson(id, created, model, r)), { status: 200, headers: { "content-type": "application/json" } })
  } catch (e) {
    if (e instanceof SyntaxError) return errorResponse(new ZoError("Request body is not valid JSON", { status: 400, code: "invalid_input" }))
    return errorResponse(e)
  }
}
