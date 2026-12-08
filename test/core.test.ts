import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Store } from "../src/store.js";
import { Assistant } from "../src/assistant.js";
import { Sandbox } from "../src/sandbox.js";
import { Connectors } from "../src/connectors.js";
import { server } from "../src/http.js";
import { chatCommand, identity } from "../src/chat.js";
import {
  ModelFormatError,
  type Model,
  type VisionModel,
} from "../src/model.js";

function fixture(model: Model, vision?: VisionModel) {
  const store = new Store(":memory:");
  const admin = store.addUser("acme", "amy", "admin", "admin-token");
  const member = store.addUser("acme", "bea", "member", "member-token");
  const outsider = store.addUser("other", "cam", "admin", "external-token");
  const reader = store.addUser("acme", "dan", "reader", "reader-token");
  const sandbox = new Sandbox({
    enabled: false,
    image: "unused",
    concurrency: 1,
    timeoutMs: 1000,
    outputBytes: 2000,
  });
  const assistant = new Assistant(
    store,
    model,
    sandbox,
    new Connectors([]),
    undefined,
    undefined,
    undefined,
    vision && { model: vision, sandbox },
  );
  assistant.start();
  return {
    store,
    admin,
    member,
    outsider,
    reader,
    assistant,
    close: async () => {
      await assistant.stop();
      store.close();
    },
  };
}

test("chat retrieves a permitted revision and records source activity without injecting private context in shared chats", async (t) => {
  let sourceId = "";
  let calls = 0;
  const f = fixture({
    async next(prompt) {
      assert.doesNotMatch(prompt, /PRIVATE-NEEDLE/);
      if (calls++ === 0)
        return { tool: "knowledge.search", input: { query: "logo" } };
      if (calls === 2) {
        assert.match(prompt, new RegExp(sourceId));
        return { tool: "knowledge.read", input: { id: sourceId } };
      }
      assert.match(prompt, /green logo/);
      return { answer: "Use the green logo.", citations: [sourceId] };
    },
  });
  t.after(f.close);
  f.store.remember(f.member, "preference", "PRIVATE-NEEDLE");
  f.store.addSource(f.member, {
    title: "logo private",
    content: "PRIVATE-NEEDLE",
    scope: "private",
  });
  const source = f.store.addSource(f.admin, {
    title: "logo guide",
    content: "Use the green logo.",
    scope: "organisation",
  });
  sourceId = source.id;
  assert.throws(() => f.store.source(f.outsider, source.id), { status: 404 });
  const response = await chatCommand(
    f.store,
    f.assistant,
    f.member,
    "Which logo?",
    "channel",
    "event-1",
    "shared",
  );
  assert.match(response, /green logo/);
  assert.match(response, /logo guide/);
  const [run] = f.store.runs(f.member);
  assert.ok(run);
  assert.deepEqual(
    f.store
      .activity(f.member, run.id)
      .filter((e) => e.source)
      .map((e) => e.kind),
    ["discovered", "fetched", "read", "cited"],
  );
  assert.throws(() => f.store.activity(f.admin, run.id), { status: 404 });
  assert.equal(
    f.assistant.submit(f.member, "channel", "shared", "Which logo?", "event-1")
      .id,
    run.id,
  );
  f.store.deleteSource(f.admin, source.id);
  const removed = f.store.run(f.member, run.id);
  assert.equal(removed.state, "failed");
  assert.equal(removed.answer, null);
  assert.equal(removed.prompt, "");
  assert.deepEqual(f.store.activity(f.member, run.id), []);
});

test("HTTP isolates memory and uploads and enforces role and version checks", async (t) => {
  const f = fixture({
    async next() {
      return { answer: "Ready", citations: [] };
    },
  });
  const app = server(f.store, f.assistant);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(async () => {
    await new Promise<void>((r) => app.close(() => r()));
    await f.close();
  });
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  async function api(
    path: string,
    token?: string,
    method = "GET",
    input?: unknown,
  ) {
    const result = await fetch(base + "/api/" + path, {
      method,
      headers: {
        ...(token ? { authorization: "Bearer " + token } : {}),
        "content-type": "application/json",
      },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: result.status, body: await result.json() };
  }
  assert.equal((await api("memory")).status, 401);
  await api("memory", "member-token", "PUT", {
    key: "style notes",
    value: "private",
  });
  assert.deepEqual((await api("memory", "admin-token")).body, []);
  assert.equal(
    (await api("memory/style%20notes", "member-token", "DELETE")).status,
    200,
  );
  assert.deepEqual((await api("memory", "member-token")).body, []);
  assert.equal(
    (
      await api("sources", "member-token", "POST", {
        scope: "organisation",
        title: "guide",
        content: "text",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await api("sources", "admin-token", "POST", {
        title: "Invalid asset",
        content: "Test",
        metadata: { expiry: "2025-02-29" },
      })
    ).status,
    400,
  );
  const source = await api("sources", "admin-token", "POST", {
    scope: "organisation",
    title: "guide.md",
    base64: Buffer.from("initial").toString("base64"),
    metadata: {
      campaign: "Springfield",
      approval: "approved",
      usageRights: "Internal",
    },
  });
  assert.equal(source.status, 201);
  assert.equal(JSON.parse(source.body.metadata).approval, "approved");
  assert.deepEqual(
    f.store.search(f.member, "Springfield", "shared").map((row) => row.id),
    [source.body.id],
  );
  assert.equal(f.store.search(f.outsider, "Springfield", "private").length, 0);
  assert.equal(
    (await api("sources/" + source.body.id, "external-token")).status,
    404,
  );
  const before = f.assistant.submit(
    f.member,
    "revision-test",
    "shared",
    "Hello",
  );
  await f.assistant.wait(f.member, before.id);
  f.store.record(before, "discovered", {}, source.body);
  const p = await api("proposals", "admin-token", "POST", {
    source: source.body.id,
    content: "first",
  });
  const stale = await api("proposals", "admin-token", "POST", {
    source: source.body.id,
    content: "stale",
  });
  assert.equal(
    (await api("proposals/" + p.body.id + "/apply", "admin-token", "POST"))
      .status,
    200,
  );
  assert.equal(
    (await api("proposals/" + stale.body.id + "/apply", "admin-token", "POST"))
      .status,
    409,
  );
  const after = await api("sources/" + source.body.id, "member-token");
  assert.equal(after.body.content, "first");
  assert.equal(JSON.parse(after.body.metadata).size, 5);
  const historical = await api("runs/" + before.id, "member-token");
  assert.equal(historical.body.stale, true);
  const activity = await api("runs/" + before.id + "/activity", "member-token");
  assert.equal(activity.status, 200);
  assert.ok(
    activity.body.some(
      (event: { revision: string }) => event.revision === source.body.revision,
    ),
  );
  assert.equal(
    (
      await api("sources/" + source.body.id, "member-token", "PATCH", {
        metadata: { campaign: "Secret" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await api("sources/" + source.body.id, "admin-token", "PATCH", {
        metadata: { expiry: "next week" },
      })
    ).status,
    400,
  );
  const asset = await api("sources/" + source.body.id, "admin-token", "PATCH", {
    metadata: { campaign: " New campaign ", expiry: "2028-02-29" },
  });
  assert.equal(JSON.parse(asset.body.metadata).campaign, "New campaign");
  assert.equal(JSON.parse(asset.body.metadata).expiry, "2028-02-29");
  assert.notEqual(asset.body.revision, after.body.revision);
  const maintainer = f.store.addUser(
    "acme",
    "reviewer",
    "maintainer",
    "review-token",
  );
  const review = f.store.propose(f.admin, source.body.id, "review me");
  assert.ok(
    f.store.proposals(maintainer).some((proposal) => proposal.id === review.id),
  );
  assert.deepEqual(f.store.reject(maintainer, review.id), { rejected: true });
  assert.throws(() => f.store.apply(f.admin, review.id), { status: 409 });
  f.store.setToken("acme", "reviewer", "replacement");
  assert.equal((await api("me", "review-token")).status, 401);
  assert.equal((await api("me", "replacement")).status, 200);
  assert.equal((await api("memory/%ZZ", "member-token", "DELETE")).status, 400);
  assert.equal(
    (await api("members/bea", "member-token", "PATCH", { role: "admin" }))
      .status,
    403,
  );
  assert.equal(
    (await api("members/bea", "admin-token", "PATCH", { role: "reader" }))
      .status,
    200,
  );
  assert.equal((await api("me", "member-token")).body.role, "reader");
  assert.equal(
    (
      await api(
        "sources?scope=organisation&q=New+campaign&approval=approved&limit=1",
        "member-token",
      )
    ).body[0].id,
    source.body.id,
  );
  assert.equal(
    (await api("sources?scope=organisation&offset=1", "member-token")).body
      .length,
    0,
  );
  assert.equal((await api("sources?limit=zero", "member-token")).status, 400);
  assert.equal(
    (await api("sources/" + source.body.id + "/extra", "member-token")).status,
    404,
  );
  assert.equal((await api("members", "member-token")).status, 403);
  assert.ok(
    (await api("members", "admin-token")).body.some(
      (user: { id: string }) => user.id === f.member.id,
    ),
  );
  assert.equal(
    (await api("members/bea", "admin-token", "PATCH", { role: ["admin"] }))
      .status,
    400,
  );
  assert.equal(
    (await api("members/bea", "admin-token", "PATCH", { disabled: true }))
      .status,
    200,
  );
  assert.equal((await api("me", "member-token")).status, 401);
  assert.throws(() => f.store.user(f.member.id), { status: 403 });
  assert.equal(
    (await api("members/bea", "admin-token", "PATCH", { disabled: false }))
      .status,
    200,
  );
  assert.equal((await api("me", "member-token")).status, 200);
});

test("run cancellation, reader shell denial, identity mapping and fabricated citations", async (t) => {
  const f = fixture({
    async next(prompt, signal) {
      const ctx = JSON.parse(prompt);
      if (ctx.question === "wait")
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      if (ctx.question === "fabricate")
        return { answer: "Fake", citations: ["fiction"] };
      if (!ctx.trace.length)
        return { tool: "sandbox.run", input: { code: "echo hello" } };
      assert.match(prompt, /This role cannot perform/);
      return { answer: "Execution denied", citations: [] };
    },
  });
  t.after(f.close);
  const config = {
    identities: [
      {
        platform: "slack" as const,
        workspace: "TEAM",
        user: "U1",
        principal: "bea",
      },
    ],
    mcp: [],
  };
  assert.deepEqual(
    { ...identity(f.store, config, "slack", "TEAM", "U1") },
    f.member,
  );
  assert.throws(() => identity(f.store, config, "slack", "WRONG", "U1"), {
    status: 403,
  });
  const blocked = f.assistant.submit(f.reader, "dm", "private", "run");
  assert.equal(
    (await f.assistant.wait(f.reader, blocked.id)).answer,
    "Execution denied",
  );
  const fake = f.assistant.submit(f.member, "dm", "private", "fabricate");
  assert.equal((await f.assistant.wait(f.member, fake.id)).state, "failed");
  const pending = f.assistant.submit(f.member, "dm", "private", "wait");
  assert.throws(() => f.assistant.cancel(f.admin, pending.id), { status: 404 });
  f.assistant.cancel(f.member, pending.id);
  assert.equal(
    (await f.assistant.wait(f.member, pending.id)).state,
    "cancelled",
  );
});

test("forgotten memory is excluded from subsequent model context and prior answers", async (t) => {
  const f = fixture({
    async next(prompt) {
      const context = JSON.parse(prompt);
      if (context.question === "first") {
        assert.match(prompt, /FORGOTTEN-VALUE/);
        return { answer: "FORGOTTEN-VALUE", citations: [] };
      }
      assert.doesNotMatch(prompt, /FORGOTTEN-VALUE/);
      return { answer: "Clean context", citations: [] };
    },
  });
  t.after(f.close);
  f.store.remember(f.member, "example", "FORGOTTEN-VALUE");
  const first = f.assistant.submit(f.member, "dm", "private", "first");
  assert.equal((await f.assistant.wait(f.member, first.id)).state, "completed");
  f.store.forget(f.member, "example");
  const next = f.assistant.submit(f.member, "dm", "private", "second");
  assert.equal(
    (await f.assistant.wait(f.member, next.id)).answer,
    "Clean context",
  );
});

test("chat publishes a run ID before completion and stops the active conversation", async (t) => {
  const f = fixture({
    async next(_context, signal) {
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  });
  t.after(f.close);
  const send = (
    message: string,
    event = message,
    ready?: (id: string) => Promise<void>,
  ) =>
    chatCommand(
      f.store,
      f.assistant,
      f.member,
      message,
      "thread",
      event,
      "private",
      ready,
    );
  let id: string | undefined;
  const active = send("slow request", "slow", async (runId) => {
    id = runId;
  });
  assert.ok(id);
  assert.equal(f.store.run(f.member, id).state, "running");
  assert.match(await send("!status " + id), /running/);
  assert.equal(await send("!stop"), "Run cancelled.");
  assert.match(await active, /Cancelled by user/);
  await assert.rejects(send("/stop " + id), { status: 409 });
  await assert.rejects(send("!remember topic= "), { status: 400 });
  assert.equal(await send("!remember theme=green"), "Memory saved.");
  assert.match(await send("!memory"), /theme: green/);
  assert.match(await send("!status " + id), /Cancelled by user/);
  assert.equal(f.store.activity(f.member, id).at(-1)?.kind, "stopped");
});

test("invalid actions get one repair attempt and readers can list only accessible documents", async (t) => {
  const f = fixture({
    async next(input) {
      const context = JSON.parse(input);
      if (context.repair) return { tool: "knowledge.list", input: {} };
      if (!context.trace.length) throw new ModelFormatError();
      assert.match(input, /public logo/);
      assert.doesNotMatch(input, /personal logo|connector-only/);
      return { answer: "Inventory ready", citations: [] };
    },
  });
  t.after(f.close);
  f.store.addSource(f.admin, {
    title: "public logo",
    scope: "organisation",
    content: "brand",
  });
  f.store.addSource(f.admin, {
    title: "personal logo",
    scope: "private",
    content: "personal",
  });
  const snapshot = f.store.addConnectorSnapshot(
    f.reader,
    "connector-only",
    "indexed keyword",
    {},
  );
  assert.equal(
    f.store.search(f.reader, "indexed keyword", "private").length,
    0,
  );
  assert.equal(f.store.snapshots(f.reader)[0]?.id, snapshot.id);
  assert.throws(() => f.store.source(f.admin, snapshot.id), { status: 404 });
  const run = f.assistant.submit(
    f.reader,
    "inventory",
    "private",
    "list documents",
  );
  assert.equal(
    (await f.assistant.wait(f.reader, run.id)).answer,
    "Inventory ready",
  );
});

test("catalog edits preserve history and connector retention is per user", async (t) => {
  const f = fixture({
    async next(input) {
      const context = JSON.parse(input);
      return context.trace.length
        ? { answer: "Inventory reviewed", citations: [] }
        : { tool: "knowledge.list", input: {} };
    },
  });
  t.after(f.close);
  const listed = f.store.addSource(f.admin, {
    title: "Asset",
    content: "Brand reference",
    scope: "organisation",
    metadata: {
      filename: "file.png",
      analysis: "Extracted document text",
      approval: "unknown",
    },
  });
  const run = f.assistant.submit(
    f.member,
    "catalog",
    "shared",
    "show the catalog",
  );
  await f.assistant.wait(f.member, run.id);
  const listedReceipt = f.store
    .activity(f.member, run.id)
    .find((receipt) => receipt.kind === "listed");
  assert.equal(listedReceipt?.source, listed.id);
  assert.equal(f.store.search(f.member, "approval", "shared").length, 0);
  f.store.updateAssetMetadata(f.admin, listed.id, { campaign: "Winter" });
  assert.equal(f.store.validSources(f.member, run), true);
  f.store.deleteSource(f.admin, listed.id);
  assert.equal(f.store.run(f.member, run.id).answer, "Inventory reviewed");
  assert.ok(
    !f.store
      .activity(f.member, run.id)
      .some((entry) => entry.source === listed.id),
  );
  const yours = f.store.addConnectorSnapshot(
    f.reader,
    "Independent",
    "result",
    {},
  );
  const previous = f.store.addConnectorSnapshot(
    f.member,
    "First",
    "old result",
    {},
  );
  for (let i = 0; i < 100; i++)
    f.store.addConnectorSnapshot(f.member, "Result " + i, "result", {});
  assert.equal(f.store.snapshots(f.member).length, 100);
  assert.throws(() => f.store.source(f.member, previous.id), { status: 404 });
  assert.equal(f.store.source(f.reader, yours.id).id, yours.id);
});

test("document search uses exact metadata terms and updates its index after edits", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const actor = store.addUser("acme", "amy", "admin", "admin-token");
  const guide = store.addSource(actor, {
    title: "Brand guide",
    content: "Choose the green logo.",
    scope: "organisation",
    metadata: {
      approval: "approved",
      campaign: "Spring launch",
      expiry: "2000-01-01",
    },
  });
  store.addSource(actor, {
    title: "Budget",
    content: "Cost estimates.",
    scope: "organisation",
    metadata: { approval: "draft", usageRights: "Internal" },
  });
  const ids = (query: string) =>
    store.search(actor, query, "shared").map(({ id }) => id);
  assert.deepEqual(ids("find a guide"), [guide.id]);
  assert.deepEqual(ids("spring"), [guide.id]);
  assert.deepEqual(
    store
      .sources(actor, "shared", 20, 0, { expired: true })
      .map(({ id }) => id),
    [guide.id],
  );
  assert.deepEqual(ids("ring"), []);
  store.updateAssetMetadata(actor, guide.id, { campaign: "Winter launch" });
  assert.deepEqual(ids("spring"), []);
  assert.deepEqual(ids("winter"), [guide.id]);
  store.deleteSource(actor, guide.id);
  assert.deepEqual(ids("winter"), []);
});

test("deleting a read source during an async tool prevents another model request", async (t) => {
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let release!: (description: string) => void;
  const description = new Promise<string>((resolve) => {
    release = resolve;
  });
  let sourceId: string;
  let imageId: string;
  let calls = 0;
  const f = fixture(
    {
      async next() {
        if (++calls === 1)
          return { tool: "knowledge.read", input: { id: sourceId } };
        if (calls === 2)
          return { tool: "knowledge.inspectVisual", input: { id: imageId } };
        return { answer: "Unexpected request", citations: [] };
      },
    },
    {
      async describe() {
        markEntered();
        return description;
      },
    },
  );
  t.after(async () => {
    release("An image");
    await f.close();
  });
  sourceId = f.store.addSource(f.admin, {
    title: "Restricted draft",
    scope: "organisation",
    content: "An unpublished guide.",
  }).id;
  imageId = f.store.addSource(f.admin, {
    title: "Brand.png",
    scope: "organisation",
    mime: "image/png",
    content: "",
    bytes: Buffer.from("fixture"),
  }).id;
  const run = f.assistant.submit(
    f.member,
    "channel",
    "shared",
    "Review the brand assets",
  );
  await entered;
  f.store.deleteSource(f.admin, sourceId);
  release("An image");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(f.store.run(f.member, run.id).state, "failed");
  assert.deepEqual(f.store.activity(f.member, run.id), []);
});

test("visual inspection only forwards permitted media and records source coverage", async (t) => {
  let sourceId: string;
  let inspections = 0;
  const f = fixture(
    {
      async next(input) {
        const context = JSON.parse(input);
        if (!context.trace.length)
          return { tool: "knowledge.inspectVisual", input: { id: sourceId } };
        if (context.audience === "shared") {
          assert.match(input, /Source not found/);
          return { answer: "Source unavailable", citations: [] };
        }
        assert.match(input, /Blue shapes/);
        return { answer: "Blue shapes", citations: [sourceId] };
      },
    },
    {
      async describe(url) {
        inspections++;
        assert.ok(url.startsWith("data:image/png;base64,"));
        return "Blue shapes";
      },
    },
  );
  t.after(f.close);
  sourceId = f.store.addSource(f.member, {
    title: "Artwork",
    content: "OCR",
    scope: "private",
    mime: "image/png",
    bytes: Buffer.from("fixture"),
  }).id;
  const shared = f.assistant.submit(f.member, "visual", "shared", "inspect");
  assert.equal(
    (await f.assistant.wait(f.member, shared.id)).answer,
    "Source unavailable",
  );
  const privateRun = f.assistant.submit(
    f.member,
    "visual",
    "private",
    "inspect",
  );
  assert.equal(
    (await f.assistant.wait(f.member, privateRun.id)).answer,
    "Blue shapes",
  );
  assert.equal(inspections, 1);
  const receipt = f.store
    .activity(f.member, privateRun.id)
    .find((row) => row.kind === "visual.inspected");
  assert.equal(receipt?.source, sourceId);
  assert.equal(JSON.parse(receipt!.detail).coverage, "original image");
});
