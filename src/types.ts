import { createHash, randomBytes } from "node:crypto";

export type Role = "reader" | "member" | "maintainer" | "admin";
export type Actor = { id: string; org: string; role: Role };
export type Audience = "private" | "shared";
export type Scope = "private" | "organisation";
export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export const id = () => randomBytes(16).toString("hex");
export const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AppError(400, "Expected an object");
  return value as Record<string, unknown>;
}
export function string(value: unknown, name: string, max = 16000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new AppError(400, `Invalid ${name}`);
  return value;
}
export function assetMetadata(
  values: Record<string, unknown>,
  allowExtra = false,
): Record<string, unknown> {
  const fields = { ...values };
  for (const [key, value] of Object.entries(values)) {
    if (!["approval", "usageRights", "campaign", "expiry"].includes(key)) {
      if (!allowExtra)
        throw new AppError(400, "Unsupported asset metadata field");
      continue;
    }
    if (value === null) continue;
    const text = string(value, key, 500).trim();
    if (key === "expiry") {
      const date = new Date(text);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(text) ||
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== text
      )
        throw new AppError(
          400,
          "Expiry must be a valid date in YYYY-MM-DD format",
        );
    }
    fields[key] = text;
  }
  return fields;
}
export function permit(
  actor: Actor,
  capability: "chat" | "execute" | "edit" | "admin",
): void {
  const allowed =
    capability === "chat" ||
    (capability === "execute" && actor.role !== "reader") ||
    (capability === "edit" && ["maintainer", "admin"].includes(actor.role)) ||
    (capability === "admin" && actor.role === "admin");
  if (!allowed) throw new AppError(403, "This role cannot perform that action");
}
export function scope(value: unknown): Scope {
  if (value === undefined || value === "private") return "private";
  if (value === "organisation") return value;
  throw new AppError(400, "Invalid scope");
}
export function safeError(error: unknown): string {
  return error instanceof AppError
    ? error.message
    : "Operation failed; check server diagnostics";
}

// Keep prompts, document contents, provider bodies and credentials out of diagnostics.
export function diagnostic(operation: string, error: unknown) {
  const type =
    error instanceof AppError
      ? `HTTP ${error.status}`
      : error instanceof Error
        ? error.constructor.name
        : "Unknown error";
  console.error(JSON.stringify({ level: "error", operation, type }));
}
