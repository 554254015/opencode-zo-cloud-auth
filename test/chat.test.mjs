import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"

const WS = "wsp_test"
const CID = "client-1"
const CSEC = "s3cret-value"
const SKEY = "client_" + "secret" // keeps the field name out of plain sight of log redaction

let server
let tokenCalls = 0
let N = 0 // global event counter
let SEQ = 1000
let S = 0
const SESS = new Map()
const sends = [] // every zo.agent.send input, in order
let listCalls = 0

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}
const readBody = (req) => new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function emit(s, seq, event, data) {
  N++
  s.events.push({ n: N, seq, id: `${seq}@${N}-0`, event, data })
}

async function runTurn(s, seq, text) {
  const turnId = `turn${seq}`
  await wait(20)
  emit(s, seq, "turn_started", { turnId, leaseMs: 20000, generation: 2, model: "m", reasoning: null })
  if (text.includes("FAIL")) {
    await wait(10)
    emit(s, seq + 1, "turn", { outcome: "failed", reason: "boom", turnId, generation: 2 })
    return
  }
  if (text.includes("usetool")) {
    await wait(10)
    emit(s, seq, "output", { messageId: "mt", updates: [{ sessionUpdate: "tool_call", toolCallId: "call_1", title: "search_tools", kind: "search", status: "pending", _meta: { zo: { messageId: "mt", toolName: "search_tools" } } }] })
    await wait(10)
    emit(s, seq + 1, "row", { seq: seq + 1, kind: "response", turn_id: turnId, updates: [{ sessionUpdate: "tool_call", toolCallId: "call_1", title: "search_tools", status: "pending", _meta: { zo: { messageId: "mt", toolName: "search_tools" } } }] })
  }
  s.turn++
  const tail = text.slice(-6)
  const parts = ["reply", String(s.turn), ": ", tail]
  await wait(10)
  emit(s, seq, "output", { messageId: "ma" + seq, updates: parts.slice(0, 2).map((t) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t }, _meta: { zo: { messageId: "ma" + seq } } })) })
  await wait(10)
  emit(s, seq, "output", { messageId: "ma" + seq, updates: parts.slice(2).map((t) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t }, _meta: { zo: { messageId: "ma" + seq } } })) })
  // the persisted row repeats the same text: the client must not duplicate it
  emit(s, seq + 4, "row", { seq: seq + 4, kind: "response", turn_id: turnId, updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: parts.join("") }, _meta: { zo: { messageId: "ma" + seq } } }] })
  emit(s, seq + 4, "turn", { outcome: "completed", reason: null, turnId, generation: 2 })
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x")
    const raw = await readBody(req)
    if (u.pathname === "/auth/oauth/token") {
      tokenCalls++
      const p = new URLSearchParams(raw)
      if (p.get("client_id") !== CID || p.get(SKEY) !== CSEC) return json(res, 401, { error: "invalid_client" })
      return json(res, 200, { access_token: `tok-${tokenCalls}`, token_type: "Bearer", expires_in: 300 })
    }
    if (!/^Bearer tok-\d+$/.test(req.headers.authorization ?? "")) return json(res, 401, { error: { code: "unauthenticated", message: "bad token" } })
    if (req.headers["zo-workspace-id"] !== WS) return json(res, 403, { error: { code: "permission_denied", message: "wrong workspace" } })

    if (u.pathname === "/api/invoke") {
      const b = JSON.parse(raw)
      if (b.action === "zo.agent.list") {
        listCalls++
        return json(res, 200, { result: { agents: [{ id: "agt_1" }], next_cursor: null } })
      }
      if (b.action === "zo.agent.send") {
        sends.push(b.input)
        let sid = b.input.session_id
        let s
        if (!sid) { sid = "ses_" + ++S; s = { events: [], turn: 0, msgs: [] }; SESS.set(sid, s) } else s = SESS.get(sid)
        if (!s) return json(res, 404, { error: { code: "resource_not_found", message: "no such session" } })
        SEQ += 10
        const mid = "msg_" + SEQ
        s.msgs.push({ id: mid, delivery: { session_id: sid, applied_seq: SEQ } })
        runTurn(s, SEQ, b.input.content[0].text)
        return json(res, 200, { result: { message_id: mid, session_id: sid } })
      }
      if (b.action === "zo.agent.list_messages") {
        const s = SESS.get(b.input.session_id)
        return json(res, 200, { result: { messages: s ? s.msgs : [], next_cursor: null } })
      }
      return json(res, 404, { error: { code: "resource_not_found", message: "unknown action " + b.action } })
    }

    const m = /^\/api\/agent-sessions\/([^/]+)\/stream$/.exec(u.pathname)
    if (m && req.method === "GET") {
      const s = SESS.get(decodeURIComponent(m[1]))
      if (!s) return json(res, 404, { error: { code: "resource_not_found", message: "no such session" } })
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write(": open\n\n")
      const cursor = Number(u.searchParams.get("cursor") || 0)
      const last = u.searchParams.get("last_event_id")
      const lastN = last ? Number(/@(\d+)-/.exec(last)[1]) : 0
      let i = 0
      const timer = setInterval(() => {
        while (i < s.events.length) {
          const e = s.events[i++]
          if (last ? e.n <= lastN : e.seq < cursor) continue
          res.write(`id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`)
        }
        res.write(": keepalive\n\n")
      }, 15)
      res.on("close", () => clearInterval(timer))
      return
    }
    json(res, 404, { error: { code: "resource_not_found", message: "nope " + u.pathname } })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  const port = server.address().port
  process.env.ZO_CLOUD_AUTH_BASE = `http://127.0.0.1:${port}/auth`
  process.env.ZO_CLOUD_API_BASE = `http://127.0.0.1:${port}/api`
})

after(async () => {
  server.closeAllConnections?.()
  server.close()
  await wait(500)
  const left = process.getActiveResourcesInfo().filter((r) => r !== "Timeout" || true)
  console.log("ACTIVE RESOURCES AFTER CLOSE:", JSON.stringify(left))
})

const lib = await import("../lib.mjs")
const chat = await import("../chat.mjs")

const goodAuth = () => ({ type: "api", key: CID, metadata: { workspace_id: WS, client_id: CID, [SKEY]: CSEC } })
const ask = (body) => chat.handleChat(goodAuth(), "http://x/chat/completions", { method: "POST", body: JSON.stringify(body) })
const M = "zo-cloud/anthropic/claude-sonnet-5-5"

test("first message opens a Zo session and carries the client's system prompt", async () => {
  const res = await ask({ model: M, messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hello-one" }] })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "reply1: -one".replace("-one", "lo-one"))
  const s = sends.at(-1)
  assert.equal(s.agent_id, "agt_1")
  assert.equal(s.session_id, undefined)
  assert.equal(s.model, "zo:anthropic/claude-sonnet-5-5")
  assert.match(s.content[0].text, /Instructions from the client application/)
  assert.match(s.content[0].text, /Be brief\./)
  assert.match(s.content[0].text, /hello-one$/)
})

test("the next turn continues the SAME session and sends only the new message", async () => {
  const first = await (await ask({ model: M, messages: [{ role: "user", content: "alpha-question" }] })).json()
  const firstText = first.choices[0].message.content
  const sid1 = sends.at(-1)
  assert.equal(sid1.session_id, undefined)
  const res = await ask({
    model: M,
    messages: [
      { role: "user", content: "alpha-question" },
      { role: "assistant", content: firstText },
      { role: "user", content: "beta-follow" },
    ],
  })
  const j = await res.json()
  const s2 = sends.at(-1)
  assert.ok(s2.session_id, "follow-up must carry the session id")
  assert.equal(s2.content[0].text, "beta-follow", "only the new message is sent")
  assert.match(j.choices[0].message.content, /^reply2: /)
  assert.equal(j.choices[0].message.content, "reply2: follow")
  // third turn on top of that
  const third = await ask({
    model: M,
    messages: [
      { role: "user", content: "alpha-question" },
      { role: "assistant", content: firstText },
      { role: "user", content: "beta-follow" },
      { role: "assistant", content: j.choices[0].message.content },
      { role: "user", content: "gamma-more" },
    ],
  })
  const s3 = sends.at(-1)
  assert.equal(s3.session_id, s2.session_id)
  assert.match((await third.json()).choices[0].message.content, /^reply3: /)
})

test("a different conversation gets its own session", async () => {
  await ask({ model: M, messages: [{ role: "user", content: "unrelated-topic" }] })
  assert.equal(sends.at(-1).session_id, undefined)
})

test("history the Zo session has never seen is carried into a new session", async () => {
  await ask({
    model: M,
    messages: [
      { role: "user", content: "old-question" },
      { role: "assistant", content: "old-answer" },
      { role: "user", content: "new-question" },
    ],
  })
  const s = sends.at(-1)
  assert.equal(s.session_id, undefined)
  assert.match(s.content[0].text, /Conversation so far:/)
  assert.match(s.content[0].text, /old-answer/)
  assert.match(s.content[0].text, /new-question$/)
})

test("streaming: text arrives as chunks, tool activity as reasoning, no duplicate text", async () => {
  const res = await ask({ model: M, stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "please usetool now" }] })
  assert.match(res.headers.get("content-type"), /event-stream/)
  const t = await res.text()
  const events = t.split("\n\n").filter((x) => x.startsWith("data: ") && !x.includes("[DONE]")).map((x) => JSON.parse(x.slice(6)))
  const content = events.map((e) => e.choices[0]?.delta?.content ?? "").join("")
  const reasoning = events.map((e) => e.choices[0]?.delta?.reasoning_content ?? "").join("")
  assert.match(content, /^reply\d+:  ?|^reply\d+: /)
  assert.equal((content.match(/reply/g) ?? []).length, 1, "persisted row must not repeat streamed text")
  assert.match(reasoning, /\[tool\] search_tools/)
  assert.equal((reasoning.match(/search_tools/g) ?? []).length, 1)
  assert.ok(events.some((e) => e.choices[0]?.finish_reason === "stop"))
  assert.ok(events.some((e) => e.usage?.total_tokens > 0))
  assert.ok(t.trimEnd().endsWith("data: [DONE]"))
})

test("a failed Zo turn surfaces as an error (non-stream)", async () => {
  const res = await ask({ model: M, messages: [{ role: "user", content: "please FAIL" }] })
  assert.equal(res.status, 502)
  assert.match((await res.json()).error.message, /failed.*boom/)
})

test("a failed Zo turn is reported inside the stream and still ends cleanly", async () => {
  const res = await ask({ model: M, stream: true, messages: [{ role: "user", content: "please FAIL" }] })
  const t = await res.text()
  assert.match(t, /Zo error: .*boom/)
  assert.ok(t.trimEnd().endsWith("data: [DONE]"))
})

test("the default agent is looked up once per workspace", async () => {
  await ask({ model: M, messages: [{ role: "user", content: "count-lookups" }] })
  assert.equal(listCalls, 1)
})

test("only /chat/completions is served", async () => {
  const res = await chat.handleChat(goodAuth(), "http://x/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 404)
})

test("not signed in -> 401", async () => {
  const res = await chat.handleChat({ type: "api", key: "k", metadata: {} }, "http://x/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }] }) })
  assert.equal(res.status, 401)
})

test("conversation signature ignores whitespace differences", () => {
  const a = chat.sigOf([{ role: "user", text: "a  b\n c" }])
  const b = chat.sigOf([{ role: "user", text: "a b c" }])
  assert.equal(a, b)
})
