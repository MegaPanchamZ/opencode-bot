import { resolve } from "node:path";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { Store } from "./store.js";
import { loadConfig, dataPath, integer } from "./config.js";
import { Sandbox } from "./sandbox.js";
import { Assistant } from "./assistant.js";
import { Connectors } from "./connectors.js";
import { CompatibleModel, CompatibleVision, OpenCodeModel } from "./model.js";
import { server } from "./http.js";
import { startDiscord, startSlack } from "./chat.js";
import { diagnostic, hash } from "./types.js";

process.umask(0o077);
const config = loadConfig(),
  path = dataPath();
await mkdir(resolve(process.env.DATA_DIR ?? "data"), {
  recursive: true,
  mode: 0o700,
});
// Prevent a second instance from recovering/killing the first instance's active jobs.
const lockPath = path + ".lock";

const sandbox = new Sandbox({
  enabled: process.env.EXECUTION_ENABLED === "true",
  image: process.env.SANDBOX_IMAGE ?? "org-companion-sandbox:local",
  concurrency: integer("EXECUTION_CONCURRENCY", 1, 1, 4),
  timeoutMs: integer("EXECUTION_TIMEOUT_MS", 30000, 100, 60000),
  outputBytes: 64000,
});
sandbox.instance = hash(path).slice(0, 16);
const mediaSandbox = new Sandbox({
  enabled: sandbox.options.enabled,
  image: sandbox.options.image,
  concurrency: 1,
  timeoutMs: 60000,
  outputBytes: 100000,
});
mediaSandbox.instance = sandbox.instance + "-media";
const model =
  process.env.MODEL_BACKEND === "compatible"
    ? new CompatibleModel(
        process.env.MODEL_BASE_URL ?? "http://127.0.0.1:11434/v1",
        process.env.MODEL_NAME ?? "qwen3:8b",
        process.env.MODEL_API_KEY,
        process.env.MODEL_JSON_MODE !== "false",
      )
    : new OpenCodeModel(
        process.env.OPENCODE_URL ?? "http://127.0.0.1:4096",
        process.env.OPENCODE_PASSWORD,
        process.env.MODEL_PROVIDER && process.env.MODEL_NAME
          ? {
              providerID: process.env.MODEL_PROVIDER,
              id: process.env.MODEL_NAME,
            }
          : undefined,
      );
const visual = process.env.VISION_MODEL_NAME
  ? {
      model: new CompatibleVision(
        process.env.VISION_BASE_URL ?? "http://127.0.0.1:11434/v1",
        process.env.VISION_MODEL_NAME,
        process.env.VISION_API_KEY,
      ),
      sandbox: mediaSandbox,
    }
  : undefined;
const connectors = new Connectors(config.mcp);
const concurrency = integer("AGENT_CONCURRENCY", 2, 1, 4);
const port = integer("PORT", 3000, 0, 65535);
const host = process.env.HOST ?? "127.0.0.1";
let lock: FileHandle;
try {
  lock = await open(lockPath, "wx", 0o600);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  throw new Error(
    `Application lock exists at ${lockPath}. Stop the other instance, or remove the lock after confirming it is stopped.`,
  );
}
let store: Store;
try {
  store = new Store(path);
} catch (error) {
  await lock.close();
  await unlink(lockPath);
  throw error;
}
const assistant = new Assistant(
  store,
  model,
  sandbox,
  connectors,
  concurrency,
  undefined,
  undefined,
  visual,
);
const http = server(store, assistant, mediaSandbox);
const closers: Array<() => Promise<unknown>> = [];
let stopping: Promise<void> | undefined;
function stop() {
  stopping ??= (async () => {
    const drained = new Promise<void>((resolve) => http.close(() => resolve()));
    await Promise.allSettled(closers.map((close) => close()));
    await assistant.stop();
    await drained;
    store.close();
    await lock.close();
    await unlink(lockPath);
  })();
  return stopping;
}
function shutdown() {
  void stop().catch((error) => {
    diagnostic("server shutdown", error);
    process.exitCode = 1;
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
try {
  await lock.writeFile(String(process.pid));
  await sandbox.cleanupStale();
  await mediaSandbox.cleanupStale();
  if (stopping) await stopping;
  else {
    assistant.start();
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, host, resolve);
    });
    console.log(
      `Companion ready on ${process.env.HOST ?? "127.0.0.1"}:${(http.address() as { port: number }).port}`,
    );
    if (process.env.SLACK_BOT_TOKEN) {
      if (!process.env.SLACK_APP_TOKEN)
        throw new Error("SLACK_APP_TOKEN is required");
      const close = await startSlack(store, assistant, config);
      if (stopping) await close();
      else closers.push(close);
    }
    if (!stopping && process.env.DISCORD_TOKEN) {
      const close = await startDiscord(store, assistant, config);
      if (stopping) await close();
      else closers.push(close);
    }
  }
} catch (error) {
  await stop();
  throw error;
}
