import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AppError, diagnostic, type Actor } from "./types.js";
import { connectorHeaders, type McpConnection } from "./config.js";

export class Connectors {
  private readonly headers: Map<string, Headers>;
  constructor(private connections: McpConnection[]) {
    this.headers = new Map(
      connections.map((connection) => [
        connection.id,
        connectorHeaders(connection.headersEnv),
      ]),
    );
  }
  list(actor: Actor) {
    return this.connections
      .filter((c) => c.principal === actor.id)
      .map((c) => ({ id: c.id, tools: c.tools }));
  }
  async call(
    actor: Actor,
    connectionId: string,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const connection = this.connection(actor, connectionId);
    if (!connection.tools.includes(tool))
      throw new AppError(403, "Connection or tool is not allowed");
    return this.use(connection, signal, async (client, timeout) => {
      const result = await client.callTool(
        { name: tool, arguments: args },
        undefined,
        { signal: timeout, timeout: 30000 },
      );
      if (result.isError)
        throw new AppError(502, "Remote tool returned an error");
      const text = JSON.stringify(result);
      if (text.length > 100000)
        throw new AppError(413, "Connector result too large; narrow the query");
      return text;
    });
  }

  async describe(actor: Actor, connectionId: string, signal: AbortSignal) {
    const connection = this.connection(actor, connectionId);
    return this.use(connection, signal, async (client, timeout) => {
      const allowed = new Set(connection.tools);
      const descriptions = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const result = await client.listTools(cursor ? { cursor } : {}, {
          signal: timeout,
        });
        for (const tool of result.tools) {
          if (allowed.delete(tool.name))
            descriptions.push({
              name: tool.name,
              description: tool.description?.slice(0, 1000),
              inputSchema: tool.inputSchema,
            });
        }
        cursor = result.nextCursor;
        if (!cursor || !allowed.size) break;
      }
      if (JSON.stringify(descriptions).length > 16000)
        throw new AppError(
          413,
          "Connector tool schemas exceed the context budget",
        );
      return descriptions;
    });
  }

  private connection(actor: Actor, id: string) {
    const connection = this.connections.find(
      (c) => c.id === id && c.principal === actor.id,
    );
    if (!connection)
      throw new AppError(403, "Connection or tool is not allowed");
    return connection;
  }

  private async use<T>(
    connection: McpConnection,
    signal: AbortSignal,
    action: (client: Client, signal: AbortSignal) => Promise<T>,
  ) {
    const headers = this.headers.get(connection.id);
    const client = new Client({
      name: "organisation-companion",
      version: "0.1.0",
    });
    // Disallow elicitation by omission; never auto-approve a remote permission request.
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const transport = new StreamableHTTPClientTransport(
      new URL(connection.url),
      {
        requestInit: { headers },
        fetch: async (url, init) => {
          const response = await fetch(url, {
            ...init,
            redirect: "error",
            signal: AbortSignal.any([
              timeout,
              ...(init?.signal ? [init.signal] : []),
            ]),
          });
          // Bound streamed responses as well as content-length; preserve MCP headers/status.
          let bytes = 0;
          const body = response.body?.pipeThrough(
            new TransformStream({
              transform(chunk, controller) {
                bytes += chunk.byteLength;
                if (bytes > 256000)
                  throw new AppError(
                    413,
                    "Connector response too large; narrow the query",
                  );
                controller.enqueue(chunk);
              },
            }),
          );
          return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        },
      },
    );
    try {
      await client.connect(transport);
      return await action(client, timeout);
    } catch (e) {
      if (e instanceof AppError || signal.aborted) throw e;
      diagnostic("MCP transport", e);
      throw new AppError(
        502,
        "MCP connection failed; check connection configuration",
      );
    } finally {
      await client.close().catch(() => {});
    }
  }
}
