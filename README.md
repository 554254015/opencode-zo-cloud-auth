# opencode-zo-cloud-auth

Chat with your **Zo agent** from [magpie](https://usemagpie.ai) (and any OpenCode host that runs provider plugins), in continuous sessions, the way the Zo web app does.

Provider id: `zo-cloud`. Models are referred to as `zo-cloud/<model>`.

## How it works

The plugin speaks the same protocol the Zo web app uses for its chat:

| Step | Zo API |
|---|---|
| send a message | `POST /zo-system-api/v1/invoke`, action `zo.agent.send` (returns `session_id`) |
| continue the conversation | the same call with that `session_id` |
| receive the reply | `GET /zo-system-api/v1/agent-sessions/{session_id}/stream` (server-sent events), resumed with `last_event_id` after a dropped connection |

- **Continuous conversations.** The first message of a conversation opens a Zo session. Every later turn of the same conversation is sent to that session and carries only the new message; Zo keeps the history. If a conversation was never seen by this plugin (for example after a restart), the history so far is sent once as context and a new session starts.
- **Real streaming.** Reply text is forwarded as it arrives.
- **Tool activity.** The Zo agent runs its own tools on the Zo side. Each tool it starts is shown as a `[tool] name` line in the reasoning stream.
- Your client's system prompt is passed to Zo as instructions in the first message of a session.

## Sign in

Two ways, the first is the default:

### 1. Browser sign-in (your Zo account)

Choose **Browser sign-in (Zo account)** in magpie, or run `magpie plugin login zo-cloud`. magpie opens the official Zo page (`cloud.zo.computer/auth/device/...`), you sign in and approve there, and the plugin finishes the sign-in by itself (OAuth 2.0 device authorization grant, RFC 8628). The plugin never sees your password and needs no secret.

- If your account has several workspaces, the first one is used; set `ZO_CLOUD_WORKSPACE_ID` to pick another.
- magpie stores the access and refresh tokens and renews them before they expire (`auth.refresh`); Zo rotates the refresh token on every renewal and magpie keeps the new one.
- If a renewal is rejected, the account is marked as needing a new sign-in.
- The plugin identifies itself with its own client id. It does not borrow the official Zo CLI's id. Override with `ZO_CLOUD_CLIENT_ID` if Zo asks you to.

### 2. Zo service account (headless / CI)

For machines with no browser. You enter three values:

| Field | Where to find it |
|---|---|
| Workspace ID | Zo workspace settings (starts with `wsp_`) |
| Client ID / secret | Service accounts, then Create credential (the secret is shown once) |

The plugin exchanges them for a five minute bearer token (OAuth `client_credentials`) and renews it by itself.

Either way, credentials stay in magpie's own `plugin-auth.json`; the plugin writes no files. It talks only to `auth.zo.computer` and `api.zo.computer`.

Optional: set `ZO_CLOUD_AGENT_ID` to chat with a specific agent. By default the first agent in the workspace is used.

## Limits you should know

- **Your client's tools.** The Zo agent runs its own tools on the Zo side (machines, browser, database, connections you set up in Zo). The tools of the app calling this provider are offered to the model as text and read back into `tool_calls` by the plugin, on either path.
- **Token counts.** `zo.model.generate_text` reports real usage; a Zo agent session only gives estimates.
- **Very long conversations.** By default the plugin talks to the model directly (`zo.model.generate_text`), which takes the whole messages array and uses the model's real context window — 1M tokens for the Gemini 4 models — and is stateless, so every request carries the conversation again. Set `ZO_CLOUD_MODE=agent` to go back to a Zo agent session instead: that one keeps the history on Zo's side, but Zo caps a new session's first message at about 99,000 characters, so a long history is refused once with `context_length_exceeded` so your client can compact it.
- The service account must be allowed to use agents in the workspace.
- Unofficial. Not made or endorsed by Zo.

## Install

Install straight from GitHub. No npm account or publishing step is needed.

**Magpie GUI:** Plugins → Installed → in the "Have one in mind?" box, enter:

```text
github:tainyiyun/opencode-zo-cloud-auth
```

Then click Install.

**Command line:**

```sh
magpie plugin add github:tainyiyun/opencode-zo-cloud-auth
magpie plugin login zo-cloud
magpie provider test zo-cloud
```

**Let your AI do it.** Tell the assistant in Magpie:

> Install github:tainyiyun/opencode-zo-cloud-auth, then sign me in to Zo.

The browser sign-in opens the official Zo page; you approve there and the plugin finishes by itself.

**From a local folder:** `magpie plugin add ./opencode-zo-cloud-auth`.

Provider id after install: `zo-cloud`. Models are used as `zo-cloud/<model>`.

## Develop

```
npm test
```

The tests run against a local mock of the Zo protocol (sessions, SSE events, resume); they need no account.

## License

MIT
