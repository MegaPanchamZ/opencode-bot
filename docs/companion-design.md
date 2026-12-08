# Organisation companion: working design

This is the original design sketch. See the [README](../README.md) for the implemented features and deployment instructions.

## Product

A self-hostable, open-source assistant available through Slack, Discord and later other chat adapters. It understands the organisation's documents, projects, terminology and marketing assets; retains private user preferences; organises knowledge; and runs code within enforced resource budgets.

Every response can expose the files and tools involved. Organisation access must remain bounded by the requesting user's permissions and the destination audience. The bot's technical access does not grant a user permission to read something.

## Deployment and code organisation

Start with a modular monolith: one TypeScript application, one database, file storage, and separately isolated worker processes. Avoid a distributed service fleet or a general workflow engine initially.

- `chat`: verifies platform events, maps identity and conversation, sends replies and activity updates. Slack and Discord are adapters at this interface.
- `access`: resolves organisation membership, roles, resource permissions, destination audience and execution budgets. It makes policy decisions independently of the model.
- `assistant`: owns run lifecycle, OpenCode integration, cancellation, scoped context assembly and tool dispatch. Other modules do not depend on OpenCode session details.
- `knowledge`: owns connector access, source inventory, extraction, retrieval, citations, derived asset records and source change proposals. Direct connectors and optional Composio access are adapters behind its interface.
- `memory`: owns explicit personal preferences and facts, with provenance, inspection, correction and deletion. It does not silently become a copy of organisation documents.
- `jobs`: owns durable work scheduling, leases, quotas, isolated execution, output limits, artifacts and cleanup. Code execution and media extraction use separately budgeted worker pools.
- `activity`: records permitted source/tool activity and serves the user-visible run history. It exposes actions and evidence, not private model reasoning.

Keep interfaces small and task-oriented. Add abstraction only where behaviour actually varies. Use explicit dependency injection at module entry points; do not wrap every database query or helper in its own framework.

## Identity, roles and memory

Stable internal organisation and user IDs map to verified platform identities. Cross-platform account linking is explicit. A run carries its organisation, actor, conversation, output audience and policy revision; tools cannot replace those values with model-supplied IDs.

Start with member, maintainer and administrator roles. Role checks govern capabilities such as running code, editing shared knowledge and managing connections. Source-level access checks additionally govern which individual documents and assets can be read. Administering the bot does not automatically grant access to every private document.

Personal memory is scoped by organisation and user. Conversation history is scoped by conversation and authorised participants. Shared knowledge has its own resource permissions. Private memory is only supplied to a run whose output audience permits it; public-channel requests must not reveal private context. Offer a DM continuation when necessary.

Isolation applies equally to messages, agent sessions, tool results, caches, search snippets, embeddings, summaries, logs and generated artifacts. Revoke and delete derived records when their source access is removed. Check access before content reaches the model and again before delivery when a run is long-lived.

## Source inventory and visible activity

Maintain a source record with connector, upstream ID, canonical link, title, media type, owner, access scope, upstream revision, content hash, fetch time, sync status and retention policy. Keep personal and organisation connections explicitly distinct.

Expose these separate states for each run:

1. Discovered: a permitted search returned the source.
2. Fetched: content was retrieved or downloaded.
3. Read: identified text sections, pages, slides, frames or timestamps were supplied to the model.
4. Cited: the answer attributes a claim to that source and revision.
5. Changed: a write was proposed or applied, with its resulting revision.

Use chat activity updates plus a Sources/Activity action for details. A later dashboard can browse connections, indexed sources, sync errors, run history and artifacts through the same application interfaces. Record cache hits and external destinations receiving content. Redact credentials and restrict activity visibility; even filenames can be sensitive.

An event records run ID, actor, connector/account reference, operation, source/artifact reference, version, timestamp, outcome and policy decision. Do not log raw document bodies by default. Coverage reports should say which folders were indexed and when; the assistant must not imply it searched the entire organisation when coverage is partial.

## Organisation knowledge and media

Represent projects, teams, products, campaigns, terminology and brand guidance as source-backed records. Preserve conflicting claims and freshness instead of treating generated summaries as authoritative facts. A graph database is unnecessary for the initial implementation.

For media, retain the original plus separately versioned derivatives: extracted document text, image descriptions and OCR, video keyframes and timestamped transcripts, audio transcripts, and presentation slide references. Record campaign, channel, owner, approval state, dimensions, usage rights and expiry when supplied by a source. Unknown rights or approval remain unknown.

Media processing is asynchronous, size/duration limited and budgeted. Reuse derivatives by content hash only within compatible access scopes. Clearly label model-inferred descriptions. Load relevant sections, thumbnails or clips rather than entire libraries into each prompt.

Organisation tasks include finding the current brand guide, identifying approved campaign assets, detecting duplicate or stale documents, drafting indexes and proposing folder or document reorganisations. Source writes produce a reviewable change set with an upstream revision check. Apply according to the organisation's configured write policy; destructive or externally published changes require explicit authorisation unless already authorised by a suitable workflow.

## Connectors and Composio

The internal connector interface provides permitted search, fetch, change detection, and policy-controlled writes. Connector credentials stay outside prompts and code sandboxes. Connections are selected server-side from verified actor/workspace identity.

Composio is an optional adapter, not the source of application identity, memory or RBAC. Use scoped sessions with explicit connected accounts and tool allowlists. Do not expose unrestricted direct execution, proxy execution or session reconfiguration to the agent. The application enforces write approval before dispatch regardless of connector capabilities.

Upstream OAuth scopes are only an upper bound: workspace-owned credentials still need document-level user access enforcement. If a connector cannot establish that access, restrict it to an explicitly shared collection rather than indexing everything under a powerful account.

Current Composio documentation describes stable per-user session IDs and connected-account selection, but the application chooses the user mapping. Its permission documentation distinguishes session policies from unrestricted direct execution paths and documents limitations in experimental approval handling. [Session identity](https://docs.composio.dev/docs/sessions/create-and-reuse), [action permissions](https://docs.composio.dev/docs/governance/action-permissions).

## Execution and host stability

OpenCode's own shell/file tools must run inside the assigned sandbox or be disabled in favour of controlled execution tools. An application-level tool wrapper alone cannot contain a separate agent runtime with host access. Never share mutable agent state, home directories, credentials or writable workspaces across users.

Each execution has CPU, memory, process, disk, wall-time, output and artifact limits. No host mounts, control socket or application credentials. Network access is policy-controlled. Use an appropriately strong isolation runtime for untrusted code and keep execution away from the application/database host where practical.

The scheduler admits jobs against aggregate resource budgets with reserved host capacity. It enforces per-user and per-organisation fairness, bounded queues and admission rejection when saturated. Use separate capacity for code, indexing and media so bulk ingestion cannot starve chat. Stop kills the complete execution environment; abandoned-job cleanup uses leases and a janitor.

Also cap model turns, token budgets, tool calls, downloads, retries and queued tasks. Persist run state before acknowledging durable work. Deduplicate platform events and retry only operations known to be safe; source writes use idempotency where available and reconcile ambiguous outcomes.

## Clean, fast and maintainable

- Keep chat acknowledgment and progress independent from slow extraction, model calls and code execution.
- Index incrementally using source revisions/hashes; fetch full content lazily and use bounded retrieval.
- Keep cached content and retrieval results scoped to authorisation; refresh permissions independently of content freshness.
- Start with one database for metadata, scoped memory, search, jobs and activity. Add separate infrastructure only for a demonstrated limitation.
- Persist run state; coalesce token updates before chat sends and recover agent streams by resynchronising state. Pin compatible OpenCode client/runtime releases.
- Measure queue age, chat acknowledgment time, retrieval time, model latency, worker memory, saturation and failure rates before optimising.
- Test meaningful contracts: cross-user isolation, revoked access, public-channel output, connector policy enforcement, event deduplication, write retries and sandbox termination/resource limits.

## Open-source and free requirement

The core should be fully source-available under an actual open-source licence, self-hostable and usable without a required paid hosted connector or model subscription. Select and verify dependency licences before implementation. Support an optional local model path, subject to capability, hardware and model-licence verification; hosted models are optional user choices.

Composio's public repository is MIT-licensed, while its hosted product has free allowances and paid plans. That does not establish that the complete hosted connector backend is available for free self-hosting. Treat complete self-hostability as unverified and keep a direct-connector path. [Public repository](https://github.com/ComposioHQ/composio), [pricing](https://composio.dev/pricing).

Free software does not eliminate compute, storage, upstream platform or optional model-provider costs. Document a deployment with no required subscription and its hardware needs; do not promise zero operating cost.

## First useful slice

1. One chat adapter, verified identity, member/admin roles and private memory inspection/deletion.
2. One document connector against an explicitly shared collection, source inventory, read-only retrieval and source/activity visibility.
3. OpenCode runs with isolated state and controlled, queued code execution; demonstrate resource containment and cancellation.
4. Media extraction and campaign asset discovery with source/version references and access inheritance.
5. Proposed documentation edits with review and audit history, then the second chat adapter and optional Composio adapter.

Acceptance example: a member asks for launch assets and the current brand guide. The assistant retrieves only permitted sources, distinguishes approved assets from drafts, cites file revisions, shows which sources were fetched/read, and can draft a campaign index. A different member cannot retrieve the first member's memory or restricted assets, even via search, cached summaries, code tools or activity history.
