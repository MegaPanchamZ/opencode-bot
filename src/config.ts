import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AppError, object, string } from "./types.js";
export type Identity = {
  platform: "slack" | "discord";
  workspace: string;
  user: string;
  principal: string;
};
export type McpConnection = {
  id: string;
  principal: string;
  url: string;
  headersEnv?: string;
  tools: string[];
};
export type Config = { identities: Identity[]; mcp: McpConnection[] };
export function loadConfig(
  path = process.env.CONFIG_PATH ?? "config.json",
): Config {
  let raw: Record<string, unknown>;
  try {
    raw = object(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { identities: [], mcp: [] };
    throw e;
  }
  for (const key of ["identities", "mcp"])
    if (raw[key] !== undefined && !Array.isArray(raw[key]))
      throw new AppError(400, `Expected array for ${key}`);
  const identities = (Array.isArray(raw.identities) ? raw.identities : []).map(
    (value) => {
      const row = object(value);
      if (row.platform !== "slack" && row.platform !== "discord")
        throw new AppError(400, "Invalid identity platform");
      return {
        platform: row.platform,
        workspace: string(row.workspace, "workspace", 200),
        user: string(row.user, "user", 200),
        principal: string(row.principal, "principal", 100),
      } as Identity;
    },
  );
  const identityKeys = identities.map(({ platform, workspace, user }) =>
    JSON.stringify([platform, workspace, user]),
  );
  if (new Set(identityKeys).size !== identities.length)
    throw new AppError(400, "Duplicate chat identity mappings");
  const mcp = (Array.isArray(raw.mcp) ? raw.mcp : []).map((value) => {
    const row = object(value),
      url = new URL(string(row.url, "MCP URL", 4096));
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new AppError(400, "Invalid MCP URL");
    if (
      url.protocol === "http:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
      throw new AppError(400, "Remote MCP connections require HTTPS");
    const tools = Array.isArray(row.tools)
      ? row.tools.map((t) => string(t, "tool", 200))
      : [];
    if (!tools.length)
      throw new AppError(
        400,
        "Each MCP connection needs an explicit read-tool allowlist",
      );
    return {
      id: string(row.id, "connection ID", 100),
      principal: string(row.principal, "principal", 100),
      url: url.toString(),
      headersEnv:
        row.headersEnv === undefined
          ? undefined
          : string(row.headersEnv, "headers environment variable", 100),
      tools,
    };
  });
  if (new Set(mcp.map((c) => c.id)).size !== mcp.length)
    throw new AppError(400, "Duplicate MCP connection IDs");
  return { identities, mcp };
}
export function connectorHeaders(name?: string): Headers {
  if (!name) return new Headers();
  try {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error();
    const raw = object(JSON.parse(process.env[name] ?? ""));
    if (Object.values(raw).some((value) => typeof value !== "string"))
      throw new Error();
    return new Headers(raw as Record<string, string>);
  } catch {
    throw new AppError(
      400,
      "MCP headers require a configured environment variable with a JSON object of valid HTTP header strings",
    );
  }
}
export const dataPath = () =>
  resolve(process.env.DATA_DIR ?? "data", "companion.sqlite");
export function integer(
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const result =
    process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isInteger(result) || result < min || result > max)
    throw new Error(`Invalid ${name}: expected ${min}..${max}`);
  return result;
}
