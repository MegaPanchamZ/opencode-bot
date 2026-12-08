# OpenCode SDK research

Checked 2026-12-08 against official documentation and the official `anomalyco/opencode` repository. Research only; nothing installed or executed.

## Current package split

- **`@opencode/sdk` embeds the host.** `OpenCode.create()` assembles the server and invokes its HTTP router in memory, without opening a listener. Dispose with `await using` or `await opencode.close()`. It exposes the generated client plus `sessions` and `events` aliases. [SDK overview](https://opencode.ai/docs/build/sdk), [official documentation source](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/build/sdk/index.mdx).
- **`@opencode/client` connects over HTTP.** Use `OpenCode.make({ baseUrl, headers })` for a separately running server. It supports custom fetch, authentication headers, and per-operation request options. The Node-specific `@opencode/client/service` provides `Service.discover`, `ensure`, `stop`, and `headers`; ordinary client entrypoints are browser-compatible. [Network client docs](https://opencode.ai/docs/build/client).
- Both manifests on `dev` currently declare **2.4.5**. This verifies repository state, not the latest published npm dist-tag. [SDK manifest](https://github.com/anomalyco/opencode/blob/dev/packages/sdk/package.json), [client manifest](https://github.com/anomalyco/opencode/blob/dev/packages/client/package.json).

## Sessions, prompting, permissions, cancellation

Current creation/prompt shapes are `session.create({ location: { directory } })` and `session.prompt({ sessionID, text })`; embedded examples use `sessions` instead. [Client example](https://opencode.ai/docs/build/client), [embedded example](https://opencode.ai/docs/build/sdk).

Prompt resolves when queued, **not when generation finishes**. Track `session.execution.*` or use `experimental.session.wait`, then retrieve messages. Wait is process-local and explicitly experimental. Text streaming includes `session.text.delta`. Pending permissions can be listed with `session.permission.list` and answered with `session.permission.reply`; reply values are `once`, `always`, or `reject`. Events include `permission.asked` and `permission.replied`. Actual execution cancellation uses `session.interrupt({ sessionID })`; `resume=true` may continue pending steering/control work. [Official API reference](https://opencode.ai/docs/build/api).

Request `AbortSignal` and breaking a subscription cancel the request/subscriber; do not assume they stop the agent. [Client cancellation](https://opencode.ai/docs/build/client), [execution interrupt API](https://opencode.ai/docs/build/api).

## Streaming and recovery

Consume `client.event.subscribe()` directly with `for await`. Subscribers share a lazy connection. Streams have **no replay or automatic reconnection**; a source failure ends subscribers. Re-subscribe and resync after recovery. Slow consumers backpressure the shared source, so buffer before slow chat-platform sends. Subscription cancellation is local; the last subscriber closes the connection. [Network streaming contract](https://opencode.ai/docs/build/client).

The API additionally documents an experimental durable session log (`experimental.session.log`, `after`, `follow`) for recovery; assess its compatibility before relying on it. [API reference](https://opencode.ai/docs/build/api).

## Older examples are a different API generation

The official **v1.2.0** manifest names `@opencode-ai/sdk`. Its `createOpencode()` creates a server and network client; server source spawns the `opencode serve` executable. This differs materially from today's embedded host. [Old manifest](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/sdk/js/package.json), [old factory](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/sdk/js/src/index.ts), [old process management](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/sdk/js/src/server.ts).

Old examples use `createOpencodeClient`, `{ path: { id }, body: { parts: [...] } }`, `.data` responses, `session.abort`, and `const events = await client.event.subscribe(); for await (... of events.stream)`. Do not copy these into current packages by changing only the import name. [Version-pinned official v1 SDK docs](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/web/src/content/docs/sdk.mdx).

## Bot assessment and remaining checks

Both current approaches fit a coding bot. Prefer the network client when connecting to an existing OpenCode service or separating bot and agent lifecycles; use the embedded SDK when the bot should own the host in its process. This is an architectural recommendation based on the documented split.

The bot should persist chat/conversation-to-session mappings, route events by session, track completion separately from enqueueing, throttle outgoing updates, recover subscriptions, and provide permission and stop controls. These are application responsibilities inferred from the contracts above.

Before implementation, verify published package versions, selected runtime compatibility, exact generated input/result types, service authentication, provider credentials, permission policy, and persistence/isolation requirements. This quick review did not install packages, test a runtime, or establish npm publication availability. The API reference labels its surface experimental; pin compatible client/server versions and validate against the installed release.
