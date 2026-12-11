// Zo Cloud provider plugin for magpie / OpenCode.
// Sign in: browser (OAuth device flow on the official Zo page) or a Zo service account (headless / CI).
// Chat: continuous Zo agent sessions (chat.mjs). Models come from zo.model.list.
import { PROVIDER_ID, DEFAULT_MODEL, credsOf, getToken, getSession, listModels, modelEntry, apiBase } from './lib.mjs'
// direct.mjs: zo.model.generate_text, the model's real context window, the client's tools offered as text.
// chat.mjs: a Zo agent session, which Zo caps at 99,000 characters on a new session's first message.
// ZO_CLOUD_MODE=agent goes back to the agent-session path.
import { handleChat as directChat } from './direct.mjs'
import { handleChat as agentChat } from './chat.mjs'

const handleChat = (auth, input, init, getAuth) =>
  process.env.ZO_CLOUD_MODE === 'agent' ? agentChat(auth, input, init, getAuth) : directChat(auth, input, init)
import { browserMethod, refreshOauth } from './auth.mjs'
import { usage } from './usage.mjs'

const DOCS = 'https://alpha-app.zo.computer/docs/guide/authentication'
const signedIn = (a) => a?.type === 'api' || a?.type === 'oauth'

async function verify(inputs) {
  const workspaceId = String(inputs?.workspace_id ?? '').trim()
  const clientId = String(inputs?.client_id ?? '').trim()
  const clientSecret = String(inputs?.client_secret ?? '').trim()
  if (!workspaceId || !clientId || !clientSecret) return { type: 'failed', error: 'Workspace ID, client ID and client secret are all required.' }
  const metadata = { workspace_id: workspaceId, client_id: clientId, client_secret: clientSecret }
  const probe = { type: 'api', key: clientId, metadata }
  try {
    await getToken({ clientId, secret: clientSecret }, { force: true })
    const models = await listModels(probe) // proves the workspace id and the service account's access
    if (!models.length) return { type: 'failed', error: 'Signed in, but this workspace lists no text models.' }
    const session = await getSession(probe)
    const ws = session?.workspaces?.find?.((w) => w.workspace_id === workspaceId || w.id === workspaceId)
    return {
      type: 'success',
      key: clientId,
      accountId: ws?.name || workspaceId,
      metadata: { ...metadata, workspace_name: ws?.name },
    }
  } catch (e) {
    return { type: 'failed', error: e?.message || String(e) }
  }
}

export const ZoCloudAuthPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER_ID] ??= {
      name: 'Zo Cloud',
      npm: '@ai-sdk/openai-compatible',
      api: apiBase(),
      models: {
        [DEFAULT_MODEL]: {
          name: 'Claude Sonnet 5.5',
          limit: { context: 1000000, output: 32000 },
          tool_call: false,
        },
      },
    }
  },

  auth: {
    provider: PROVIDER_ID,
    // magpie calls refresh() shortly before an OAuth account's token expires and stores what it returns.
    refreshLead: 5 * 60 * 1000,
    refresh: refreshOauth,
    usage,
    methods: [
      browserMethod(),
      {
        type: 'api',
        label: 'Zo service account (headless / CI)',
        labels: { zh: 'Zo 服务账号（无头/CI 环境）', en: 'Zo service account (headless / CI)' },
        prompts: [
          { type: 'text', key: 'workspace_id', message: 'Workspace ID (shown in the Zo workspace settings)', placeholder: 'wsp_...' },
          { type: 'text', key: 'client_id', message: 'Service account client ID' },
          { type: 'password', key: 'client_secret', message: `Service account client secret (create one under Service accounts, see ${DOCS})` },
        ],
        authorize: verify,
      },
    ],
    async loader(getAuth) {
      const first = await getAuth()
      if (!signedIn(first)) return {}
      return {
        baseURL: apiBase(),
        apiKey: 'zo-cloud', // placeholder; the real credentials are attached inside fetch
        async fetch(input, init) {
          const auth = await getAuth() // already renewed by magpie for browser sign-ins
          return handleChat(auth, input, init, getAuth)
        },
      }
    },
  },

  provider: {
    id: PROVIDER_ID,
    async models(provider, { auth } = {}) {
      if (!signedIn(auth)) return provider.models
      try {
        const list = await listModels(auth)
        if (!list.length) return provider.models
        return Object.fromEntries(list.map((m) => [m.id, m]))
      } catch (e) {
        if (e?.signIn) throw e // magpie marks the account as needing a new sign-in
        return provider.models // keep the previous list
      }
    },
  },
})

export default ZoCloudAuthPlugin
export const _internal = { verify, credsOf, modelEntry }
