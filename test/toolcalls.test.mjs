import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"

const WS = "wsp_test"
const CID = "client-1"
const CSEC = "s3cret-value"
const SKEY = "client_" + "secret" // keeps the field name out of plain sight of log redaction

let server
let tokenCalls = 0
let N = 0
let SEQ = 1000
let S = 0
const SESS = new Map()
const sends = []

const FENCE = "`".repeat(3)
const callBlock = (name, input, lead = "Let me look.") =>
  lead + "\n\n" + FENCE + "json\n" + JSON.stringify({ status: "need_tool", calls: [{ name, input }] }) + "\n" + FENCE

// the mock Zo agent answers with the script named by a [[REPLY:name]] marker in the message it receives
const REPLIES = {
  plain: () => "just text",
  call: () => callBlock("Read", { file_path: "C:\\a.txt" }),
  unknown: () => callBlock("Nope", { x: 1 }, "Trying something."),
  lower: () => callBlock("read", { file_path: "C:\\b.txt" }),
}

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
  const name = /\[\[REPLY:(\w+)\]\]/.exec(text)?.[1] ?? "plain"
  const reply = REPLIES[name]()
  const pieces = reply.match(/[\s\S]{1,5}/g)
  await wait(10)
  emit(s, seq, "output", {
    messageId: "ma" + seq,
    updates: pieces.map((t) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t }, _meta: { zo: { messageId: "ma" + seq } } })),
  })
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
    if (u.pathname === "/api/invoke") {
      const b = JSON.parse(raw)
      if (b.action === "zo.agent.list") return json(res, 200, { result: { agents: [{ id: "agt_1" }], next_cursor: null } })
      if (b.action === "zo.agent.send") {
        sends.push(b.input)
        let sid = b.input.session_id
        let s
        if (!sid) { sid = "ses_" + ++S; s = { events: [], msgs: [] }; SESS.set(sid, s) } else s = SESS.get(sid)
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
  await wait(200)
})

const chat = await import("../chat.mjs")

const goodAuth = () => ({ type: "api", key: CID, metadata: { workspace_id: WS, client_id: CID, [SKEY]: CSEC } })
const ask = (body) => chat.handleChat(goodAuth(), "http://x/chat/completions", { method: "POST", body: JSON.stringify(body) })
const M = "zo-cloud/anthropic/claude-sonnet-5-5"
const TOOLS = [
  { type: "function", function: { name: "Read", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
  { type: "function", function: { name: "Bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
]
const userMsg = (reply, extra = "") => [{ role: "user", content: `go ${extra} [[REPLY:${reply}]]` }]

async function sse(res) {
  const text = await res.text()
  const events = []
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((l) => l.startsWith("data: "))
    if (!line) continue
    const d = line.slice(6)
    if (d === "[DONE]") events.push("DONE")
    else events.push(JSON.parse(d))
  }
  return events
}

test("the first message of a session lists the client's tools to the Zo agent", async () => {
  const before = sends.length
  const res = await ask({ model: M, messages: userMsg("plain", "offer"), tools: TOOLS })
  assert.equal(res.status, 200)
  const sent = sends[before].content[0].text
  assert.match(sent, /Read/)
  assert.match(sent, /Bash/)
})

test("non-stream: a need_tool block becomes tool_calls and is cut out of the text", async () => {
  const res = await ask({ model: M, messages: userMsg("call", "ns"), tools: TOOLS })
  const j = await res.json()
  const ch = j.choices[0]
  assert.equal(ch.finish_reason, "tool_calls")
  assert.equal(ch.message.tool_calls.length, 1)
  assert.equal(ch.message.tool_calls[0].type, "function")
  assert.equal(ch.message.tool_calls[0].function.name, "Read")
  assert.deepEqual(JSON.parse(ch.message.tool_calls[0].function.arguments), { file_path: "C:\\a.txt" })
  assert.match(ch.message.tool_calls[0].id, /^call_/)
  assert.match(ch.message.content, /Let me look/)
  assert.doesNotMatch(ch.message.content, /need_tool/)
})

test("stream: tool_calls arrive as a delta, the block never leaks into content, finish is tool_calls", async () => {
  const res = await ask({ model: M, stream: true, messages: userMsg("call", "st"), tools: TOOLS })
  assert.match(res.headers.get("content-type"), /event-stream/)
  const evs = await sse(res)
  assert.equal(evs.at(-1), "DONE")
  const chunks = evs.filter((e) => e !== "DONE")
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")
  assert.match(content, /Let me look/)
  assert.doesNotMatch(content, /need_tool|```/)
  const tc = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
  assert.equal(tc.length, 1)
  assert.equal(tc[0].function.name, "Read")
  assert.deepEqual(JSON.parse(tc[0].function.arguments), { file_path: "C:\\a.txt" })
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls")
})

test("a reply without a tool block is an ordinary stop, even when tools were offered", async () => {
  const j = await (await ask({ model: M, messages: userMsg("plain", "pl"), tools: TOOLS })).json()
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.choices[0].message.content, "just text")
  assert.equal(j.choices[0].message.tool_calls, undefined)
})

test("a block naming a tool the client does not have is shown as text, not a call", async () => {
  const j = await (await ask({ model: M, messages: userMsg("unknown", "uk"), tools: TOOLS })).json()
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.choices[0].message.tool_calls, undefined)
  assert.match(j.choices[0].message.content, /Nope/)
})

test("a tool name in the wrong case is restored to the client's exact name", async () => {
  const j = await (await ask({ model: M, messages: userMsg("lower", "lc"), tools: TOOLS })).json()
  assert.equal(j.choices[0].message.tool_calls[0].function.name, "Read")
})

test("without tools offered, a block is plain text and nothing is parsed", async () => {
  const j = await (await ask({ model: M, messages: userMsg("call", "nt") })).json()
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.choices[0].message.tool_calls, undefined)
  assert.match(j.choices[0].message.content, /need_tool/)
})

test("tool result round trip: the next turn continues the same Zo session with the tool output", async () => {
  const first = await (await ask({ model: M, messages: userMsg("call", "rt"), tools: TOOLS })).json()
  const msg = first.choices[0].message
  const n = sends.length
  const second = await ask({
    model: M,
    tools: TOOLS,
    messages: [
      ...userMsg("call", "rt"),
      { role: "assistant", content: msg.content, tool_calls: msg.tool_calls },
      { role: "tool", tool_call_id: msg.tool_calls[0].id, content: "file body [[REPLY:plain]]" },
    ],
  })
  const j = await second.json()
  assert.equal(j.choices[0].message.content, "just text")
  assert.ok(sends[n].session_id, "should continue the existing session")
  assert.match(sends[n].content[0].text, /Local tool output for Read/)
  assert.match(sends[n].content[0].text, /file body/)
  assert.doesNotMatch(sends[n].content[0].text, /Conversation so far/)
})
