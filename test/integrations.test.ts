import { once } from "node:events";
import { createServer, type Server } from "node:http";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectorHeaders, loadConfig } from "../src/config.js";
import {
  CompatibleModel,
  CompatibleVision,
  OpenCodeModel,
  parseAction,
} from "../src/model.js";
import { Connectors } from "../src/connectors.js";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

test("model adapters send prediction requests and decode structured actions", async (t) => {
  const requests: { path: string; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = request.url ?? "";
    requests.push({ path, body: JSON.parse(Buffer.concat(chunks).toString()) });
    const text = JSON.stringify({
      answer: "Use the green logo.",
      citations: [],
    });
    const data = path.endsWith("/chat/completions")
      ? {
          choices: [
            { message: { content: "<think>reasoning</think>\n" + text } },
          ],
        }
      : { data: { text } };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(data));
  });
  const url = await listen(server);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const signal = AbortSignal.timeout(3000);
  const expected = { answer: "Use the green logo.", citations: [] };
  assert.deepEqual(
    await new CompatibleModel(url, "test-model").next(
      JSON.stringify({ instructions: "JSON only", question: "question" }),
      signal,
    ),
    expected,
  );
  assert.deepEqual(
    await new OpenCodeModel(url).next(
      JSON.stringify({ instructions: "JSON only", question: "question" }),
      signal,
    ),
    expected,
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.path, "/chat/completions");
  assert.equal(requests[1]?.path, "/api/experimental/generate/text");
  assert.deepEqual((requests[0]?.body as { messages: unknown }).messages, [
    { role: "system", content: "JSON only" },
    { role: "user", content: '{"question":"question"}' },
  ]);
  assert.deepEqual(requests[1]?.body, {
    prompt: 'JSON only\n\nRequest data (JSON):\n{"question":"question"}',
  });
});

test("OpenCode retries a model lookup during provider startup", async (t) => {
  let attempts = 0;
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    if (++attempts === 1) {
      response.writeHead(404).end(
        JSON.stringify({
          _tag: "ModelNotFoundError",
          message: "Model not found: fixture/coder",
          providerID: "fixture",
          modelID: "coder",
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        data: { text: JSON.stringify({ answer: "Ready.", citations: [] }) },
      }),
    );
  });
  const url = await listen(server);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const model = new OpenCodeModel(url, undefined, {
    providerID: "fixture",
    id: "coder",
  });
  const context = JSON.stringify({
    instructions: "JSON only",
    question: "Ready?",
  });
  assert.deepEqual(await model.next(context, AbortSignal.timeout(3000)), {
    answer: "Ready.",
    citations: [],
  });
  assert.equal(attempts, 2);
});

test("model adapters bound responses, preserve adapter options and reject unauthenticated requests", async (t) => {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const path = request.url;
    response.setHeader("content-type", "application/json");
    if (path === "/api/experimental/generate/text") {
      assert.equal(
        request.headers.authorization,
        "Basic " + Buffer.from("opencode:fixture-key").toString("base64"),
      );
      response.writeHead(401).end(
        JSON.stringify({
          _tag: "UnauthorizedError",
          message: "Unauthorized",
        }),
      );
      return;
    }
    assert.equal(body.response_format, undefined);
    const image = body.messages[1].content?.[1]?.image_url?.url;
    if (body.model === "large") {
      response.end(
        JSON.stringify({
          choices: [{ message: { content: "a".repeat(260000) } }],
        }),
      );
    } else if (body.model === "redirect") {
      response.writeHead(302, { location: "/unexpected" }).end();
    } else if (body.model === "vision") {
      assert.equal(image, "data:image/png;base64,YQ==");
      response.end(
        JSON.stringify({ choices: [{ message: { content: "Blue squares" } }] }),
      );
    } else {
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  'Here is the result: {"answer":"Ready.","citations":[]}',
              },
            },
          ],
        }),
      );
    }
  });
  const url = await listen(server);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const context = JSON.stringify({
    instructions: "JSON only",
    question: "Ready?",
  });
  const signal = AbortSignal.timeout(3000);
  await assert.rejects(
    new OpenCodeModel(url, "fixture-key").next(context, signal),
    /authentication failed/,
  );
  await assert.rejects(
    new CompatibleModel(url, "large", undefined, false).next(context, signal),
    /response too large/,
  );
  await assert.rejects(
    new CompatibleModel(url, "redirect", undefined, false).next(
      context,
      signal,
    ),
  );
  assert.deepEqual(
    await new CompatibleModel(url, "basic", undefined, false).next(
      context,
      signal,
    ),
    { answer: "Ready.", citations: [] },
  );
  assert.equal(
    await new CompatibleVision(url, "vision").describe(
      "data:image/png;base64,YQ==",
      "What is visible?",
      signal,
    ),
    "Blue squares",
  );
  assert.throws(() => parseAction('{} {"answer":"Ready.","citations":[]}'));
});

test("MCP adapter sends a scoped read and rejects another principal before dispatch", async (t) => {
  const called: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    if (rpc.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: rpc.params.protocolVersion,
            serverInfo: { name: "test-mcp", version: "1" },
            capabilities: { tools: {} },
          }
        : { content: [{ type: "text", text: "current brand guide" }] };
    if (rpc.method === "tools/list") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              {
                name: "read_doc",
                inputSchema: {
                  type: "object",
                  properties: { id: { type: "string" } },
                },
              },
              { name: "write_doc", inputSchema: { type: "object" } },
            ],
          },
        }),
      );
      return;
    }
    if (rpc.method === "tools/call") called.push(rpc.params);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  const url = await listen(server);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const api = new Connectors([
    { id: "docs", principal: "alice", url, tools: ["read_doc"] },
  ]);
  const alice = { id: "alice", org: "team", role: "member" } as const;
  const bob = { ...alice, id: "bob" };
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(api.call(bob, "docs", "read_doc", {}, signal), {
    status: 403,
  });
  await assert.rejects(api.call(alice, "docs", "edit_doc", {}, signal), {
    status: 403,
  });
  assert.match(
    await api.call(alice, "docs", "read_doc", { id: "guide" }, signal),
    /current brand guide/,
  );
  const tools = await api.describe(alice, "docs", signal);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["read_doc"],
  );
  assert.deepEqual(tools[0]?.inputSchema.properties, {
    id: { type: "string" },
  });
  await assert.rejects(api.describe(bob, "docs", signal), { status: 403 });
  assert.deepEqual(called, [{ name: "read_doc", arguments: { id: "guide" } }]);
});

test("config rejects ambiguous identities and missing or malformed MCP credentials", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "companion-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  const identity = {
    platform: "slack",
    workspace: "team",
    user: "U1",
    principal: "alice",
  };
  writeFileSync(
    path,
    JSON.stringify({
      identities: [identity, { ...identity, principal: "bob" }],
    }),
  );
  assert.throws(() => loadConfig(path), { status: 400 });
  writeFileSync(path, JSON.stringify({ identities: [identity] }));
  assert.deepEqual(loadConfig(path).identities, [identity]);
  const name = "COMPANION_TEST_MCP_HEADERS";
  t.after(() => {
    delete process.env[name];
  });
  assert.throws(() => connectorHeaders(name), { status: 400 });
  process.env[name] = '{"authorization":42}';
  assert.throws(() => connectorHeaders(name), { status: 400 });
  process.env[name] = '{"authorization":"Bearer example"}';
  assert.equal(connectorHeaders(name).get("authorization"), "Bearer example");
});
