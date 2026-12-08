import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "../src/sandbox.js";
import { extract, visualInput } from "../src/media.js";

function textPdf() {
  const stream = "BT /F1 18 Tf 10 100 Td (Companion guide) Tj ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = String(pdf.length).padStart(10, "0");
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset + " 00000 n \n";
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test(
  "Docker sandbox reads explicit inputs, caps output and removes cancelled or timed out jobs",
  { skip: process.env.RUN_SANDBOX_TESTS !== "1" },
  async () => {
    const sandbox = new Sandbox({
      enabled: true,
      image: "org-companion-sandbox:local",
      concurrency: 1,
      timeoutMs: 20000,
      outputBytes: 1024,
    });
    sandbox.instance = "integration-" + process.pid;
    const result = await sandbox.execute(
      'id -u; cat 0-input.txt; test ! -S /var/run/docker.sock; test ! -e /root/.ssh; test ! -e /sys/class/net/eth0; test -z "${SLACK_BOT_TOKEN:-}"; test ! -w /',
      [
        {
          name: "0-input.txt",
          base64: Buffer.from("sample").toString("base64"),
        },
      ],
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "65534\nsample");
    const noisy = await sandbox.execute("python3 -c 'print(\"a\" * 10000)'");
    assert.equal(noisy.truncated, true);
    assert.equal(noisy.output.length, 1024);
    assert.equal(
      (
        await extract(
          "bad.pdf",
          Buffer.from("invalid"),
          sandbox,
          new AbortController().signal,
        ).catch((e) => e)
      ).status,
      422,
    );
    const wav = Buffer.alloc(44 + 1600);
    wav.write("RIFF");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(1600, 40);
    const audio = await extract(
      "voice.wav",
      wav,
      sandbox,
      AbortSignal.timeout(8000),
    );
    assert.equal(audio.mime, "audio/wav");
    assert.match(audio.content, /8000/);
    const largerOutput = new Sandbox({
      ...sandbox.options,
      outputBytes: 100000,
    });
    largerOutput.instance = sandbox.instance;
    const pdf = await extract(
      "guide.pdf",
      textPdf(),
      largerOutput,
      AbortSignal.timeout(8000),
    );
    assert.equal(pdf.mime, "application/pdf");
    assert.match(pdf.content, /Companion guide/);
    const image = await largerOutput.execute(
      "set -o pipefail; ffmpeg -nostdin -v error -f lavfi -i color=c=white:s=80x80 -frames:v 1 -c:v png -threads 1 -f image2pipe - | base64 -w0",
    );
    assert.equal(image.exitCode, 0);
    const png = await extract(
      "brand.png",
      Buffer.from(image.output, "base64"),
      largerOutput,
      AbortSignal.timeout(8000),
    );
    assert.equal(png.mime, "image/png");
    assert.match(png.content, /"width": 80[\s\S]+OCR text:/);
    const video = await largerOutput.execute(
      "set -o pipefail; ffmpeg -nostdin -v error -f lavfi -i color=c=blue:s=32x32 -frames:v 1 -c:v libx264 -threads 1 -movflags frag_keyframe+empty_moov -f mp4 - | base64 -w0",
    );
    assert.equal(video.exitCode, 0);
    const frame = await visualInput(
      "video/mp4",
      Buffer.from(video.output, "base64"),
      largerOutput,
      AbortSignal.timeout(8000),
    );
    assert.equal(frame.coverage, "first decoded video frame only");
    assert.match(frame.url, /^data:image\/jpeg;base64,/);
    const shortDeadline = new Sandbox({ ...sandbox.options, timeoutMs: 6000 });
    shortDeadline.instance = sandbox.instance;
    await assert.rejects(shortDeadline.execute("sleep 30"), { status: 408 });
    const abort = new AbortController();
    const execution = sandbox.execute("sleep 10", [], abort.signal);
    setTimeout(() => abort.abort(), 350);
    await assert.rejects(execution);
    const wrappers = mkdtempSync(join(tmpdir(), "companion-docker-test-"));
    const originalPath = process.env.PATH ?? "";
    try {
      writeFileSync(
        join(wrappers, "docker"),
        '#!/bin/sh\nif [ "$1" = create ]; then sleep 1; fi\nPATH=${PATH#*:} exec docker "$@"\n',
        { mode: 0o700 },
      );
      process.env.PATH = wrappers + ":" + originalPath;
      await assert.rejects(
        sandbox.execute("printf should-not-run", [], AbortSignal.timeout(100)),
        { status: 499 },
      );
    } finally {
      process.env.PATH = originalPath;
      rmSync(wrappers, { recursive: true, force: true });
    }
    assert.equal(
      execFileSync(
        "docker",
        [
          "ps",
          "-aq",
          "--filter",
          "label=org-companion.instance=" + sandbox.instance,
        ],
        { encoding: "utf8" },
      ),
      "",
    );
  },
);
