// Browser sign-in for Zo Cloud: OAuth 2.0 device authorization grant (RFC 8628).
//
// magpie opens the official Zo page (cloud.zo.computer/auth/device/...), the user signs in and approves there,
// and the plugin polls the token endpoint. The plugin never sees the user's password and needs no pre-registered
// client credential: the plugin is a public client. magpie stores the returned access/refresh tokens and calls refresh() before expiry.
import { ZoError, apiBase, authBase, RESOURCE, listModels } from "./lib.mjs"

// The plugin's own client id. Zo's device endpoint accepts any public client id; do not borrow the official CLI's.
export const OAUTH_CLIENT_ID = process.env.ZO_CLOUD_CLIENT_ID || "magpie-zo-plugin"
export const SCOPE = "openid profile email offline_access"
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ZoError("Sign-in cancelled", { status: 499, code: "cancelled" }))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new ZoError("Sign-in cancelled", { status: 499, code: "cancelled" }))), { once: true })
  })

async function postForm(path, fields, signal) {
  const res = await fetch(`${authBase()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
    signal,
  })
  const j = await res.json().catch(() => ({}))
  return { res, j }
}

export function fieldsOf(j) {
  return {
    access: j.access_token,
    refresh: j.refresh_token || "",
    expires: Date.now() + (Number(j.expires_in) || 300) * 1000,
  }
}

function claimsOf(jwt) {
  try {
    return JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString("utf8"))
  } catch {
    return {}
  }
}

// ---------------------------------------------------------------- device flow

export async function startDevice({ signal } = {}) {
  const { res, j } = await postForm(
    "/oauth/device_authorization",
    { client_id: OAUTH_CLIENT_ID, resource: RESOURCE, scope: SCOPE },
    signal,
  )
  if (!res.ok || !j.device_code || !(j.verification_uri_complete || j.verification_uri)) {
    throw new ZoError(`Zo did not start the sign-in: ${j.error_description || j.error || `HTTP ${res.status}`}`, { status: res.status || 502 })
  }
  return j
}

export async function pollDevice(d, { signal } = {}) {
  const deadline = Date.now() + (Number(d.expires_in) || 600) * 1000
  let interval = Math.max(Number(d.interval) || 5, 1)
  while (Date.now() < deadline) {
    await sleep(interval * 1000, signal)
    const { res, j } = await postForm(
      "/oauth/token",
      { grant_type: DEVICE_GRANT, device_code: d.device_code, client_id: OAUTH_CLIENT_ID, resource: RESOURCE },
      signal,
    )
    if (res.ok && j.access_token) return j
    if (j.error === "authorization_pending") continue
    if (j.error === "slow_down") { interval += 5; continue }
    if (j.error === "access_denied") throw new ZoError("The sign-in was declined on the Zo page.", { status: 401, code: "unauthenticated" })
    if (j.error === "expired_token") break
    throw new ZoError(`Zo sign-in failed: ${j.error_description || j.error || `HTTP ${res.status}`}`, { status: res.status || 502 })
  }
  throw new ZoError("The sign-in code expired. Start the sign-in again.", { status: 408, code: "expired" })
}

// Which workspace to talk to. A browser sign-in can span workspaces; the API needs one in Zo-Workspace-Id.
export async function pickWorkspace(access, signal) {
  const res = await fetch(`${apiBase()}/session`, { headers: { authorization: `Bearer ${access}`, accept: "application/json" }, signal })
  const j = res.ok ? await res.json().catch(() => null) : null
  const list = (j?.workspaces ?? j?.items ?? []).map((w) => ({ id: w.workspace_id || w.id, name: w.name || w.workspace_name || w.slug })).filter((w) => w.id)
  const wanted = process.env.ZO_CLOUD_WORKSPACE_ID
  const hit = (wanted && list.find((w) => w.id === wanted || w.name === wanted)) || list[0]
  if (hit) return { ...hit, count: list.length }
  if (wanted) return { id: wanted, name: wanted, count: 0 }
  throw new ZoError(
    `Signed in, but could not tell which workspace to use (the session lists none, HTTP ${res.status}). Set ZO_CLOUD_WORKSPACE_ID and sign in again.`,
    { status: 502 },
  )
}

// ------------------------------------------------------------ magpie hooks

export function browserMethod() {
  return {
    type: "oauth",
    label: "Browser sign-in (Zo account)",
    labels: { zh: "账号登录（跳转 Zo 官网）", en: "Browser sign-in (Zo account)" },
    async authorize(_inputs, { signal } = {}) {
      let d
      try {
        d = await startDevice({ signal })
      } catch (e) {
        return { type: "failed", error: e?.message || String(e) }
      }
      return {
        url: d.verification_uri_complete || d.verification_uri,
        method: "auto",
        instructions: `Confirm code ${d.user_code} on the Zo page that opened. / 在打开的 Zo 官网页面确认验证码 ${d.user_code}。`,
        async callback(_code, { signal: s } = {}) {
          try {
            const t = await pollDevice(d, { signal: s || signal })
            const f = fieldsOf(t)
            const ws = await pickWorkspace(f.access, s || signal)
            const probe = { type: "oauth", ...f, workspace_id: ws.id }
            const models = await listModels(probe) // proves the token and workspace work before we save them
            if (!models.length) return { type: "failed", error: "Signed in, but this workspace lists no text models." }
            const claims = claimsOf(t.id_token)
            const email = typeof claims.email === "string" ? claims.email : undefined
            return {
              type: "success",
              ...f,
              accountId: email || ws.name || ws.id,
              ...(email ? { email } : {}),
              workspace_id: ws.id,
              workspace_name: ws.name,
            }
          } catch (e) {
            return { type: "failed", error: String(e?.message || e).slice(0, 400) }
          }
        },
      }
    },
  }
}

// auth.refresh: magpie calls this shortly before `expires` and stores what we return. Refresh tokens rotate.
export async function refreshOauth(auth) {
  const expired = (m) => Object.assign(new ZoError(m, { status: 401, code: "unauthenticated", signIn: "expired" }), { signIn: "expired" })
  if (!auth?.refresh) throw expired("Zo sign-in has expired and cannot be renewed. Sign in again.")
  const { res, j } = await postForm("/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: auth.refresh,
    client_id: OAUTH_CLIENT_ID,
    resource: RESOURCE,
  })
  if (res.ok && j.access_token) {
    const f = fieldsOf(j)
    return { access: f.access, refresh: f.refresh || auth.refresh, expires: f.expires }
  }
  if (j.error === "invalid_grant" || j.error === "invalid_client" || res.status === 401) throw expired("Zo rejected the saved sign-in. Sign in again.")
  throw new ZoError(`Zo could not renew the sign-in: ${j.error_description || j.error || `HTTP ${res.status}`}`, { status: res.status || 502 })
}
