import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"

const WS = "wsp_test"
const CID = "client-1"
const CSEC = "s3cret-value"

let server
let seen // last generate_text input
let tokenCalls = 0
let directDeadline = false
let runPolls = 0

const MODELS = [
  { id: "anthropic/claude-sonnet-5-5", display_name: "Sonnet 5.5", provider: "anthropic", capabilities: ["text", "structured_output"], input_media: ["image/*", "text/*"], context_window_tokens: 1000000, max_output_tokens: 64000, reasoning_levels: ["low", "high"], settings: [], limits: {}, prices: [], status: "available" },
  { id: "zai/glm-5.3-flash", display_name: "GLM 5.3 Flash", provider: "zai", capabilities: ["text"], input_media: [], context_window_tokens: 200000, max_output_tokens: null, reasoning_levels: [], settings: [], limits: {}, prices: [], status: "available" },
  { id: "voyage/rerank-3", display_name: "Rerank", provider: "voyage", capabilities: ["rerank"], input_media: [], context_window_tokens: 32000, max_output_tokens: null, reasoning_levels: [], settings: [], limits: {}, prices: [], status: "available" },
]

const json = (res, code, body, headers = {}) => {
  res.writeHead(code, { "content-type": "application/json", ...headers })
  res.end(JSON.stringify(body))
}
const readBody = (req) => new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)) })

before(async () => {
  server = http.createServer(async (req, res) => {
    const raw = await readBody(req)
    if (req.url === "/auth/oauth/token") {
      tokenCalls++
      const p = new URLSearchParams(raw)
      const okCreds = p.get("grant_type") === "client_credentials" && p.get("client_id") === CID && p.get("client_secret") === CSEC && p.get("resource") === "https://api.zo.computer/zo-system-api"
      if (!okCreds) return json(res, 401, { error: "invalid_client" })
      return json(res, 200, { access_token: `tok-${tokenCalls}`, token_type: "Bearer", expires_in: 300 })
    }
    if (!/^Bearer tok-/.test(req.headers.authorization ?? "")) return json(res, 401, { error: { code: "unauthenticated", message: "bad token", details: { outcome: "not_started" } } })
    if (req.url === "/api/session") return json(res, 200, { workspaces: [{ workspace_id: WS, name: "Test Workspace" }] })
    if (req.url === "/api/invoke") {
      const b = JSON.parse(raw)
      if (req.headers["zo-workspace-id"] !== WS) return json(res, 403, { error: { code: "permission_denied", message: "wrong workspace", details: { outcome: "not_started" } } })
      if (b.action === "zo.model.list") {
        const cap = b.options?.query?.filter?.capability
        return json(res, 200, { result: { models: MODELS.filter((m) => !cap || m.capabilities.includes(cap)), next_cursor: null } })
      }
      if (b.action === "zo.model.generate_text") {
        seen = b.input
        if (b.input.model === "quota/out") return json(res, 409, { error: { code: "quota_exceeded", message: "credit exhausted", details: { outcome: "not_started" } } })
        if (directDeadline && b.input.mode !== "background") return json(res, 504, { error: { code: "execution_deadline_exceeded", message: "too slow, use_background", details: { reason: "use_background" } } })
        if (b.input.mode === "background") return json(res, 200, { result: { status: "accepted", run_id: "mrun_abc", poll_after_seconds: 1 } })
        return json(res, 200, { result: { status: "succeeded", text: "Hello from Zo", output: null, reasoning: null, finish_reason: "stop", model: b.input.model, usage: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 2, cache_write_tokens: 0, reasoning_tokens: 0 }, charge: { usd: "0.0001" } } })
      }
      if (b.action === "zo.model.get_run") {
        runPolls++
        return json(res, 200, { result: { status: "succeeded", result: { text: "late answer", finish_reason: "stop", model: "m", usage: { input_tokens: 1, output_tokens: 1 } } } })
      }
    }
    json(res, 404, { error: { code: "resource_not_found", message: "nope" } })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  const port = server.address().port
  process.env.ZO_CLOUD_AUTH_BASE = `http://127.0.0.1:${port}/auth`
  process.env.ZO_CLOUD_API_BASE = `http://127.0.0.1:${port}/api`
})

after(() => server.close())

const lib = await import("../lib.mjs")
const plugin = await import("../index.mjs")

const goodAuth = () => ({ type: "api", key: CID, metadata: { workspace_id: WS, client_id: CID, client_secret: CSEC } })
const chat = (body) =>
  lib.handleChat(goodAuth(), "http://x/chat/completions", { method: "POST", body: JSON.stringify(body) })

test("sign-in succeeds with good credentials and names the account", async () => {
  const r = await plugin._internal.verify({ workspace_id: WS, client_id: CID, client_secret: CSEC })
  assert.equal(r.type, "success")
  assert.equal(r.accountId, "Test Workspace")
  assert.equal(r.metadata.workspace_id, WS)
})

test("sign-in fails with a wrong secret and explains why", async () => {
  lib.clearTokens()
  const r = await plugin._internal.verify({ workspace_id: WS, client_id: CID, client_secret: "wrong" })
  assert.equal(r.type, "failed")
  assert.match(r.error, /rejected/i)
})

test("sign-in fails when a field is missing", async () => {
  const r = await plugin._internal.verify({ workspace_id: WS, client_id: CID })
  assert.equal(r.type, "failed")
})

test("models: only text models, mapped to magpie's shape", async () => {
  const hooks = await plugin.default()
  const base = { models: { fallback: {} } }
  const m = await hooks.provider.models(base, { auth: goodAuth() })
  assert.deepEqual(Object.keys(m).sort(), ["anthropic/claude-sonnet-5-5", "zai/glm-5.3-flash"])
  assert.equal(m["anthropic/claude-sonnet-5-5"].attachment, true)
  assert.equal(m["anthropic/claude-sonnet-5-5"].reasoning, true)
  assert.equal(m["anthropic/claude-sonnet-5-5"].limit.context, 1000000)
  assert.equal(m["zai/glm-5.3-flash"].tool_call, false)
})

test("models: falls back to the previous list when not signed in", async () => {
  const hooks = await plugin.default()
  const base = { models: { fallback: {} } }
  assert.equal(await hooks.provider.models(base, { auth: undefined }), base.models)
})

test("chat: translates OpenAI messages to generate_text and back", async () => {
  const res = await chat({
    model: "zo-cloud/anthropic/claude-sonnet-5-5",
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: [{ type: "text", text: "and?" }] },
    ],
    max_tokens: 100,
    temperature: 0.2,
    reasoning_effort: "high",
  })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "Hello from Zo")
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.usage.prompt_tokens, 12)
  assert.equal(j.usage.completion_tokens, 3)
  assert.equal(seen.model, "anthropic/claude-sonnet-5-5")
  assert.equal(seen.instructions, "Be brief.")
  assert.equal(seen.workspace_id, WS)
  assert.deepEqual(seen.messages.map((m) => m.role), ["user", "assistant", "user"])
  assert.equal(seen.max_output_tokens, 100)
  assert.equal(seen.reasoning, "high")
})

test("chat: conversation always ends on a user message", async () => {
  await chat({ model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] })
  assert.equal(seen.messages.at(-1).role, "user")
})

test("chat: streaming returns SSE chunks and [DONE]", async () => {
  const res = await chat({ model: "anthropic/claude-sonnet-5-5", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] })
  assert.match(res.headers.get("content-type"), /event-stream/)
  const t = await res.text()
  assert.match(t, /"content":"Hello from Zo"/)
  assert.match(t, /"usage":\{"prompt_tokens":12/)
  assert.ok(t.trimEnd().endsWith("data: [DONE]"))
})

test("chat: provider errors keep their meaning (quota -> 402)", async () => {
  const res = await chat({ model: "quota/out", messages: [{ role: "user", content: "hi" }] })
  assert.equal(res.status, 402)
  assert.equal((await res.json()).error.code, "quota_exceeded")
})

test("chat: a direct call that runs out of time falls back to a background run", async () => {
  directDeadline = true
  const res = await chat({ model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "long" }] })
  directDeadline = false
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "late answer")
  assert.ok(runPolls >= 1)
})

test("chat: only /chat/completions is served", async () => {
  const res = await lib.handleChat(goodAuth(), "http://x/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 404)
})

test("token is reused across calls", async () => {
  lib.clearTokens()
  const before = tokenCalls
  await chat({ model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "1" }] })
  await chat({ model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "2" }] })
  assert.equal(tokenCalls - before, 1)
})

test("not signed in -> 401 with a sign-in marker", async () => {
  const res = await lib.handleChat({ type: "api", key: "k", metadata: {} }, "http://x/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }] }) })
  assert.equal(res.status, 401)
})
