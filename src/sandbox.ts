import { spawn } from "node:child_process";
import { AppError, id } from "./types.js";

export type Execution = {
  output: string;
  exitCode: number;
  truncated: boolean;
};
export type InputFile = { name: string; base64: string };
export type SandboxOptions = {
  enabled: boolean;
  image: string;
  concurrency: number;
  timeoutMs: number;
  outputBytes: number;
};

// No shell invocation on the host. Only this module may invoke the container runtime.
function command(
  args: string[],
  input: string,
  signal: AbortSignal,
  limit: number,
): Promise<Execution> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST },
    });
    let size = 0,
      truncated = false;
    const chunks: Buffer[] = [];
    const collect = (chunk: Buffer) => {
      const left = Math.max(0, limit - size);
      if (left) chunks.push(chunk.subarray(0, left));
      size += chunk.length;
      if (size > limit) truncated = true;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      signal.removeEventListener("abort", abort);
      resolve({
        output: Buffer.concat(chunks).toString("utf8"),
        exitCode: code ?? 137,
        truncated,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    if (signal.aborted) abort();
  });
}
export class Sandbox {
  private active = 0;
  private cleanupFailed = false;
  constructor(readonly options: SandboxOptions) {}
  async cleanupStale() {
    if (!this.options.enabled) return;
    const signal = AbortSignal.timeout(10000);
    const listed = await command(
      [
        "ps",
        "-aq",
        "--filter",
        "label=org-companion.instance=" + this.instance,
      ],
      "",
      signal,
      4096,
    );
    if (listed.exitCode !== 0 || listed.truncated)
      throw new AppError(503, "Could not enumerate Docker workers");
    for (const container of listed.output
      .trim()
      .split(/\s+/)
      .filter((x) => /^[a-f0-9]{12,64}$/.test(x))) {
      const removed = await command(
        ["rm", "-f", container],
        "",
        AbortSignal.timeout(5000),
        4096,
      );
      if (
        removed.exitCode !== 0 &&
        !removed.output.includes("No such container")
      )
        throw new AppError(503, "Could not remove stale Docker workers");
    }
  }
  // Stable per installation, supplied by main before startup recovery.
  instance = "default";
  async execute(
    code: string,
    files: InputFile[] = [],
    parent = new AbortController().signal,
  ): Promise<Execution> {
    if (!this.options.enabled)
      throw new AppError(503, "Code execution is disabled");
    if (this.cleanupFailed)
      throw new AppError(
        503,
        "Execution paused after a container cleanup failure",
      );
    if (this.active >= this.options.concurrency)
      throw new AppError(429, "Execution workers are busy");
    if (
      Buffer.byteLength(code) > 16000 ||
      files.length > 8 ||
      files.some((f) => !/^\d+-[a-zA-Z0-9_.-]+$/.test(f.name))
    )
      throw new AppError(400, "Invalid execution input");
    const payload = JSON.stringify({ code, files });
    if (Buffer.byteLength(payload) > 12 * 1024 * 1024)
      throw new AppError(413, "Execution inputs are too large");
    const signal = AbortSignal.any([
      parent,
      AbortSignal.timeout(this.options.timeoutMs),
    ]);
    signal.throwIfAborted();
    this.active++;
    const name = "companion-" + id();
    try {
      // Let Docker finish creating the named container before removing it, even on cancellation.
      // Killing the client first can leave a stopped container if the daemon creates it later.
      const createDeadline = AbortSignal.timeout(60000);
      const created = await command(
        [
          "create",
          "--pull=never",
          "--name",
          name,
          "--label",
          "org-companion.instance=" + this.instance,
          "--network",
          "none",
          "--init",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--pids-limit",
          "64",
          "--memory",
          "256m",
          "--memory-swap",
          "256m",
          "--cpus",
          "0.5",
          "--ulimit",
          "nofile=128:128",
          "--ulimit",
          "fsize=16777216:16777216",
          "--tmpfs",
          "/work:rw,nosuid,nodev,size=64m,mode=1777",
          "--tmpfs",
          "/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777",
          "--user",
          "65534:65534",
          "--workdir",
          "/work",
          "--env",
          "HOME=/work",
          "--log-driver",
          "none",
          "-i",
          this.options.image,
          "python3",
          "/runner.py",
        ],
        "",
        createDeadline,
        4096,
      );
      if (createDeadline.aborted) {
        this.cleanupFailed = true;
        throw new AppError(
          503,
          "Docker did not confirm worker creation; execution is paused",
        );
      }
      if (signal.aborted)
        throw new AppError(
          parent.aborted ? 499 : 408,
          parent.aborted
            ? "Execution cancelled"
            : "Execution time limit exceeded",
        );
      if (created.exitCode !== 0)
        throw new AppError(
          503,
          "Sandbox image unavailable; build it with npm run sandbox:build",
        );
      const result = await command(
        ["start", "-a", "-i", name],
        payload,
        signal,
        this.options.outputBytes,
      );
      if (signal.aborted)
        throw new AppError(
          parent.aborted ? 499 : 408,
          parent.aborted
            ? "Execution cancelled"
            : "Execution time limit exceeded",
        );
      return result;
    } finally {
      try {
        const removed = await command(
          ["rm", "-f", name],
          "",
          AbortSignal.timeout(10000),
          4096,
        );
        if (
          removed.exitCode !== 0 &&
          !removed.output.includes("No such container")
        ) {
          this.cleanupFailed = true;
          throw new AppError(
            503,
            "Container cleanup failed; restart after checking the Docker worker",
          );
        }
      } finally {
        this.active--;
      }
    }
  }
}
