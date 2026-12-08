# Organisation Companion setup and reference

[Back to the quick start](../README.md)

Self-hosted assistant for the browser, Slack, and Discord backed by a single SQLite database. Each run records the sources it listed, discovered, fetched, read, inspected, and cited. Personal memory stays with the enrolled user in private interactions, and organisation documents stay scoped to members of that organisation.

## Quick start

Requires **Node.js 24** (`>=24.0.0`, for built-in `node:sqlite`) and either a local OpenAI-compatible model endpoint or an authenticated OpenCode `2.4.6` server. Docker is optional and is not needed for text uploads or chat.

### 1. Install and create an admin user

```bash
npm ci
npm run cli -- user:add example alice admin
```

Save the `token` printed in the JSON output. Only its SHA-256 hash is stored in `data/companion.sqlite`, so the token cannot be recovered later (rotate it with `user:rotate-token` if lost).

### 2. Start the app with a model backend

Choose **one** of the two model paths below.

#### Option A: Local OpenAI-compatible model (no OpenCode server)

Works with any OpenAI-compatible `/chat/completions` server (such as Ollama). Choose a model that follows JSON instructions reliably.

```bash
MODEL_BACKEND=compatible \
MODEL_BASE_URL=http://127.0.0.1:11434/v1 \
MODEL_NAME=qwen3:8b \
npm start
```

- Set `MODEL_API_KEY` if the endpoint requires Bearer authentication.
- Set `MODEL_JSON_MODE=false` if the endpoint rejects `response_format: { type: "json_object" }`.

#### Option B: Authenticated OpenCode server (default backend)

Configure a model in the dedicated OpenCode `2.4.6` server's base configuration (for example `~/.config/opencode/opencode.jsonc`), or pass both `MODEL_PROVIDER` and `MODEL_NAME` to Organisation Companion. Because `opencode serve` generates a new random password on every start when `OPENCODE_PASSWORD` is unset, set a shared password in both terminals.

Terminal 1 (OpenCode server):

```bash
read -rsp 'OpenCode password: ' OPENCODE_PASSWORD && printf '\n'
export OPENCODE_PASSWORD
opencode serve --hostname 127.0.0.1 --port 4096
```

Terminal 2 (Organisation Companion):

```bash
read -rsp 'OpenCode password: ' OPENCODE_PASSWORD && printf '\n'
export OPENCODE_PASSWORD
npm start
```

Organisation Companion calls stateless text generation through `@opencode/client` (`2.4.6`), owns conversation state and tool dispatch itself, and does not expose OpenCode's native shell or filesystem tools to chat users. See [OpenCode configuration](https://opencode.ai/docs/config/) and [OpenCode server authentication](https://opencode.ai/docs/cli/web/).

### 3. Verify in the browser

1. Open `http://127.0.0.1:3000`.
2. Paste your saved admin token into **Access token** and click **Connect**.
3. Under **Documents and assets**, upload a `.md` or `.txt` file.
4. Ask a question about it under **Ask**, then check **Sources and activity** to inspect the recorded discovery, read, and citation trail.

## Slack and Discord

Browser access works without `config.json`. To enable chat integrations, copy [examples/config.example.json](../examples/config.example.json) to `config.json` (or set `CONFIG_PATH`) and map each verified `(platform, workspace, user)` tuple to an enrolled `principal` ID.

Use the same `principal` across two platforms only when you intend to share that user's personal memory, private documents, and run history across them. Validate `config.json` syntax, duplicate mappings, MCP rules, and configured MCP header variables with:

```bash
npm run cli -- config:check
```

Note that `config:check` validates config structure and environment variables; it does not check whether mapped principals exist in the SQLite database.

### Chat commands

Built-in commands accept either `/` or `!` as a prefix:

- `/help` — list commands
- `/sources` — list up to 30 permitted documents
- `/activity RUN_ID` — view recorded source and tool activity for a run in the same audience
- `/status RUN_ID` — view run status, answer, or error
- `/stop [RUN_ID]` — cancel a specific run or the latest active run in the current conversation and audience
- `/memory`, `/remember KEY=VALUE`, `/forget KEY` — manage personal memory (**private** DMs only)

### Slack

- **Environment variables:** `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` (Socket Mode; both are required when enabling Slack).
- **Slack app settings:** enable Socket Mode with `connections:write` on the app-level token; add bot scopes `app_mentions:read`, `chat:write`, and `im:history`; subscribe to events `app_mention` and `message.im`. See [Slack Socket Mode setup](https://docs.slack.dev/apis/events-api/using-socket-mode/).
- **Identity mapping:** set `workspace` to the Slack workspace/team ID (`T...`) and `user` to the Slack member ID (`U...`).
- **Audience and replies:** channel `@mentions` run in **shared** (organisation-only) context and return ephemeral replies visible only to the requester. Direct messages (`message.im`) run in **private** context and can access personal memory, private documents, and configured private MCP connections.
- **Commands in Slack:** use the `!` prefix (`!help`, `!sources`, `!activity RUN_ID`, `!status RUN_ID`, `!stop [RUN_ID]`, `!memory`, `!remember KEY=VALUE`, `!forget KEY`) so Slack delivers commands to the bot instead of intercepting leading `/` slash commands. Replies escape `<`, `>`, and `&` and disable markdown parsing and link unfurling.

### Discord

- **Environment variables:** `DISCORD_TOKEN` and `DISCORD_APPLICATION_ID` (both required when enabling Discord).
- **Discord app settings:** install the app with application commands enabled. The bot uses only the default `Guilds` gateway intent (no privileged Message Content intent) and upserts its global `/companion message:…` and `/verify` slash commands on startup without overwriting other commands. See [Discord interactions](https://docs.discord.com/developers/interactions/receiving-and-responding).
- **Identity mapping:** set `workspace` to the Discord guild (server) ID for server channels, or the literal string `"dm"` for direct messages, and `user` to the Discord user ID.
- **Audience and replies:** guild interactions run in **shared** (organisation-only) context; DM interactions run in **private** context. All replies are deferred ephemerally with mention parsing disabled. Replies longer than 1,950 characters are truncated inline and followed up with an ephemeral `companion-answer.txt` attachment containing the full text. Pass commands inside the `message` option (for example `/companion message:/help` or `/companion message:/stop`).

### Discord self-service verification

Server administrators can require proof of a company email address, manual review against custom criteria, or both. This grants an **OpenBot role and bot access** in that server; it does not assign Discord roles or change channel permissions.

1. Bootstrap an OpenBot `admin` with `user:add`, and map their Discord guild/user IDs to that principal in `config.json` as above. Restart the bot. Managing verification requires both an enrolled OpenBot administrator in the organisation and Discord's **Manage Server** permission.
2. Run `/verify configure approval:true domains:company.com criteria:Provide your employee number role:reader`. Domains are comma-separated exact domains; subdomains must be listed separately. Omit domains for manual review only, or set `approval:false` with domains for automatic email-based enrollment. Custom criteria always require manual approval. Verified users can receive only `reader` (default) or `member`.
3. Users run `/verify requirements`, then `/verify apply email:alice@company.com evidence:Employee 42`. Applications and codes are submitted through ephemeral slash-command replies. For email checks, users run `/verify confirm code:123456` with the code delivered to their inbox.
4. Administrators use `/verify pending` to see email addresses and submitted evidence, then `/verify review user:@alice decision:approve` (or `reject`). `/verify status` shows the applicant their status. `/verify review user:@alice decision:revoke` disables the generated OpenBot account and cancels its active runs.

Configure email delivery on the host before enabling domain checks:

```bash
VERIFICATION_MAIL_URL=https://your-mail-relay.example/send
VERIFICATION_MAIL_TOKEN=your-relay-secret
```

The operator must supply an HTTPS mail relay that accepts `POST` JSON `{ "to": "alice@company.com", "subject": "OpenBot verification code", "text": "..." }` and returns a successful HTTP status after accepting delivery. `VERIFICATION_MAIL_TOKEN`, if set, is sent as a Bearer credential. Configure the sender identity and mail provider in that relay. No email provider is bundled. Without a relay, email verification fails closed; manual approval remains available. Codes are never returned in Discord or written to application diagnostics.

Codes expire after 10 minutes, are stored hashed, allow five attempts, and become unusable after confirmation. Applications require a one-minute cooldown and allow five requests per hour per Discord user or email address within a server. Rules and applications persist in the SQLite database. Custom evidence is evaluated by an administrator, so criteria should explain what proof the user should submit.

Saving rules requires previously self-verified users to apply again. Their generated principal is retained to preserve account data, and the configured role is applied on approval. A disabled or revoked account requires administrator approval before it can regain access, even with an automatic email policy. Verification is scoped to one guild and does not grant DM access. Explicit identities in `config.json` remain trusted, manually enrolled accounts and take precedence over self-service verification; remove those mappings if those users should be subject to verification. Email verification proves ownership of an address, not legal identity.

## Roles, CLI, and HTTP API

### Roles

| Role | Capabilities |
| --- | --- |
| `reader` | Ask questions, search/read permitted documents, manage own personal memory, use own configured private MCP connections. Cannot upload files, run sandbox code, or edit documents. |
| `member` | Everything `reader` can do, plus upload, edit asset metadata on, and delete own `private` documents, and run Bash/Python in the sandbox (when enabled). |
| `maintainer` | Everything `member` can do, plus upload, edit asset metadata on, and delete `organisation` documents, and draft, review, apply, and reject revision-bound document edit proposals. |
| `admin` | Everything `maintainer` can do, plus list organisation members, change other members' roles, and disable or re-enable other members. |

Administrators cannot change their own role or disable themselves via the HTTP API or dashboard (use another administrator or the host CLI). The `admin` role does **not** grant read access to another user's private documents, personal memory, connector snapshots, or run activity.

### Host CLI

Run via `npm run cli -- <command>` (or `node dist/src/cli.js <command>` after `npm run build`):

```bash
npm run cli -- user:add ORG USER [reader|member|maintainer|admin]  # default role: member
npm run cli -- user:list ORG
npm run cli -- user:rotate-token ORG USER
npm run cli -- user:revoke-token ORG USER
npm run cli -- user:disable ORG USER
npm run cli -- user:enable ORG USER
npm run cli -- config:check
COMPANION_TOKEN=... npm run cli -- upload PATH [private|organisation] [METADATA_JSON_FILE]
```

- `user:revoke-token` invalidates the user's browser and HTTP API token without printing a new one; chat access remains active until disabled.
- `user:disable` revokes both chat and HTTP access and cancels the user's queued and running runs; `user:enable` restores access.
- `upload` uploads a local file (up to 8 MiB) to `COMPANION_URL` (default `http://127.0.0.1:3000`).

### HTTP member management

Organisation admins can manage members in the dashboard's **Members** section or via `PATCH /api/members/:id` with a Bearer token and either `{"role":"member"}` or `{"disabled":true}` (one field per request).

## Documents, media, and optional sandbox

### Supported formats

- **Without Docker (default):** UTF-8 text uploads (`.txt`, `.md`, `.csv`, `.json`, `.html`, `.xml`, `.yaml`, `.yml`) and JSON text API uploads (`POST /api/sources` with `content`, stored as `text/markdown`).
- **With Docker sandbox enabled (`EXECUTION_ENABLED=true`):**
  - **PDF** (`.pdf`): text extraction via `pdftotext`.
  - **Images** (`.png`, `.jpg`, `.jpeg`, `.webp`): stream dimensions via `ffprobe` and OCR via `tesseract`.
  - **Audio and video** (`.mp4`, `.mov`, `.webm`, `.mp3`, `.wav`, `.m4a`, `.ogg`): technical format/stream metadata via `ffprobe` only. Upload a text transcript sidecar for speech/content search.
  - **Code execution (`sandbox.run`):** disposable Bash/Python execution for `member` and higher roles.

### Enabling the Docker sandbox

Install Docker on Linux, build the local sandbox image, and start with `EXECUTION_ENABLED=true`:

```bash
npm run sandbox:build
EXECUTION_ENABLED=true npm start
```

Each sandbox container runs `org-companion-sandbox:local` (built from [sandbox/Dockerfile](../sandbox/Dockerfile)) with:

- Explicit copies of only the selected files (up to 8 files, 12 MiB total JSON payload, 16,000-byte code limit) piped over stdin to `/runner.py`
- Non-root user (`65534:65534`), `--network none`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--init`, `--pull=never`, `--log-driver none`, and no host mounts or application environment variables
- Resource limits: `0.5` CPU, `256 MiB` RAM (no swap), `64` processes, `128` open files, `16 MiB` max file size, writable tmpfs `/work` (`64 MiB`) and `/tmp` (`16 MiB`, `noexec`)
- Separate pools: 1 concurrent code job by default (`EXECUTION_CONCURRENCY` 1–4, 30 s default timeout via `EXECUTION_TIMEOUT_MS` 100–60,000 ms, 64,000-byte output cap) and 1 concurrent media extraction job (60 s timeout, 100,000-byte output cap)

Stale worker containers for the installation are removed on startup. If Docker fails to remove a worker container at runtime, execution pauses (`503`) until the operator checks Docker and restarts the app.

> **Isolation boundary:** Docker containers share the host Linux kernel. For deployments serving untrusted users, run on a dedicated worker host or an appropriately isolated container/microVM runtime.

### Optional visual inspection

To inspect visual composition, visible brand elements, and legible text on demand (`knowledge.inspectVisual`), set `VISION_MODEL_NAME` to an image-capable model on an OpenAI-compatible endpoint:

- `VISION_BASE_URL` defaults to `http://127.0.0.1:11434/v1`; set `VISION_API_KEY` only if that endpoint requires Bearer authentication.
- The vision endpoint receives a base64 copy of an authorised image (`.png`, `.jpg`, `.jpeg`, `.webp`) or the **first decoded frame only** of an authorised video (`.mp4`, `.mov`, `.webm`, extracted via `ffmpeg` inside the Docker media sandbox, scaled to at most 512×512 JPEG).
- Because uploading images/videos uses the media sandbox (and video frame extraction also uses it), `EXECUTION_ENABLED=true` is required. Activity records the source and actual inspection coverage (`original image` or `first decoded video frame only`).

### Asset details, edit proposals, and deletion

- **Asset details:** during upload (or later via `PATCH /api/sources/:id` / **Update selected asset**), supply searchable `campaign`, `approval` (`unknown`, `draft`, `approved`), `usageRights`, and `expiry` (`YYYY-MM-DD`). These fields are uploader-supplied; unknown approval and rights remain `unknown`. Filter the source inventory by query, scope, approval, or expired status.
- **Edit proposals:** maintainers and admins can draft (or ask the assistant to draft via `knowledge.propose`), diff, apply, or reject replacement text for managed, non-truncated `text/plain` and `text/markdown` documents. The assistant can never apply proposals itself. Proposals are bound to the document's SHA-256 revision and fail with `409` if the source changed in the meantime.
- **Staleness and deletion:** updating a source's content or asset metadata creates a new revision; completed runs that used the earlier revision remain viewable but are marked stale. Active runs abort if a source they used or the user's personal memory changes mid-run. Deleting a source removes prompts, answers, citations, and activity receipts from runs that used its contents, search excerpts, visual input, execution input, or history references; for completed runs that only `listed` the source in the inventory, deletion removes only that listing entry.

## Optional MCP and scoped Composio

Add Streamable HTTP MCP servers to the `mcp` array in `config.json`, bound to a single `principal` with an explicit non-empty read-tool allowlist:

```json
{
  "identities": [],
  "mcp": [
    {
      "id": "brand-library",
      "principal": "alice",
      "url": "https://mcp.example.org/session",
      "headersEnv": "BRAND_LIBRARY_HEADERS",
      "tools": ["search_documents", "read_document"]
    }
  ]
}
```

Pass authentication headers as a JSON object of string values in the named environment variable, then verify with `config:check`:

```bash
export BRAND_LIBRARY_HEADERS='{"x-api-key":"your-key"}'
npm run cli -- config:check
```

### Enforced MCP guardrails

- **Private only:** `connections.list`, `connections.describe`, and `connections.call` are only available in private interactions (never in Slack channel mentions, Discord guilds, or browser **Organisation only** mode).
- **Transport and credentials:** remote URLs must use HTTPS (`http:` is permitted only for `127.0.0.1`, `localhost`, or `[::1]`), embedded URL credentials and fragments are rejected, HTTP redirects are blocked, and MCP elicitation is omitted. Header secrets stay out of prompts and sandboxes.
- **Allowlist and bounds:** the assistant can inspect input schemas only for explicitly allowlisted tools (`connections.describe`, up to 16,000 characters across at most 5 pages) and can invoke only allowlisted tools (30 s timeout, 256,000-byte streamed response cap, 100,000-character serialized result cap).

### Scoped Composio setup

Direct uploads and self-hosted Streamable HTTP MCP servers work without a Composio account. If you connect Composio:

1. Create a dedicated per-user Composio session and pin the specific connected account.
2. Put the session's Streamable HTTP MCP URL and exact narrow read-only tool names in `config.json`, with session auth headers in `headersEnv`.
3. Avoid allowlisting generic proxy, multi-action, code-execution, or session-management tools.

See [Composio sessions](https://docs.composio.dev/docs/sessions/create-and-reuse) and [Composio action permissions](https://docs.composio.dev/docs/governance/action-permissions).

### Connector snapshots

Each `connections.call` response is recorded as a private snapshot outside the regular document inventory and full-text search index. Review or delete snapshots under **Connector snapshots** in the dashboard.

- Retention is per user: up to **100** snapshots and **30 days** max age. New fetches prune snapshots older than 30 days and the oldest entries above 100, skipping snapshots in use by a currently running job.
- Deleting or pruning a snapshot removes historical answers and activity that depended on it.
- Snapshots record only what the upstream MCP server returned; upstream accuracy and completeness depend on that service.

## Capabilities and limits

- **File and storage quotas:** 8 MiB max file size; 100,000 extracted/indexed characters per document (longer documents are truncated and cannot be edited via proposals); 200 private files / 128 MiB per user; 2,000 total files / 1 GiB per organisation (excluding connector snapshots); max 2 concurrent uploads.
- **Run and context bounds:** max 12 model/tool steps per run; 120 s run timeout; 120,000-character JSON context budget per step; 12,000 characters per `knowledge.read` page (paginated via `offset`); 256,000-byte model response cap; 24,000-character answer cap; up to 20 citations (only sources actually read, visually inspected, or passed into the sandbox during the run can be cited).
- **Concurrency and queues:** `AGENT_CONCURRENCY` defaults to `2` (1–4); max 1 running run and 3 queued+running runs per user; max 32 queued+running runs globally; max 32 in-flight HTTP requests.
- **Personal memory and history:** up to 50 key/value memories per user (key ≤ 100 chars, value ≤ 2,000 chars), changed only via explicit user commands and never injected into shared audiences. Up to 4 recent valid completed turns from the same conversation and audience are supplied as history; forgetting a memory excludes earlier private turns from subsequent model context.
- **Media limits:** audio and video uploads index technical metadata only (no built-in speech transcription); visual inspection of video examines only the first decoded frame.
- **Network and auth limits:** the HTTP server binds to loopback (`127.0.0.1:3000`) by default and uses per-user Bearer tokens with no built-in TLS termination or SSO.

## Deployment and configuration

Build TypeScript output and run under a process supervisor:

```bash
npm run build
node dist/src/main.js
```

- The compiled CLI is `node dist/src/cli.js`.
- Set `DATA_DIR` to a persistent directory (created `0700`; `companion.sqlite` created `0600`) and back up its SQLite database.
- Run **one app process per database**. Startup acquires `companion.sqlite.lock` inside `DATA_DIR`. After an unclean shutdown, confirm the previous process has exited before removing `companion.sqlite.lock` and restarting.
- Use `GET /health` (`200 {"status":"ok"}`) for liveness checks.
- For remote browser access, place the service behind HTTPS and an authenticated deployment environment.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP bind address |
| `PORT` | `3000` | HTTP listen port (`0`–`65535`) |
| `DATA_DIR` | `data` | Directory for `companion.sqlite` and its lock file |
| `CONFIG_PATH` | `config.json` | Path to chat identity and MCP config |
| `AGENT_CONCURRENCY` | `2` | Max concurrent assistant runs (`1`–`4`) |
| `MODEL_BACKEND` | *(OpenCode)* | Set to `compatible` for OpenAI-compatible `/chat/completions` |
| `OPENCODE_URL` | `http://127.0.0.1:4096` | OpenCode server base URL (OpenCode backend) |
| `OPENCODE_PASSWORD` | *(unset)* | Basic-auth password for `opencode serve` |
| `MODEL_PROVIDER` | *(unset)* | Optional OpenCode provider ID (must be set with `MODEL_NAME`) |
| `MODEL_BASE_URL` | `http://127.0.0.1:11434/v1` | Base URL for `MODEL_BACKEND=compatible` |
| `MODEL_NAME` | `qwen3:8b` *(compatible)* | Model ID (`compatible` backend, or with `MODEL_PROVIDER` for OpenCode) |
| `MODEL_API_KEY` | *(unset)* | Optional Bearer token for `MODEL_BACKEND=compatible` |
| `MODEL_JSON_MODE` | `true` | Set to `false` to omit `response_format` on compatible endpoints |
| `VISION_MODEL_NAME` | *(unset)* | Enables `knowledge.inspectVisual` when set |
| `VISION_BASE_URL` | `http://127.0.0.1:11434/v1` | OpenAI-compatible base URL for vision model |
| `VISION_API_KEY` | *(unset)* | Optional Bearer token for vision model |
| `EXECUTION_ENABLED` | `false` | Set to `true` to enable Docker code execution and media extraction |
| `SANDBOX_IMAGE` | `org-companion-sandbox:local` | Docker image tag used for sandbox workers |
| `EXECUTION_CONCURRENCY` | `1` | Max concurrent code execution containers (`1`–`4`) |
| `EXECUTION_TIMEOUT_MS` | `30000` | Code execution timeout in ms (`100`–`60000`) |
| `DOCKER_HOST` | *(system default)* | Optional Docker daemon socket/host passed to `docker` |
| `SLACK_BOT_TOKEN` | *(unset)* | Enables Slack Socket Mode adapter (requires `SLACK_APP_TOKEN`) |
| `SLACK_APP_TOKEN` | *(unset)* | Slack app-level token (`connections:write`) |
| `DISCORD_TOKEN` | *(unset)* | Enables Discord adapter (requires `DISCORD_APPLICATION_ID`) |
| `DISCORD_APPLICATION_ID` | *(unset)* | Discord application ID for `/companion` command registration |
| `COMPANION_TOKEN` | *(unset)* | Personal access token used by `cli upload` |
| `COMPANION_URL` | `http://127.0.0.1:3000` | Target server URL used by `cli upload` |

## Verification

Run the typecheck, unit/integration suite, and production build (no Docker required):

```bash
npm run check
npm run build
```

Run the optional Docker sandbox suite (requires Linux Docker):

```bash
npm run sandbox:build
npm run test:sandbox
```

- `npm run check` runs `tsc --noEmit` and `tsx --test test/*.test.ts` using deterministic mock models and local HTTP fixtures to verify the HTTP API, both model adapters, MCP tool discovery and dispatch, role and tenant isolation, document receipts, edit conflicts, visual inspection coverage, and chat cancellation (skipping the Docker test unless `RUN_SANDBOX_TESTS=1`).
- `npm run test:sandbox` runs real Docker containers to verify explicit file inputs, read-only root filesystem, disabled networking, output caps, PDF/image/audio extraction, video first-frame extraction, timeouts, cancellation, and container cleanup.
- Live Slack, Discord, and Composio integrations require credentials for those installations.
- **Release smoke test:** verified with `Qwen2.5-VL-3B-Instruct` on a local OpenAI-compatible endpoint; the assistant read and cited a sample document through both the compatible adapter and an authenticated OpenCode `2.4.6` server, and the vision adapter identified the colour of a sample image.

## License

Released under the [MIT License](../LICENSE).

Hosting, optional model providers, and upstream chat or MCP services (such as Slack, Discord, or Composio) have their own terms and costs.
