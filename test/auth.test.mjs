import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"

const WS = "wsp_browser"

let server
let deviceBody // last device_authorization form
let tokenForms = [] // every /oauth/token form, parsed
let pendingLeft = 1 // how many authorization_pending answers before approval
let denyDevice = false

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const ID_TOKEN = `${b64({ alg: "none" })}.${b64({ email: "lian@example.com" })}.sig`

const MODELS = [
  { id: "anthropic/claude-sonnet-5-5", display_name: "Sonnet 5.5", provider: "anthropic", capabilities: ["text"], input_media: ["image/*"], context_window_tokens: 1000000, max_output_tokens: 64000, reasoning_levels: ["low", "high"], status: "available" },
]

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}
const readBody = (req) => new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)) })

before(async () => {
  server = http.createServer(async (req, res) => {
    const raw = await readBody(req)
    if (req.url === "/auth/oauth/device_authorization") {
      deviceBody = Object.fromEntries(new URLSearchParams(raw))
      return json(res, 200, {
        device_code: "dev-1",
        user_code: "ABCD-1234",
        verification_uri: "https://cloud.zo.computer/auth/device",
        verification_uri_complete: "https://cloud.zo.computer/auth/device/ABCD-1234",
        expires_in: 60,
        interval: 1,
      })
    }
    if (req.url === "/auth/oauth/token") {
      const f = Object.fromEntries(new URLSearchParams(raw))
      tokenForms.push(f)
      if (!f.resource) return json(res, 400, { error: "invalid_request" })
      if (f.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        if (denyDevice) return json(res, 400, { error: "access_denied" })
        if (pendingLeft > 0) { pendingLeft--; return json(res, 400, { error: "authorization_pending" }) }
        return json(res, 200, { access_token: "acc-1", refresh_token: "r1", expires_in: 300, id_token: ID_TOKEN })
      }
      if (f.grant_type === "refresh_token") {
        if (f.refresh_token === "r1") return json(res, 200, { access_token: "acc-2", refresh_token: "r2", expires_in: 300 })
        if (f.refresh_token === "same") return json(res, 200, { access_token: "acc-3", expires_in: 300 })
        return json(res, 400, { error: "invalid_grant" })
      }
      return json(res, 400, { error: "unsupported_grant_type" })
    }
    if (!/^Bearer acc-/.test(req.headers.authorization ?? "")) return json(res, 401, { error: { code: "unauthenticated", message: "bad token" } })
    if (req.url === "/api/session") return json(res, 200, { workspaces: [{ workspace_id: WS, name: "Browser Workspace" }, { workspace_id: "wsp_other", name: "Other" }] })
    if (req.url === "/api/invoke") {
      const b = JSON.parse(raw)
      if (req.headers["zo-workspace-id"] !== WS) return json(res, 403, { error: { code: "permission_denied", message: "wrong workspace" } })
      if (b.action === "zo.model.list") return json(res, 200, { result: { models: MODELS, next_cursor: null } })
    }
    json(res, 404, { error: { code: "resource_not_found", message: "nope" } })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  const port = server.address().port
  process.env.ZO_CLOUD_AUTH_BASE = `http://127.0.0.1:${port}/auth`
  process.env.ZO_CLOUD_API_BASE = `http://127.0.0.1:${port}/api`
})

after(() => { server.closeAllConnections?.(); server.close() })

const lib = await import("../lib.mjs")
const auth = await import("../auth.mjs")
const plugin = await import("../index.mjs")

test("device sign-in starts with the plugin's own client id, the resource and scopes", async () => {
  const d = await auth.startDevice()
  assert.equal(d.user_code, "ABCD-1234")
  assert.equal(deviceBody.client_id, auth.OAUTH_CLIENT_ID)
  assert.notEqual(deviceBody.client_id, "zo-cli") // never borrow the official CLI's identity
  assert.equal(deviceBody.resource, lib.RESOURCE)
  assert.match(deviceBody.scope, /offline_access/)
})

test("polling waits through authorization_pending, then returns the tokens", async () => {
  pendingLeft = 1
  tokenForms = []
  const t = await auth.pollDevice({ device_code: "dev-1", interval: 1, expires_in: 60 })
  assert.equal(t.access_token, "acc-1")
  assert.equal(tokenForms.length, 2)
  assert.equal(tokenForms[0].device_code, "dev-1")
  assert.equal(tokenForms[0].resource, lib.RESOURCE)
})

test("declining on the Zo page ends the sign-in with a clear error", async () => {
  denyDevice = true
  await assert.rejects(auth.pollDevice({ device_code: "dev-1", interval: 1, expires_in: 60 }), /declined/i)
  denyDevice = false
})

test("aborting stops the polling", async () => {
  pendingLeft = 99
  const ac = new AbortController()
  const p = auth.pollDevice({ device_code: "dev-1", interval: 1, expires_in: 60 }, { signal: ac.signal })
  setTimeout(() => ac.abort(), 100)
  await assert.rejects(p, /cancelled/i)
  pendingLeft = 1
})

test("workspace: first one from the session, or the one named by ZO_CLOUD_WORKSPACE_ID", async () => {
  const first = await auth.pickWorkspace("acc-1")
  assert.equal(first.id, WS)
  assert.equal(first.count, 2)
  process.env.ZO_CLOUD_WORKSPACE_ID = "wsp_other"
  const named = await auth.pickWorkspace("acc-1")
  assert.equal(named.id, "wsp_other")
  delete process.env.ZO_CLOUD_WORKSPACE_ID
})

test("authorize returns the official page url; callback saves tokens, workspace and email", async () => {
  pendingLeft = 1
  const m = auth.browserMethod()
  assert.equal(m.type, "oauth")
  const a = await m.authorize({})
  assert.equal(a.url, "https://cloud.zo.computer/auth/device/ABCD-1234")
  assert.equal(a.method, "auto")
  assert.match(a.instructions, /ABCD-1234/)
  const r = await a.callback()
  assert.equal(r.type, "success")
  assert.equal(r.access, "acc-1")
  assert.equal(r.refresh, "r1")
  assert.ok(r.expires > Date.now())
  assert.equal(r.workspace_id, WS)
  assert.equal(r.accountId, "lian@example.com")
  assert.equal(r.email, "lian@example.com")
})

test("refresh rotates the refresh token and keeps the old one when none is returned", async () => {
  const rot = await auth.refreshOauth({ type: "oauth", access: "acc-1", refresh: "r1" })
  assert.equal(rot.access, "acc-2")
  assert.equal(rot.refresh, "r2")
  assert.ok(rot.expires > Date.now())
  const keep = await auth.refreshOauth({ type: "oauth", access: "x", refresh: "same" })
  assert.equal(keep.refresh, "same")
})

test("a rejected or missing refresh token marks the account as needing a new sign-in", async () => {
  await assert.rejects(auth.refreshOauth({ type: "oauth", refresh: "revoked" }), (e) => e.signIn === "expired")
  await assert.rejects(auth.refreshOauth({ type: "oauth", refresh: "" }), (e) => e.signIn === "expired")
})

test("browser sign-in sessions work with the shared credential helpers", async () => {
  const a = { type: "oauth", access: "acc-1", refresh: "r1", expires: Date.now() + 1e6, workspace_id: WS }
  const c = lib.credsOf(a)
  assert.equal(c.workspaceId, WS)
  assert.equal(await lib.getToken(c), "acc-1") // the stored token is used as is; magpie renews it
  assert.throws(() => lib.credsOf({ type: "oauth", access: "acc-1" }), (e) => e.signIn === "expired")
  const models = await lib.listModels(a)
  assert.equal(models[0].id, "anthropic/claude-sonnet-5-5")
})

test("plugin offers browser sign-in first, the service account second, and wires refresh", async () => {
  const hooks = await plugin.default()
  assert.deepEqual(hooks.auth.methods.map((m) => m.type), ["oauth", "api"])
  assert.equal(hooks.auth.refresh, auth.refreshOauth)
  assert.ok(hooks.auth.refreshLead > 0)
  const loader = await hooks.auth.loader(async () => ({ type: "oauth", access: "acc-1", refresh: "r1", workspace_id: WS }))
  assert.equal(typeof loader.fetch, "function")
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
})
