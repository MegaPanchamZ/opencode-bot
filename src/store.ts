import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  AppError,
  assetMetadata,
  hash,
  id,
  permit,
  string,
  type Actor,
  type Audience,
  type Role,
  type Scope,
} from "./types.js";

export type Source = {
  id: string;
  org: string;
  owner: string;
  scope: Scope;
  title: string;
  mime: string;
  content: string;
  revision: string;
  metadata: string;
  created: number;
  bytes: Uint8Array | null;
};
export type Run = {
  id: string;
  org: string;
  owner: string;
  conversation: string;
  audience: Audience;
  prompt: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  answer: string | null;
  error: string | null;
  citations: string;
  created: number;
  updated: number;
  dedup: string | null;
};
export type Receipt = {
  seq: number;
  kind: string;
  source: string | null;
  revision: string | null;
  detail: string;
  created: number;
};

const revisionFor = (
  content: string,
  metadata: string,
  bytes?: Uint8Array | null,
) => hash(content + metadata + hash(Buffer.from(bytes ?? [])));
const snapshotMime = "application/vnd.companion.connector+json";
const snapshotLimit = 100;
const snapshotLifetime = 30 * 24 * 60 * 60 * 1000;
const assetValues = (row: string) =>
  `coalesce(json_extract(${row}.metadata,'$.campaign'),'') || ' ' ||
  coalesce(nullif(lower(json_extract(${row}.metadata,'$.approval')),'unknown'),'') || ' ' ||
  coalesce(nullif(lower(json_extract(${row}.metadata,'$.usageRights')),'unknown'),'') || ' ' ||
  coalesce(json_extract(${row}.metadata,'$.expiry'),'')`;
const searchStopWords = new Set(
  "a an and are as at be by find for from i in is it me of on or please show that the this to was we what which with you".split(
    " ",
  ),
);

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,org TEXT NOT NULL,role TEXT NOT NULL,token TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS memories(org TEXT,owner TEXT,key TEXT,value TEXT,PRIMARY KEY(org,owner,key));
      CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,org TEXT,owner TEXT,scope TEXT,title TEXT,mime TEXT,
        content TEXT,revision TEXT,metadata TEXT,bytes BLOB,created INTEGER);
      CREATE INDEX IF NOT EXISTS sources_scope ON sources(org,scope,owner);
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,org TEXT,owner TEXT,conversation TEXT,audience TEXT,prompt TEXT,
        state TEXT,answer TEXT,error TEXT,citations TEXT,created INTEGER,updated INTEGER,dedup TEXT UNIQUE);
      CREATE INDEX IF NOT EXISTS runs_queue ON runs(state,created);
      CREATE INDEX IF NOT EXISTS runs_owner ON runs(org,owner,conversation);
      CREATE TABLE IF NOT EXISTS receipts(seq INTEGER PRIMARY KEY AUTOINCREMENT,run TEXT REFERENCES runs(id) ON DELETE CASCADE,
        kind TEXT,source TEXT,revision TEXT,detail TEXT,created INTEGER);
      CREATE INDEX IF NOT EXISTS receipts_run ON receipts(run,source);
      CREATE INDEX IF NOT EXISTS receipts_source ON receipts(source,run);
      CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,org TEXT,owner TEXT,source TEXT,revision TEXT,
        content TEXT,state TEXT,created INTEGER);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
    `);
    this.transaction(() => {
      if (
        !this.db
          .prepare("PRAGMA table_info(users)")
          .all()
          .some((column) => column.name === "disabled")
      )
        this.db.exec(
          "ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0",
        );
    });
    this.transaction(() => {
      if (
        !this.db
          .prepare("SELECT 1 FROM settings WHERE key='source-search-v2'")
          .get()
      )
        this.db.exec(`
      DROP TRIGGER IF EXISTS source_search_insert;
      DROP TRIGGER IF EXISTS source_search_delete;
      DROP TRIGGER IF EXISTS source_search_update;
      DROP TABLE IF EXISTS source_search;
      DROP VIEW IF EXISTS source_search_content;
      CREATE VIEW source_search_content AS
        SELECT s.rowid,s.title,s.content,${assetValues("s")} AS asset FROM sources s;
      CREATE VIRTUAL TABLE source_search USING fts5(title,content,asset,content='source_search_content',content_rowid='rowid');
      CREATE TRIGGER source_search_insert AFTER INSERT ON sources BEGIN
        INSERT INTO source_search(rowid,title,content,asset) VALUES(new.rowid,new.title,new.content,${assetValues("new")});
      END;
      CREATE TRIGGER source_search_delete AFTER DELETE ON sources BEGIN
        INSERT INTO source_search(source_search,rowid,title,content,asset) VALUES('delete',old.rowid,old.title,old.content,${assetValues("old")});
      END;
      CREATE TRIGGER source_search_update AFTER UPDATE OF title,content,metadata ON sources BEGIN
        INSERT INTO source_search(source_search,rowid,title,content,asset) VALUES('delete',old.rowid,old.title,old.content,${assetValues("old")});
        INSERT INTO source_search(rowid,title,content,asset) VALUES(new.rowid,new.title,new.content,${assetValues("new")});
      END;
      INSERT INTO source_search(source_search) VALUES('rebuild');
      INSERT INTO settings VALUES('source-search-v2','ready');
    `);
    });
    this.db.exec(`
      BEGIN IMMEDIATE;
      UPDATE sources SET mime='${snapshotMime}' WHERE scope='private' AND
        json_extract(metadata,'$.kind')='remote-tool-snapshot' AND json_extract(metadata,'$.connector') IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM settings WHERE key='connector-snapshot-v1');
      INSERT OR IGNORE INTO settings VALUES('connector-snapshot-v1','ready');
      COMMIT;
    `);
  }
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  addUser(org: string, user: string, role: Role, token: string): Actor {
    this.db
      .prepare("INSERT INTO users(id,org,role,token) VALUES(?,?,?,?)")
      .run(user, org, role, hash(token));
    return { id: user, org, role };
  }
  users(org: string) {
    return this.db
      .prepare("SELECT id,org,role,disabled FROM users WHERE org=? ORDER BY id")
      .all(org);
  }
  setToken(org: string, user: string, token: string) {
    const result = this.db
      .prepare("UPDATE users SET token=? WHERE org=? AND id=?")
      .run(hash(token), org, user);
    if (!result.changes) throw new AppError(404, "Member not found");
  }
  setDisabled(org: string, user: string, disabled: boolean) {
    return this.transaction(() => {
      const result = this.db
        .prepare("UPDATE users SET disabled=? WHERE org=? AND id=?")
        .run(Number(disabled), org, user);
      if (!result.changes) throw new AppError(404, "Member not found");
      if (disabled)
        this.db
          .prepare(
            `UPDATE runs SET state='cancelled',error='Membership disabled',updated=?
          WHERE org=? AND owner=? AND state IN ('queued','running')`,
          )
          .run(Date.now(), org, user);
    });
  }
  user(user: string): Actor {
    const row = this.db
      .prepare("SELECT id,org,role FROM users WHERE id=? AND disabled=0")
      .get(user) as Actor | undefined;
    if (!row) throw new AppError(403, "Identity is not enrolled");
    return row;
  }
  authenticate(token: string): Actor {
    const row = this.db
      .prepare("SELECT id,org,role FROM users WHERE token=? AND disabled=0")
      .get(hash(token)) as Actor | undefined;
    if (!row) throw new AppError(401, "Invalid credentials");
    return row;
  }
  role(actor: Actor, user: string, role: Role) {
    permit(actor, "admin");
    if (actor.id === user)
      throw new AppError(
        400,
        "Use another administrator to change your own role",
      );
    const r = this.db
      .prepare("UPDATE users SET role=? WHERE org=? AND id=?")
      .run(role, actor.org, user);
    if (!r.changes) throw new AppError(404, "Member not found");
  }
  memories(actor: Actor, audience: Audience = "private") {
    return audience === "shared"
      ? []
      : this.db
          .prepare(
            "SELECT key,value FROM memories WHERE org=? AND owner=? ORDER BY key LIMIT 50",
          )
          .all(actor.org, actor.id);
  }
  remember(actor: Actor, key: string, value: string) {
    key = string(key, "key", 100).trim();
    value = string(value, "value", 2000).trim();
    const count = this.db
      .prepare("SELECT count(*) AS n FROM memories WHERE org=? AND owner=?")
      .get(actor.org, actor.id) as { n: number };
    const exists = this.db
      .prepare("SELECT 1 FROM memories WHERE org=? AND owner=? AND key=?")
      .get(actor.org, actor.id, key);
    if (count.n >= 50 && !exists)
      throw new AppError(
        429,
        "Memory limit reached; delete an existing memory",
      );
    this.db
      .prepare(
        "INSERT INTO memories VALUES(?,?,?,?) ON CONFLICT(org,owner,key) DO UPDATE SET value=excluded.value",
      )
      .run(actor.org, actor.id, key, value);
  }
  forget(actor: Actor, key: string) {
    this.db
      .prepare("DELETE FROM memories WHERE org=? AND owner=? AND key=?")
      .run(actor.org, actor.id, key);
    this.db
      .prepare(
        "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run("memory-forgotten:" + actor.id, String(Date.now()));
  }
  memoryCutoff(actor: Actor, audience: Audience): number {
    if (audience === "shared") return 0;
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key=?")
      .get("memory-forgotten:" + actor.id);
    return Number(row?.value ?? 0);
  }
  addSource(
    actor: Actor,
    input: {
      title: string;
      content: string;
      scope: Scope;
      mime?: string;
      metadata?: Record<string, unknown>;
      bytes?: Buffer;
    },
  ): Source {
    if (input.scope === "organisation") permit(actor, "edit");
    if (actor.role === "reader")
      throw new AppError(403, "Readers cannot upload documents");
    return this.insertSource(actor, input);
  }
  addConnectorSnapshot(
    actor: Actor,
    title: string,
    content: string,
    metadata: Record<string, unknown>,
  ) {
    return this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT s.id,s.created,EXISTS(SELECT 1 FROM receipts e JOIN runs r ON r.id=e.run
          WHERE e.source=s.id AND r.state='running') AS active
        FROM sources s WHERE s.org=? AND s.owner=? AND s.mime=? ORDER BY s.created,s.rowid`,
        )
        .all(actor.org, actor.id, snapshotMime) as {
        id: string;
        created: number;
        active: number;
      }[];
      const expiry = Date.now() - snapshotLifetime;
      let remaining = rows.length;
      for (const source of rows) {
        if (
          !source.active &&
          (remaining >= snapshotLimit || source.created < expiry)
        ) {
          this.removeSource(actor.org, source.id);
          remaining--;
        }
      }
      if (remaining >= snapshotLimit)
        throw new AppError(429, "Connector snapshots are in use; retry later");
      return this.insertSource(actor, {
        title,
        content,
        metadata,
        scope: "private",
        mime: snapshotMime,
      });
    });
  }
  private insertSource(
    actor: Actor,
    input: Parameters<Store["addSource"]>[1],
  ): Source {
    if (input.mime !== snapshotMime) {
      const usage = this.db
        .prepare(
          `SELECT count(*) AS files, coalesce(sum(coalesce(length(bytes),length(content))),0) AS stored,
          count(*) FILTER (WHERE scope='private' AND owner=?) AS personalFiles,
          coalesce(sum(coalesce(length(bytes),length(content))) FILTER (WHERE scope='private' AND owner=?),0) AS personalStored
          FROM sources WHERE org=? AND mime<>?`,
        )
        .get(actor.id, actor.id, actor.org, snapshotMime) as {
        files: number;
        stored: number;
        personalFiles: number;
        personalStored: number;
      };
      const bytes = input.bytes?.length ?? Buffer.byteLength(input.content);
      if (
        input.scope === "private" &&
        (usage.personalFiles >= 200 ||
          usage.personalStored + bytes > 128 * 1024 ** 2)
      )
        throw new AppError(429, "Personal document storage limit reached");
      if (usage.files >= 2000 || usage.stored + bytes > 1024 ** 3)
        throw new AppError(429, "Organisation source storage limit reached");
    }
    const sourceId = id();
    const metadata = JSON.stringify(input.metadata ?? {});
    const revision = revisionFor(input.content, metadata, input.bytes);
    this.db
      .prepare("INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        sourceId,
        actor.org,
        actor.id,
        input.scope,
        input.title,
        input.mime ?? "text/plain",
        input.content,
        revision,
        metadata,
        input.bytes ?? null,
        Date.now(),
      );
    return this.source(actor, sourceId);
  }
  source(
    actor: Actor,
    sourceId: string,
    audience: Audience = "private",
    includeBytes = false,
  ): Source {
    const row = this.db
      .prepare(
        `SELECT id,org,owner,scope,title,mime,content,revision,metadata,created,${includeBytes ? "bytes" : "NULL AS bytes"} FROM sources WHERE id=? AND org=? AND
      (scope='organisation' OR (owner=? AND ?='private'))`,
      )
      .get(sourceId, actor.org, actor.id, audience) as Source | undefined;
    if (!row) throw new AppError(404, "Source not found or unavailable");
    return row;
  }
  snapshots(actor: Actor) {
    return this.db
      .prepare(
        "SELECT id,title,created FROM sources WHERE org=? AND owner=? AND mime=? ORDER BY created DESC,id LIMIT 100",
      )
      .all(actor.org, actor.id, snapshotMime);
  }
  sources(
    actor: Actor,
    audience: Audience = "private",
    limit = 200,
    offset = 0,
    filters: {
      query?: string;
      scope?: Scope;
      approval?: string;
      expired?: boolean;
    } = {},
  ) {
    return this.db
      .prepare(
        `SELECT s.id,s.title,s.mime,s.scope,s.revision,s.metadata,s.created,length(s.bytes) AS size,
        coalesce(date(json_extract(s.metadata,'$.expiry')) < date('now'),0) AS expired FROM sources s
      WHERE s.org=? AND (s.scope='organisation' OR (s.owner=? AND ?='private')) AND s.mime<>?
        AND (? IS NULL OR s.scope=?)
        AND (? IS NULL OR coalesce(json_extract(s.metadata,'$.approval'),'unknown')=? COLLATE NOCASE)
        AND (?=0 OR expired=1)
        AND (? IS NULL OR instr(lower(s.title || ' ' || (${assetValues("s")})),lower(?))>0)
      ORDER BY s.created DESC,s.id LIMIT ? OFFSET ?`,
      )
      .all(
        actor.org,
        actor.id,
        audience,
        snapshotMime,
        filters.scope ?? null,
        filters.scope ?? null,
        filters.approval ?? null,
        filters.approval ?? null,
        Number(filters.expired ?? false),
        filters.query ?? null,
        filters.query ?? null,
        limit,
        offset,
      ) as Array<
      Pick<
        Source,
        "id" | "title" | "mime" | "scope" | "revision" | "metadata" | "created"
      > & { size: number | null; expired: number }
    >;
  }
  search(actor: Actor, query: string, audience: Audience) {
    const tokens = query.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
    const terms = [
      ...new Set(tokens.filter((word) => !searchStopWords.has(word))),
    ].slice(0, 8);
    if (!terms.length) return [];
    const match = terms.map((term) => '"' + term + '"').join(" OR ");
    return this.db
      .prepare(
        `
        SELECT s.id,s.title,s.revision,s.metadata,substr(snippet(source_search,1,'','',' … ',28),1,700) AS excerpt
        FROM source_search JOIN sources s ON s.rowid=source_search.rowid
        WHERE source_search MATCH ? AND s.org=? AND (s.scope='organisation' OR (s.owner=? AND ?='private')) AND s.mime<>?
        ORDER BY bm25(source_search,4,1,2),s.title,s.id LIMIT 20
    `,
      )
      .all(match, actor.org, actor.id, audience, snapshotMime) as Array<
      Pick<Source, "id" | "title" | "revision" | "metadata"> & {
        excerpt: string;
      }
    >;
  }
  deleteSource(actor: Actor, sourceId: string) {
    this.transaction(() => {
      const source = this.source(actor, sourceId);
      this.requireSourceEditor(actor, source);
      this.removeSource(actor.org, sourceId);
    });
  }
  private removeSource(org: string, sourceId: string) {
    const affected = this.db
      .prepare(
        `SELECT id FROM runs WHERE org=? AND EXISTS
      (SELECT 1 FROM receipts WHERE run=runs.id AND source=?
        AND (kind<>'listed' OR runs.state='running'))`,
      )
      .all(org, sourceId) as { id: string }[];
    for (const { id } of affected) {
      this.db.prepare("DELETE FROM receipts WHERE run=?").run(id);
      this.db
        .prepare(
          `UPDATE runs SET state='failed',prompt='',answer=NULL,citations='[]',
        error='A source used by this run was deleted',updated=? WHERE id=?`,
        )
        .run(Date.now(), id);
    }
    this.db
      .prepare(
        "DELETE FROM receipts WHERE source=? AND kind='listed' AND run IN (SELECT id FROM runs WHERE org=?)",
      )
      .run(sourceId, org);
    this.db
      .prepare("DELETE FROM proposals WHERE source=? AND org=?")
      .run(sourceId, org);
    this.db
      .prepare("DELETE FROM sources WHERE id=? AND org=?")
      .run(sourceId, org);
  }
  private requireSourceEditor(actor: Actor, source: Source) {
    if (source.scope === "organisation") permit(actor, "edit");
    else if (source.owner !== actor.id)
      throw new AppError(403, "Only the owner can edit this source");
  }
  updateAssetMetadata(
    actor: Actor,
    sourceId: string,
    changes: Record<string, unknown>,
  ) {
    const fields = assetMetadata(changes);
    return this.transaction(() => {
      const source = this.source(actor, sourceId, "private", true);
      this.requireSourceEditor(actor, source);
      if (source.mime === snapshotMime)
        throw new AppError(400, "Connector snapshots are read-only");
      const metadata = JSON.parse(source.metadata);
      for (const [key, value] of Object.entries(fields)) {
        if (value === null) delete metadata[key];
        else metadata[key] = value;
      }
      const serialized = JSON.stringify(metadata);
      const revision = revisionFor(source.content, serialized, source.bytes);
      this.db
        .prepare("UPDATE sources SET metadata=?,revision=? WHERE id=?")
        .run(serialized, revision, sourceId);
      return this.source(actor, sourceId);
    });
  }
  enqueue(
    actor: Actor,
    conversation: string,
    audience: Audience,
    prompt: string,
    eventId?: string,
  ): Run {
    permit(actor, "chat");
    return this.transaction(() => {
      const dedup = eventId
        ? hash(`${actor.org}:${actor.id}:${eventId}`)
        : null;
      if (dedup) {
        const existing = this.db
          .prepare("SELECT * FROM runs WHERE dedup=?")
          .get(dedup) as Run | undefined;
        if (existing) return existing;
      }
      const counts = this.db
        .prepare(
          "SELECT count(*) AS n,sum(CASE WHEN owner=? THEN 1 ELSE 0 END) AS mine FROM runs WHERE state IN ('queued','running')",
        )
        .get(actor.id) as { n: number; mine: number };
      if (counts.n >= 32 || counts.mine >= 3)
        throw new AppError(429, "Queue is full; wait for an existing run");
      const runId = id(),
        now = Date.now();
      this.db
        .prepare(
          "INSERT INTO runs VALUES(?,?,?,?,?,?,'queued',NULL,NULL,'[]',?,?,?)",
        )
        .run(
          runId,
          actor.org,
          actor.id,
          conversation,
          audience,
          prompt,
          now,
          now,
          dedup,
        );
      return this.run(actor, runId);
    });
  }
  run(actor: Actor, runId: string): Run {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE id=? AND org=? AND owner=?")
      .get(runId, actor.org, actor.id) as Run | undefined;
    if (!row) throw new AppError(404, "Run not found");
    return row;
  }
  isRunning(runId: string) {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM runs WHERE id=? AND state='running'")
        .get(runId),
    );
  }
  latestActiveRun(actor: Actor, conversation: string, audience: Audience) {
    return this.db
      .prepare(
        `SELECT * FROM runs WHERE org=? AND owner=? AND conversation=? AND audience=?
      AND state IN ('running','queued') ORDER BY state='running' DESC, created DESC LIMIT 1`,
      )
      .get(actor.org, actor.id, conversation, audience) as Run | undefined;
  }
  runs(actor: Actor) {
    return this.db
      .prepare(
        "SELECT * FROM runs WHERE org=? AND owner=? ORDER BY created DESC LIMIT 30",
      )
      .all(actor.org, actor.id) as Run[];
  }
  claim(): Run | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const run = this.db
        .prepare(
          `SELECT * FROM runs WHERE state='queued' AND owner NOT IN
        (SELECT owner FROM runs WHERE state='running') ORDER BY created LIMIT 1`,
        )
        .get() as Run | undefined;
      if (run)
        this.db
          .prepare("UPDATE runs SET state='running',updated=? WHERE id=?")
          .run(Date.now(), run.id);
      this.db.exec("COMMIT");
      return run ? { ...run, state: "running" } : undefined;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  finish(
    runId: string,
    state: Run["state"],
    answer: string | null,
    citations: string[] = [],
    error: string | null = null,
  ) {
    return this.db
      .prepare(
        "UPDATE runs SET state=?,answer=?,citations=?,error=?,updated=? WHERE id=? AND state IN ('queued','running')",
      )
      .run(state, answer, JSON.stringify(citations), error, Date.now(), runId);
  }
  recover() {
    this.db
      .prepare(
        "UPDATE runs SET state='failed',error='Interrupted by application restart',updated=? WHERE state='running'",
      )
      .run(Date.now());
  }
  record(
    run: Run,
    kind: string,
    detail: Record<string, unknown> = {},
    source?: Pick<Source, "id" | "revision">,
  ) {
    this.db
      .prepare(
        "INSERT INTO receipts(run,kind,source,revision,detail,created) VALUES(?,?,?,?,?,?)",
      )
      .run(
        run.id,
        kind,
        source?.id ?? null,
        source?.revision ?? null,
        JSON.stringify(detail),
        Date.now(),
      );
  }
  activity(actor: Actor, runId: string): Receipt[] {
    this.run(actor, runId);
    return this.db
      .prepare(
        "SELECT seq,kind,source,revision,detail,created FROM receipts WHERE run=? ORDER BY seq",
      )
      .all(runId) as Receipt[];
  }
  history(actor: Actor, current: Run) {
    const runs = this.db
      .prepare(
        "SELECT * FROM runs WHERE org=? AND owner=? AND conversation=? AND audience=? AND state='completed' AND created > ? ORDER BY created DESC LIMIT 4",
      )
      .all(
        actor.org,
        actor.id,
        current.conversation,
        current.audience,
        this.memoryCutoff(actor, current.audience),
      ) as Run[];
    return runs
      .reverse()
      .filter((run) => this.validSources(actor, run))
      .map((run) => {
        const refs = this.db
          .prepare(
            "SELECT DISTINCT source FROM receipts WHERE run=? AND source IS NOT NULL AND kind<>'listed'",
          )
          .all(run.id) as { source: string }[];
        for (const { source } of refs) {
          const existing = this.db
            .prepare(
              "SELECT 1 FROM receipts WHERE run=? AND source=? AND kind='history.source'",
            )
            .get(current.id, source);
          if (!existing)
            this.record(
              current,
              "history.source",
              { priorRun: run.id },
              this.source(actor, source, current.audience),
            );
        }
        return { question: run.prompt, answer: run.answer };
      });
  }
  validSources(actor: Actor, run: Run, requireCurrent = true): boolean {
    const refs = this.db
      .prepare(
        "SELECT DISTINCT source,revision FROM receipts WHERE run=? AND source IS NOT NULL AND kind<>'listed'",
      )
      .all(run.id) as { source: string; revision: string }[];
    const available = this.db
      .prepare(`SELECT 1 FROM sources WHERE id=? AND (?=0 OR revision=?) AND org=? AND
      (scope='organisation' OR (owner=? AND ?='private'))`);
    return refs.every((ref) =>
      Boolean(
        available.get(
          ref.source,
          Number(requireCurrent),
          ref.revision,
          actor.org,
          actor.id,
          run.audience,
        ),
      ),
    );
  }
  propose(actor: Actor, sourceId: string, content: string) {
    permit(actor, "edit");
    const source = this.source(actor, sourceId);
    if (source.mime !== "text/plain" && source.mime !== "text/markdown")
      throw new AppError(400, "Only managed text documents can be edited");
    if (JSON.parse(source.metadata).extractionTruncated)
      throw new AppError(400, "Truncated source text cannot be edited");
    const proposalId = id();
    this.db
      .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?,'pending',?)")
      .run(
        proposalId,
        actor.org,
        actor.id,
        source.id,
        source.revision,
        content,
        Date.now(),
      );
    return {
      id: proposalId,
      source: source.id,
      baseRevision: source.revision,
      content,
      state: "pending",
    };
  }
  proposals(actor: Actor) {
    return this.db
      .prepare(
        `SELECT p.*,s.title FROM proposals p JOIN sources s ON s.id=p.source AND s.org=p.org
        WHERE p.org=? AND (p.owner=? OR (s.scope='organisation' AND ? IN ('maintainer','admin')))
        ORDER BY p.created DESC LIMIT 50`,
      )
      .all(actor.org, actor.id, actor.role);
  }
  private pendingProposal(actor: Actor, proposalId: string) {
    permit(actor, "edit");
    const proposal = this.db
      .prepare(
        `SELECT p.* FROM proposals p JOIN sources s ON s.id=p.source AND s.org=p.org
      WHERE p.id=? AND p.org=? AND (p.owner=? OR s.scope='organisation')`,
      )
      .get(proposalId, actor.org, actor.id) as
      | { source: string; revision: string; content: string; state: string }
      | undefined;
    if (!proposal) throw new AppError(404, "Proposal not found");
    if (proposal.state !== "pending")
      throw new AppError(409, "Proposal is already resolved");
    return proposal;
  }
  reject(actor: Actor, proposalId: string) {
    return this.transaction(() => {
      this.pendingProposal(actor, proposalId);
      this.db
        .prepare("UPDATE proposals SET state='rejected' WHERE id=?")
        .run(proposalId);
      return { rejected: true };
    });
  }
  apply(actor: Actor, proposalId: string) {
    return this.transaction(() => {
      const proposal = this.pendingProposal(actor, proposalId);
      const source = this.source(actor, proposal.source);
      if (source.mime !== "text/plain" && source.mime !== "text/markdown")
        throw new AppError(400, "Only managed text documents can be edited");
      if (source.revision !== proposal.revision)
        throw new AppError(409, "Source changed; create a new proposal");
      const metadata = JSON.parse(source.metadata);
      if ("size" in metadata)
        metadata.size = Buffer.byteLength(proposal.content);
      if ("extractionTruncated" in metadata)
        metadata.extractionTruncated = false;
      const serialized = JSON.stringify(metadata);
      const revision = revisionFor(proposal.content, serialized);
      const updated = this.db
        .prepare(
          "UPDATE sources SET content=?,revision=?,metadata=?,bytes=NULL WHERE id=? AND org=? AND revision=?",
        )
        .run(
          proposal.content,
          revision,
          serialized,
          source.id,
          actor.org,
          proposal.revision,
        );
      if (updated.changes !== 1)
        throw new AppError(409, "Source changed; create a new proposal");
      this.db
        .prepare("UPDATE proposals SET state='applied' WHERE id=?")
        .run(proposalId);
      return { source: source.id, revision };
    });
  }
}
