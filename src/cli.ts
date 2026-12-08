import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { randomBytes } from "node:crypto";
import { Store } from "./store.js";
import { connectorHeaders, dataPath, loadConfig } from "./config.js";
import { object, string, type Role } from "./types.js";
process.umask(0o077);
const [command, ...args] = process.argv.slice(2);
if (command === "user:add") {
  const [org, user, role = "member"] = args;
  if (!["reader", "member", "maintainer", "admin"].includes(role))
    throw new Error("Invalid role");
  const token = randomBytes(32).toString("hex");
  const store = new Store(dataPath());
  try {
    store.addUser(
      string(org, "organisation", 100),
      string(user, "user", 100),
      role as Role,
      token,
    );
    console.log(JSON.stringify({ user, org, role, token }, null, 2));
  } finally {
    store.close();
  }
} else if (command === "config:check") {
  const config = loadConfig();
  for (const connection of config.mcp) connectorHeaders(connection.headersEnv);
  console.log(
    `Valid config with ${config.identities.length} chat identities and ${config.mcp.length} MCP connections`,
  );
} else if (
  command === "user:list" ||
  command === "user:rotate-token" ||
  command === "user:revoke-token" ||
  command === "user:disable" ||
  command === "user:enable"
) {
  const org = string(args[0], "organisation", 100);
  const store = new Store(dataPath());
  try {
    if (command === "user:list")
      console.log(JSON.stringify(store.users(org), null, 2));
    else {
      const user = string(args[1], "user", 100);
      if (command === "user:disable" || command === "user:enable") {
        const disabled = command === "user:disable";
        store.setDisabled(org, user, disabled);
        console.log(JSON.stringify({ user, disabled }, null, 2));
      } else {
        const token = randomBytes(32).toString("hex");
        store.setToken(org, user, token);
        console.log(
          JSON.stringify(
            command === "user:rotate-token"
              ? { user, token }
              : { user, revoked: true },
            null,
            2,
          ),
        );
      }
    }
  } finally {
    store.close();
  }
} else if (command === "upload") {
  const [path, scope = "private", metadataPath] = args;
  if (!path || !["private", "organisation"].includes(scope))
    throw new Error(
      "Usage: upload PATH [private|organisation] [METADATA_JSON_FILE]",
    );
  const token = process.env.COMPANION_TOKEN;
  if (!token) throw new Error("Set COMPANION_TOKEN");
  const bytes = readFileSync(path);
  if (bytes.length > 8 * 1024 * 1024) throw new Error("File limit is 8 MiB");
  const response = await fetch(
    (process.env.COMPANION_URL ?? "http://127.0.0.1:3000") + "/api/sources",
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: basename(path),
        scope,
        base64: bytes.toString("base64"),
        metadata: metadataPath
          ? object(JSON.parse(readFileSync(metadataPath, "utf8")))
          : undefined,
      }),
    },
  );
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
} else {
  console.log(`Commands
  user:add ORG USER [reader|member|maintainer|admin]
  user:list ORG
  user:rotate-token ORG USER
  user:revoke-token ORG USER
  user:disable ORG USER
  user:enable ORG USER
  config:check
  upload PATH [private|organisation] [METADATA_JSON_FILE] (COMPANION_TOKEN required)`);
  if (command) process.exitCode = 1;
}
