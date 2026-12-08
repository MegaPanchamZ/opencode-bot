import { extname } from "node:path";
import { AppError } from "./types.js";
import type { Sandbox } from "./sandbox.js";

export type Extracted = {
  mime: string;
  content: string;
  metadata: Record<string, unknown>;
};
export async function extract(
  title: string,
  bytes: Buffer,
  sandbox: Sandbox,
  signal: AbortSignal,
): Promise<Extracted> {
  const extension = extname(title).toLowerCase();
  const metadata: Record<string, unknown> = {
    filename: title,
    size: bytes.length,
    approval: "unknown",
    usageRights: "unknown",
  };
  const textTypes: Record<string, string> = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".json": "application/json",
    ".html": "text/html",
    ".xml": "application/xml",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
  };
  if (textTypes[extension]) {
    if (bytes.includes(0)) throw new AppError(400, "This file is not text");
    const text = bytes.toString("utf8");
    return {
      mime: textTypes[extension],
      content: text.slice(0, 100000),
      metadata: { ...metadata, extractionTruncated: text.length > 100000 },
    };
  }
  let code: string, mime: string;
  if (extension === ".pdf") {
    mime = "application/pdf";
    code = "pdftotext -layout 0-input.pdf -";
  } else if ([".png", ".jpg", ".jpeg", ".webp"].includes(extension)) {
    mime =
      extension === ".png"
        ? "image/png"
        : extension === ".webp"
          ? "image/webp"
          : "image/jpeg";
    code = `ffprobe -threads 1 -v error -show_streams -of json 0-input${extension} && printf '\\nOCR text:\\n' && tesseract 0-input${extension} stdout 2>/dev/null`;
  } else if (
    [".mp4", ".mov", ".webm", ".mp3", ".wav", ".m4a", ".ogg"].includes(
      extension,
    )
  ) {
    const mimeTypes: Record<string, string> = {
      ".mp4": "video/mp4",
      ".mov": "video/quicktime",
      ".webm": "video/webm",
      ".mp3": "audio/mpeg",
      ".wav": "audio/wav",
      ".m4a": "audio/mp4",
      ".ogg": "audio/ogg",
    };
    mime = mimeTypes[extension]!;
    code = `ffprobe -threads 1 -v error -show_format -show_streams -of json 0-input${extension}`;
    metadata.analysis =
      "Technical metadata only; upload a transcript sidecar for speech/content search";
  } else
    throw new AppError(
      415,
      "Supported: text, Markdown, CSV, JSON, PDF, PNG/JPEG/WebP, common audio/video files",
    );
  const result = await sandbox.execute(
    code,
    [{ name: "0-input" + extension, base64: bytes.toString("base64") }],
    signal,
  );
  if (result.exitCode !== 0)
    throw new AppError(422, "Media extraction failed; check the file format");
  metadata.extractionTruncated = result.truncated;
  metadata.analysis ??= mime.startsWith("image/")
    ? "OCR and dimensions; visual interpretation requires a vision model"
    : "Extracted document text";
  return { mime, content: result.output.slice(0, 100000), metadata };
}

export async function visualInput(
  mime: string,
  bytes: Uint8Array,
  sandbox: Sandbox,
  signal: AbortSignal,
) {
  if (["image/png", "image/jpeg", "image/webp"].includes(mime))
    return {
      url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
      coverage: "original image",
    };
  if (!["video/mp4", "video/quicktime", "video/webm"].includes(mime))
    throw new AppError(
      415,
      "Visual inspection needs a supported image or video",
    );
  const frame = await sandbox.execute(
    "set -o pipefail; ffmpeg -nostdin -v error -threads 1 -filter_threads 1 -i 0-video -map 0:v:0 -frames:v 1 -vf 'scale=512:512:force_original_aspect_ratio=decrease' -c:v mjpeg -threads 1 -q:v 5 -f image2pipe - | base64 -w0",
    [{ name: "0-video", base64: Buffer.from(bytes).toString("base64") }],
    signal,
  );
  if (
    frame.exitCode !== 0 ||
    frame.truncated ||
    !/^\/9j\/[A-Za-z0-9+/=]+$/.test(frame.output)
  )
    throw new AppError(422, "Could not extract a frame from this video");
  return {
    url: "data:image/jpeg;base64," + frame.output,
    coverage: "first decoded video frame only",
  };
}
