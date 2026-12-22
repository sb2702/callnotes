import { beforeAll, describe, expect, test } from "bun:test";
import { makeApp } from "../src/api";
import { createKey } from "../src/auth";
import { openDb } from "../src/db";
import { type Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber } from "../src/providers/transcribe";
import { makeStorage } from "../src/storage";

const ctx: Ctx = { db: openDb(":memory:"), storage: makeStorage(), transcriber: makeTranscriber("fake"), summarizer: makeSummarizer("fake") };
const app = makeApp(ctx);
let integration = "";
let recorder = "";

async function call(method: string, path: string, key: string, body?: unknown) {
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${key}` } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
  }
  const res = await app(new Request(`http://x${path}`, init));
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, body: ct.includes("json") ? await res.json() : await res.text() };
}

const ogg = (text: string) => new File([text], "track.ogg", { type: "audio/ogg" });

function meeting(externalId?: string) {
  const form = new FormData();
  form.append("title", "Weekly sync");
  form.append("a", ogg("alice speaking"));
  form.append("speakers", JSON.stringify([{ file: "a", name: "Alice" }]));
  form.append("external_media", JSON.stringify([{ kind: "screen", uri: "s3://b/alice-screen.webm", offset_s: 1 }]));
  if (externalId !== undefined) form.append("external_id", externalId);
  return form;
}

const count = (sql: string) => (ctx.db.query(sql).get() as { n: number }).n;
const jobs = () => count("SELECT COUNT(*) AS n FROM jobs");
const media = () => count("SELECT COUNT(*) AS n FROM media");

beforeAll(async () => {
  const admin = createKey(ctx.db, "admin", "admin").secret;
  integration = (await call("POST", "/keys", admin, { name: "meet", scope: "integration" })).body.secret;
  recorder = (await call("POST", "/keys", admin, { name: "Alice", scope: "recorder" })).body.secret;
});

describe("external_id: an import is made once", () => {
  test("a repeat gets the first call back with 200, storing and queueing nothing", async () => {
    const first = await call("POST", "/calls/import", integration, meeting(" meet:org1/brec1 "));
    expect(first.status).toBe(201);
    expect(first.body.external_id).toBe("meet:org1/brec1");
    const [j, m] = [jobs(), media()];

    const again = await call("POST", "/calls/import", integration, meeting("meet:org1/brec1"));
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.external_media.length).toBe(1);
    expect([jobs(), media()]).toEqual([j, m]);
    expect(count("SELECT COUNT(*) AS n FROM calls WHERE external_id = 'meet:org1/brec1'")).toBe(1);

    expect((await call("GET", `/calls/${first.body.id}`, integration)).body.external_id).toBe("meet:org1/brec1");
  });

  test("without one, or with another, a new call is made each time", async () => {
    const a = await call("POST", "/calls/import", integration, meeting());
    const b = await call("POST", "/calls/import", integration, meeting(""));
    const c = await call("POST", "/calls/import", integration, meeting("meet:org1/brec2"));
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    expect(a.body.external_id).toBeNull();
    expect(b.body.external_id).toBeNull();
    expect(new Set([a.body.id, b.body.id, c.body.id]).size).toBe(3);
  });

  test("two copies sent at the same moment make one call", async () => {
    const [x, y] = await Promise.all([
      call("POST", "/calls/import", integration, meeting("meet:org1/brec3")),
      call("POST", "/calls/import", integration, meeting("meet:org1/brec3")),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 201]);
    expect(x.body.id).toBe(y.body.id);
    expect(count("SELECT COUNT(*) AS n FROM calls WHERE external_id = 'meet:org1/brec3'")).toBe(1);
  });

  test("a recorder key cannot reach another key's call through its external_id", async () => {
    const r = await call("POST", "/calls/import", recorder, meeting("meet:org1/brec1"));
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("external_id is already used by another call");
  });

  test("validation", async () => {
    const r = await call("POST", "/calls/import", integration, meeting("x".repeat(201)));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("external_id is over 200 characters");
  });
});

test("an existing database gets calls.external_id and its unique index", () => {
  const path = `${process.env.DATA_DIR}/old-calls-external-id.db`;
  const { Database } = require("bun:sqlite");
  const old = new Database(path, { create: true });
  old.exec(`CREATE TABLE calls (id TEXT PRIMARY KEY, campaign_id TEXT, suggested_campaign_id TEXT, title TEXT NOT NULL DEFAULT '',
    interviewee TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', interviewer TEXT NOT NULL DEFAULT '',
    occurred_at TEXT NOT NULL, source TEXT NOT NULL, input TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '', user_speaker TEXT NOT NULL DEFAULT '', language TEXT NOT NULL DEFAULT '', duration_s REAL,
    created_by_key TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  old.exec("INSERT INTO calls (id, occurred_at, source, input, status, created_by_key, created_at, updated_at) VALUES ('call_old', '2026-01-01', 'import', 'mixed', 'done', 'k', 't', 't')");
  old.close();
  const db = openDb(path);
  expect(db.query("SELECT id, external_id FROM calls").all()).toEqual([{ id: "call_old", external_id: null }]);
  db.exec("UPDATE calls SET external_id = 'meet:x' WHERE id = 'call_old'");
  expect(() =>
    db.exec("INSERT INTO calls (id, occurred_at, source, input, status, created_by_key, created_at, updated_at, external_id) VALUES ('call_2', 'd', 'import', 'mixed', 'done', 'k', 't', 't', 'meet:x')"),
  ).toThrow(/UNIQUE/);
  db.close();
});
