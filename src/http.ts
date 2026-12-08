import { dashboard } from "./dashboard.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  AppError,
  assetMetadata,
  diagnostic,
  object,
  permit,
  safeError,
  scope,
  string,
  type Actor,
  type Role,
  type Scope,
} from "./types.js";
import type { Store } from "./store.js";
import type { Assistant } from "./assistant.js";
import type { Sandbox } from "./sandbox.js";
import { extract } from "./media.js";

async function body(
  request: IncomingMessage,
  limit = 160 * 1024,
): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.startsWith("application/json"))
    throw new AppError(415, "Use application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(400, "Invalid JSON");
  }
}
function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(value));
}
function publicSource(source: Record<string, unknown>) {
  const { bytes, ...rest } = source;
  return rest;
}
function routeParameter(value: string | undefined) {
  try {
    return value && decodeURIComponent(value);
  } catch {
    throw new AppError(400, "Malformed URL parameter");
  }
}
function pageParameter(
  params: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max)
    throw new AppError(400, `Invalid ${name}`);
  return value;
}
export function server(
  store: Store,
  assistant: Assistant,
  mediaSandbox: Sandbox = assistant.sandbox,
) {
  let inFlight = 0;
  let activeUploads = 0;
  return createServer(
    { requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 8192 },
    async (request, response) => {
      if (inFlight >= 32) {
        json(response, 503, { error: "Server busy" });
        request.resume();
        return;
      }
      inFlight++;
      let upload = false;
      try {
        const url = new URL(request.url ?? "/", "http://localhost"),
          method = request.method;
        if (url.pathname === "/health" && method === "GET") {
          json(response, 200, { status: "ok" });
          return;
        }
        if (url.pathname === "/" && method === "GET") {
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
            "cache-control": "no-store",
          });
          response.end(dashboard);
          return;
        }
        const token =
          request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
        if (!token) throw new AppError(401, "Bearer token required");
        const actor = store.authenticate(token);
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length > 4) throw new AppError(404, "Not found");
        if (parts[0] !== "api") throw new AppError(404, "Not found");
        if (parts[1] === "me" && method === "GET") {
          json(response, 200, actor);
          return;
        }
        if (parts[1] === "memory") {
          if (method === "GET") {
            json(response, 200, store.memories(actor));
            return;
          }
          if (method === "PUT") {
            const data = await body(request);
            store.remember(
              actor,
              string(data.key, "key", 100),
              string(data.value, "value", 2000),
            );
            json(response, 200, { saved: true });
            return;
          }
          if (method === "DELETE") {
            store.forget(
              actor,
              string(routeParameter(parts[2]), "key", 100).trim(),
            );
            json(response, 200, { deleted: true });
            return;
          }
        }
        if (
          parts[1] === "connector-snapshots" &&
          !parts[2] &&
          method === "GET"
        ) {
          json(response, 200, store.snapshots(actor));
          return;
        }
        if (parts[1] === "sources") {
          if (!parts[2] && method === "GET") {
            const params = url.searchParams;
            const visibility = params.get("scope");
            if (
              visibility !== null &&
              visibility !== "private" &&
              visibility !== "organisation"
            )
              throw new AppError(400, "Invalid scope");
            const query = params.get("q")?.trim();
            const approval = params.get("approval")?.trim();
            if ((query?.length ?? 0) > 200 || (approval?.length ?? 0) > 100)
              throw new AppError(400, "Source filter too long");
            const limit = pageParameter(params, "limit", 200, 1, 200);
            const offset = pageParameter(params, "offset", 0, 0, 2000);
            json(
              response,
              200,
              store.sources(actor, "private", limit, offset, {
                scope: (visibility ?? undefined) as Scope | undefined,
                query: query || undefined,
                approval: approval || undefined,
                expired: params.get("expired") === "true",
              }),
            );
            return;
          }
          if (!parts[2] && method === "POST") {
            if (activeUploads >= 2)
              throw new AppError(
                429,
                "Upload capacity reached; try again shortly",
              );
            activeUploads++;
            upload = true;
            if (actor.role === "reader")
              throw new AppError(403, "Readers cannot upload documents");
            const data = await body(request, 12 * 1024 * 1024),
              title = string(data.title, "title", 200),
              visibility = scope(data.scope);
            if (visibility === "organisation") permit(actor, "edit");
            const inputMetadata =
              data.metadata === undefined ? {} : object(data.metadata);
            if (JSON.stringify(inputMetadata).length > 4000)
              throw new AppError(413, "Metadata too large");
            const metadata = assetMetadata(inputMetadata, true);
            if (data.base64 !== undefined) {
              const encoded = string(data.base64, "base64", 12 * 1024 * 1024);
              if (encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(encoded))
                throw new AppError(400, "Invalid base64");
              const bytes = Buffer.from(encoded, "base64");
              if (bytes.toString("base64") !== encoded)
                throw new AppError(400, "Invalid base64");
              if (bytes.length > 8 * 1024 * 1024)
                throw new AppError(413, "File limit is 8 MiB");
              const disconnected = new AbortController();
              const abort = () => disconnected.abort();
              response.once("close", abort);
              const signal = AbortSignal.any([
                AbortSignal.timeout(60000),
                disconnected.signal,
              ]);
              const extraction = await extract(
                title,
                bytes,
                mediaSandbox,
                signal,
              ).finally(() => response.off("close", abort));
              if (response.destroyed) return;
              const currentActor = store.user(actor.id);
              json(
                response,
                201,
                publicSource({
                  ...store.addSource(currentActor, {
                    title,
                    scope: visibility,
                    ...extraction,
                    metadata: {
                      ...metadata,
                      ...extraction.metadata,
                      approval:
                        metadata.approval ?? extraction.metadata.approval,
                      usageRights:
                        metadata.usageRights ?? extraction.metadata.usageRights,
                    },
                    bytes,
                  }),
                }),
              );
              return;
            }
            const content = string(data.content, "content", 100000);
            json(
              response,
              201,
              publicSource({
                ...store.addSource(actor, {
                  title,
                  content,
                  scope: visibility,
                  mime: "text/markdown",
                  metadata,
                }),
              }),
            );
            return;
          }
          if (parts[2] && parts[3] === "download" && method === "GET") {
            const source = store.source(actor, parts[2], "private", true);
            const filename = source.title.replace(/[^a-zA-Z0-9._ -]/g, "_");
            response.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-disposition": 'attachment; filename="' + filename + '"',
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            });
            response.end(source.bytes ?? Buffer.from(source.content));
            return;
          }
          if (parts[2] && !parts[3] && method === "GET") {
            json(
              response,
              200,
              publicSource({ ...store.source(actor, parts[2]) }),
            );
            return;
          }
          if (parts[2] && !parts[3] && method === "PATCH") {
            const data = await body(request);
            json(
              response,
              200,
              publicSource({
                ...store.updateAssetMetadata(
                  store.user(actor.id),
                  parts[2],
                  object(data.metadata),
                ),
              }),
            );
            return;
          }
          if (parts[2] && !parts[3] && method === "DELETE") {
            store.deleteSource(actor, parts[2]);
            json(response, 200, { deleted: true });
            return;
          }
        }
        if (parts[1] === "runs") {
          if (!parts[2] && method === "GET") {
            json(
              response,
              200,
              store
                .runs(actor)
                .filter((run) => store.validSources(actor, run, false))
                .map((run) => ({
                  ...run,
                  stale: !store.validSources(actor, run),
                })),
            );
            return;
          }
          if (!parts[2] && method === "POST") {
            const data = await body(request);
            if (
              data.audience !== undefined &&
              data.audience !== "private" &&
              data.audience !== "shared"
            )
              throw new AppError(400, "Invalid audience");
            const run = assistant.submit(
              actor,
              string(data.conversation ?? "api", "conversation", 200),
              data.audience ?? "private",
              string(data.prompt, "prompt"),
              data.eventId === undefined
                ? undefined
                : string(data.eventId, "event ID", 200),
            );
            json(response, 202, run);
            return;
          }
          if (parts[2]) {
            const run = store.run(actor, parts[2]);
            if (parts[3] === "cancel" && method === "POST") {
              assistant.cancel(actor, run.id);
              json(response, 200, { cancelled: true });
              return;
            }
            if (!store.validSources(actor, run, false))
              throw new AppError(
                409,
                "Run references a source that is no longer available",
              );
            if (parts[3] === "activity" && method === "GET") {
              json(response, 200, store.activity(actor, run.id));
              return;
            }
            if (!parts[3] && method === "GET") {
              json(response, 200, {
                ...run,
                stale: !store.validSources(actor, run),
              });
              return;
            }
          }
        }
        if (parts[1] === "proposals") {
          if (!parts[2] && method === "GET") {
            json(response, 200, store.proposals(actor));
            return;
          }
          if (!parts[2] && method === "POST") {
            const data = await body(request, 650 * 1024);
            json(
              response,
              201,
              store.propose(
                actor,
                string(data.source, "source", 100),
                string(data.content, "content", 100000),
              ),
            );
            return;
          }
          if (parts[2] && parts[3] === "reject" && method === "POST") {
            json(response, 200, store.reject(actor, parts[2]));
            return;
          }
          if (parts[2] && parts[3] === "apply" && method === "POST") {
            json(response, 200, store.apply(actor, parts[2]));
            return;
          }
        }
        if (parts[1] === "members" && !parts[3]) {
          permit(actor, "admin");
          if (!parts[2] && method === "GET") {
            json(response, 200, store.users(actor.org));
            return;
          }
          if (parts[2] && method === "PATCH") {
            const data = await body(request);
            const admin = store.user(actor.id);
            permit(admin, "admin");
            const member = string(routeParameter(parts[2]), "member ID", 100);
            if (typeof data.disabled === "boolean" && data.role === undefined) {
              if (member === admin.id)
                throw new AppError(
                  400,
                  "Use another administrator to change your own access",
                );
              store.setDisabled(admin.org, member, data.disabled);
            } else if (
              data.disabled === undefined &&
              typeof data.role === "string" &&
              ["reader", "member", "maintainer", "admin"].includes(data.role)
            ) {
              store.role(admin, member, data.role as Role);
            } else
              throw new AppError(400, "Supply a valid role or disabled flag");
            json(response, 200, { updated: true });
            return;
          }
        }
        throw new AppError(404, "Not found");
      } catch (error) {
        if (
          !response.destroyed &&
          (!(error instanceof AppError) || error.status >= 500)
        )
          diagnostic("HTTP request", error);
        if (!response.destroyed && !response.headersSent)
          json(response, error instanceof AppError ? error.status : 500, {
            error: safeError(error),
          });
      } finally {
        if (upload) activeUploads--;
        inFlight--;
      }
    },
  );
}
