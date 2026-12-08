import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.js";
import { Verification } from "../src/verification.js";
import { identity } from "../src/chat.js";

function fixture(t: { after(fn: () => void): void }) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const admin = store.addUser("org", "admin", "admin", "admin-token");
  let now = 1000000;
  const delivered: { email: string; code: string }[] = [];
  const verification = new Verification(
    store,
    async (email, code) => {
      delivered.push({ email, code });
    },
    () => now,
  );
  const configure = (approval = false, criteria = "") =>
    verification.configure(admin, "guild", {
      domains: ["company.com"],
      approval,
      criteria,
      role: "reader",
    });
  return {
    store,
    admin,
    verification,
    delivered,
    configure,
    advance: (ms: number) => (now += ms),
    time: () => now,
  };
}

test("email proof grants scoped Discord access, survives reopening, rejects code reuse", async (t) => {
  const f = fixture(t);
  f.configure();
  await assert.rejects(
    f.verification.apply("guild", "user", "a@evilcompany.com"),
  );
  await assert.rejects(
    f.verification.apply("guild", "user", "a@company.com.evil.org"),
  );
  await f.verification.apply("guild", "user", "A@Company.com");
  const code = f.delivered[0]!.code;
  assert.equal(f.delivered[0]!.email, "a@company.com");
  assert.equal(f.verification.actor("guild", "user"), undefined);
  assert.throws(() => f.verification.confirm("guild", "other", code));
  assert.throws(() => f.verification.confirm("other", "user", code));
  assert.throws(() => f.verification.confirm("guild", "user", "000000"));
  f.verification.confirm("guild", "user", code);
  assert.throws(() => f.verification.confirm("guild", "user", code));
  const actor = identity(
    f.store,
    { identities: [], mcp: [] },
    "discord",
    "guild",
    "user",
    new Verification(f.store),
  );
  assert.equal(actor.org, "org");
  assert.equal(actor.role, "reader");
  assert.throws(() =>
    identity(
      f.store,
      { identities: [], mcp: [] },
      "discord",
      "other",
      "user",
      f.verification,
    ),
  );
  const row = f.store.db
    .prepare("SELECT code FROM discord_verification_applications")
    .get();
  assert.equal(row?.code, "");
});

test("expiry, attempt limits, resend limits, failed delivery fail closed", async (t) => {
  const f = fixture(t);
  f.configure();
  await f.verification.apply("guild", "user", "a@company.com");
  for (let i = 0; i < 5; i++)
    assert.throws(() => f.verification.confirm("guild", "user", "000000"));
  assert.throws(() =>
    f.verification.confirm("guild", "user", f.delivered[0]!.code),
  );
  await assert.rejects(f.verification.apply("guild", "user", "a@company.com"));
  f.advance(60001);
  await f.verification.apply("guild", "user", "a@company.com");
  assert.throws(() =>
    f.verification.confirm("guild", "user", f.delivered[0]!.code),
  );
  f.advance(600001);
  assert.throws(() =>
    f.verification.confirm("guild", "user", f.delivered[1]!.code),
  );
  const broken = new Verification(
    f.store,
    async () => {
      throw new Error("offline");
    },
    f.time,
  );
  await assert.rejects(broken.apply("guild", "second", "b@company.com"));
  assert.equal(broken.actor("guild", "second"), undefined);
  for (let i = 0; i < 3; i++) {
    f.advance(60001);
    await f.verification.apply("guild", "user", "a@company.com");
  }
  f.advance(60001);
  await assert.rejects(
    f.verification.apply("guild", "user", "a@company.com"),
    /Hourly/,
  );
});

test("custom requirements, approval, tenant isolation, revocation and reconfiguration", async (t) => {
  const f = fixture(t);
  f.configure(true, "Provide your employee number");
  await assert.rejects(f.verification.apply("guild", "user", "a@company.com"));
  await f.verification.apply("guild", "user", "a@company.com", "Employee 42");
  assert.throws(() =>
    f.verification.review(f.admin, "guild", "user", "approve"),
  );
  f.verification.confirm("guild", "user", f.delivered[0]!.code);
  assert.equal(f.verification.actor("guild", "user"), undefined);
  const other = f.store.addUser("other", "other", "admin", "other-token");
  assert.throws(() => f.verification.review(other, "guild", "user", "approve"));
  assert.throws(() =>
    f.verification.configure(other, "guild", {
      domains: [],
      approval: true,
      criteria: "",
      role: "reader",
    }),
  );
  assert.equal(
    f.verification.pending(f.admin, "guild")[0]?.evidence,
    "Employee 42",
  );
  f.verification.review(f.admin, "guild", "user", "approve");
  const actor = f.verification.actor("guild", "user")!;
  assert.throws(() => f.verification.review(actor, "guild", "user", "approve"));
  f.verification.review(f.admin, "guild", "user", "revoke");
  assert.equal(f.verification.actor("guild", "user"), undefined);
  assert.throws(() => f.store.user(actor.id));
  f.configure();
  f.advance(60001);
  await f.verification.apply("guild", "user", "a@company.com");
  f.verification.confirm("guild", "user", f.delivered.at(-1)!.code);
  assert.equal(f.verification.actor("guild", "user"), undefined); // revocation requires admin approval to restore
  f.verification.review(f.admin, "guild", "user", "approve");
  assert.equal(f.verification.actor("guild", "user")!.id, actor.id);
  f.configure();
  assert.equal(f.verification.actor("guild", "user"), undefined);
});

test("approval-only applications and policy validation", async (t) => {
  const f = fixture(t);
  const configure = (
    domains: string[],
    approval: boolean,
    criteria = "",
    role = "reader",
  ) =>
    f.verification.configure(f.admin, "guild", {
      domains,
      approval,
      criteria,
      role,
    });
  assert.throws(() => configure([], false));
  assert.throws(() => configure(["company.com"], false, "Check ID"));
  assert.throws(() => configure(["*.company.com"], false));
  assert.throws(() => configure([], true, "", "admin"));
  configure([], true, "Why do you want to join?");
  await f.verification.apply("guild", "user", "", "I work here");
  f.verification.review(f.admin, "guild", "user", "approve");
  assert.equal(f.verification.actor("guild", "user")!.org, "org");
});
