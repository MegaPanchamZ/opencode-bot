import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.js";
import { AppError, hash, id, type Actor } from "./types.js";

export type VerificationPolicy = {
  guild: string;
  org: string;
  domains: string[];
  criteria: string;
  approval: boolean;
  role: "reader" | "member";
  revision: string;
};
type Application = {
  guild: string;
  user: string;
  revision: string;
  email: string;
  evidence: string;
  code: string;
  expires: number;
  attempts: number;
  sent: number;
  email_verified: number;
  state: string;
  principal: string | null;
};
export type Mailer = (email: string, code: string) => Promise<void>;

// The mail relay receives only delivery data, never bot credentials or document contents.
export const sendVerificationEmail: Mailer = async (email, code) => {
  const endpoint = process.env.VERIFICATION_MAIL_URL;
  if (!endpoint)
    throw new AppError(503, "Email verification delivery is not configured");
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new AppError(503, "Verification mail relay must use HTTPS");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      "content-type": "application/json",
      ...(process.env.VERIFICATION_MAIL_TOKEN
        ? { authorization: `Bearer ${process.env.VERIFICATION_MAIL_TOKEN}` }
        : {}),
    },
    body: JSON.stringify({
      to: email,
      subject: "OpenBot verification code",
      text: `Your OpenBot verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
    }),
  });
  await response.body?.cancel();
  if (!response.ok)
    throw new AppError(
      502,
      "Verification email could not be delivered; try again later",
    );
};

export class Verification {
  constructor(
    readonly store: Store,
    private mail: Mailer = sendVerificationEmail,
    private now = Date.now,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS discord_verification_policies(guild TEXT PRIMARY KEY, policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS discord_verification_applications(
        guild TEXT, user TEXT, revision TEXT, email TEXT, evidence TEXT, code TEXT,
        expires INTEGER, attempts INTEGER, sent INTEGER, email_verified INTEGER, state TEXT, principal TEXT,
        PRIMARY KEY(guild,user));
      CREATE TABLE IF NOT EXISTS discord_verification_delivery(guild TEXT,user TEXT,email TEXT,created INTEGER);
    `);
  }
  policy(guild: string): VerificationPolicy | undefined {
    const row = this.store.db
      .prepare("SELECT policy FROM discord_verification_policies WHERE guild=?")
      .get(guild);
    return row ? JSON.parse(row.policy as string) : undefined;
  }
  configure(
    actor: Actor,
    guild: string,
    input: {
      domains: string[];
      criteria: string;
      approval: boolean;
      role: string;
    },
  ) {
    // Called only after Discord's current Manage Server permission has also been checked.
    const current = this.store.user(actor.id);
    if (current.role !== "admin")
      throw new AppError(403, "An enrolled OpenBot administrator is required");
    const existing = this.policy(guild);
    if (existing && existing.org !== current.org)
      throw new AppError(403, "Server belongs to another organisation");
    const domains = [
      ...new Set(input.domains.map((d) => d.trim().toLowerCase())),
    ];
    if (
      domains.length > 20 ||
      domains.some(
        (d) =>
          d.length > 253 ||
          !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(d),
      )
    )
      throw new AppError(
        400,
        "Provide up to 20 exact email domains, separated by commas",
      );
    if (input.role !== "reader" && input.role !== "member")
      throw new AppError(400, "Verified role must be reader or member");
    if (
      typeof input.approval !== "boolean" ||
      typeof input.criteria !== "string" ||
      input.criteria.length > 1000
    )
      throw new AppError(400, "Invalid verification requirements");
    if (!domains.length && !input.approval)
      throw new AppError(
        400,
        "Require email verification or administrator approval",
      );
    if (input.criteria.trim() && !input.approval)
      throw new AppError(400, "Custom criteria require administrator approval");
    const policy: VerificationPolicy = {
      guild,
      org: current.org,
      domains,
      criteria: input.criteria.trim(),
      approval: input.approval,
      role: input.role,
      revision: id(),
    };
    this.store.db
      .prepare(
        "INSERT OR REPLACE INTO discord_verification_policies VALUES(?,?)",
      )
      .run(guild, JSON.stringify(policy));
    return policy;
  }
  private required(guild: string) {
    const policy = this.policy(guild);
    if (!policy)
      throw new AppError(404, "Verification is not configured for this server");
    return policy;
  }
  private application(guild: string, user: string): Application {
    const policy = this.required(guild);
    const row = this.store.db
      .prepare(
        "SELECT * FROM discord_verification_applications WHERE guild=? AND user=? AND revision=?",
      )
      .get(guild, user, policy.revision) as Application | undefined;
    if (!row) throw new AppError(404, "Start with /verify apply");
    return row;
  }
  async apply(guild: string, user: string, email = "", evidence = "") {
    const policy = this.required(guild),
      now = this.now();
    email = email.trim().toLowerCase();
    if (evidence.length > 1000)
      throw new AppError(400, "Evidence must be at most 1000 characters");
    if (policy.criteria && !evidence.trim())
      throw new AppError(400, `Provide evidence for: ${policy.criteria}`);
    if (
      policy.domains.length &&
      (!/^[^\s@]+@[^\s@]+$/.test(email) ||
        email.length > 254 ||
        !policy.domains.includes(email.split("@")[1]!))
    )
      throw new AppError(400, "Use an email address from an allowed domain");
    if (!policy.domains.length) email = "";
    const previous = this.store.db
      .prepare(
        "SELECT * FROM discord_verification_applications WHERE guild=? AND user=?",
      )
      .get(guild, user) as Application | undefined;
    if (previous?.revision === policy.revision && previous.state === "approved")
      return "Already verified.";
    if (previous && now - previous.sent < 60000)
      throw new AppError(429, "Wait one minute before applying again");
    this.store.db
      .prepare("DELETE FROM discord_verification_delivery WHERE created<?")
      .run(now - 3600000);
    const count = this.store.db
      .prepare(
        "SELECT count(*) AS n FROM discord_verification_delivery WHERE guild=? AND (user=? OR email=?)",
      )
      .get(guild, user, email)?.n as number;
    if (count >= 5)
      throw new AppError(429, "Hourly verification request limit reached");
    const code = String(randomInt(100000, 1000000));
    this.store.db
      .prepare("INSERT INTO discord_verification_delivery VALUES(?,?,?,?)")
      .run(guild, user, email || user, now);
    this.store.db
      .prepare(
        "INSERT OR REPLACE INTO discord_verification_applications VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        guild,
        user,
        policy.revision,
        email,
        evidence.trim(),
        hash(code),
        now + 600000,
        0,
        now,
        Number(!email),
        email ? "email" : "pending",
        previous?.principal ?? null,
      );
    if (email) {
      try {
        await this.mail(email, code);
      } catch (error) {
        this.store.db
          .prepare(
            "UPDATE discord_verification_applications SET code='',expires=0 WHERE guild=? AND user=? AND code=?",
          )
          .run(guild, user, hash(code));
        throw error;
      }
      return "Code sent. Use /verify confirm within 10 minutes.";
    }
    return "Application submitted for administrator review.";
  }
  confirm(guild: string, user: string, code: string) {
    const policy = this.required(guild),
      row = this.application(guild, user);
    if (row.state !== "email" || row.expires <= this.now() || row.attempts >= 5)
      throw new AppError(400, "Code expired or unavailable; apply again");
    this.store.db
      .prepare(
        "UPDATE discord_verification_applications SET attempts=attempts+1 WHERE guild=? AND user=?",
      )
      .run(guild, user);
    if (!timingSafeEqual(Buffer.from(row.code), Buffer.from(hash(code))))
      throw new AppError(400, "Invalid verification code");
    this.store.db
      .prepare(
        "UPDATE discord_verification_applications SET email_verified=1,code='',state='pending' WHERE guild=? AND user=?",
      )
      .run(guild, user);
    const disabled =
      row.principal &&
      this.store.db
        .prepare("SELECT disabled FROM users WHERE id=?")
        .get(row.principal)?.disabled;
    if (!policy.approval && !disabled) {
      this.approve(guild, user);
      return "Verified. You can now use /companion.";
    }
    return "Email verified. Awaiting administrator review.";
  }
  private approve(guild: string, user: string) {
    const policy = this.required(guild),
      row = this.application(guild, user);
    if (row.state !== "pending" || !row.email_verified)
      throw new AppError(400, "Application is not ready for approval");
    // Generated principals cannot collide with a supplied username or another guild's enrollment.
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.store.db
        .prepare(
          "SELECT principal FROM discord_verification_applications WHERE guild=? AND user=?",
        )
        .get(guild, user);
      const principal =
        (prior?.principal as string | null) ?? `verified:${id()}`;
      if (!prior?.principal)
        this.store.addUser(
          policy.org,
          principal,
          policy.role,
          randomBytes(32).toString("hex"),
        );
      else {
        // Only principals created by this flow are retained across applications.
        this.store.db
          .prepare("UPDATE users SET disabled=0,role=? WHERE id=? AND org=?")
          .run(policy.role, principal, policy.org);
      }
      this.store.db
        .prepare(
          "UPDATE discord_verification_applications SET state='approved',principal=? WHERE guild=? AND user=?",
        )
        .run(principal, guild, user);
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
  }
  private admin(actor: Actor, guild: string) {
    const current = this.store.user(actor.id);
    if (current.role !== "admin" || current.org !== this.required(guild).org)
      throw new AppError(
        403,
        "An administrator of this organisation is required",
      );
  }
  review(actor: Actor, guild: string, user: string, decision: string) {
    this.admin(actor, guild);
    if (!["approve", "reject", "revoke"].includes(decision))
      throw new AppError(400, "Invalid decision");
    const row = this.application(guild, user);
    if (decision === "approve") this.approve(guild, user);
    else {
      if (row.principal) this.store.setDisabled(actor.org, row.principal, true);
      this.store.db
        .prepare(
          "UPDATE discord_verification_applications SET state=?,code='',expires=0 WHERE guild=? AND user=?",
        )
        .run(decision === "revoke" ? "revoked" : "rejected", guild, user);
    }
    return `Application ${decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "revoked"}.`;
  }
  pending(actor: Actor, guild: string) {
    this.admin(actor, guild);
    return this.store.db
      .prepare(
        "SELECT user,email,evidence,state FROM discord_verification_applications WHERE guild=? AND revision=? AND state='pending' LIMIT 20",
      )
      .all(guild, this.required(guild).revision);
  }
  status(guild: string, user: string) {
    return this.application(guild, user).state;
  }
  actor(guild: string, user: string): Actor | undefined {
    if (!this.policy(guild)) return;
    const row = this.store.db
      .prepare(
        "SELECT principal FROM discord_verification_applications WHERE guild=? AND user=? AND revision=? AND state='approved'",
      )
      .get(guild, user, this.required(guild).revision);
    return row?.principal
      ? this.store.user(row.principal as string)
      : undefined;
  }
}
