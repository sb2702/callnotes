import { beforeAll, describe, expect, test } from "bun:test";
import { makeApp } from "../src/api";
import { createKey } from "../src/auth";
import { openDb } from "../src/db";
import { runPending, type Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber } from "../src/providers/transcribe";
import { makeStorage } from "../src/storage";

const ctx: Ctx = { db: openDb(":memory:"), storage: makeStorage(), transcriber: makeTranscriber("fake"), summarizer: makeSummarizer("fake") };
const app = makeApp(ctx);
let integration = "";
let recorder = "";
let otherRecorder = "";
let campaignId = "";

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

async function callSummary(callId: string): Promise<string> {
  const res = await app(
    new Request("http://x/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${integration}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call_summary", arguments: { call_id: callId } } }),
    }),
  );
  return (await res.json()).result.content[0].text;
}

const ogg = (text: string, name = "track.ogg") => new File([text], name, { type: "audio/ogg" });
const STARTED = "2026-12-22T15:00:03.250Z";
const TIMELINE = [
  { t: "2026-12-22T15:00:03.250Z", type: "join", who: "Alice" },
  { t: "2026-12-22T15:00:45.750Z", type: "join", who: "Bob" },
  { t: "2026-12-22T15:01:00.000Z", type: "screen_start", who: "Alice" },
]
  .map((e) => JSON.stringify(e))
  .join("\n");
const SCREEN = { kind: "screen", speaker: "Alice", uri: "s3://meet-recordings/r1/alice-screen.webm", content_type: "video/webm", offset_s: 56.75, duration_s: 600, bytes: 12345678, meta: { width: 1920, height: 1080 } };
const CAMERA = { kind: "camera", speaker: "Bob", uri: "https://media.example.com/r1/bob-camera.webm", offset_s: -1.5, started_at: "2026-12-22T15:00:01.750Z" };

function meetingForm(extra: Record<string, string> = {}, timeline: File | null = new File([TIMELINE], "timeline.ndjson", { type: "application/x-ndjson" })) {
  const form = new FormData();
  form.append("campaign_id", campaignId);
  form.append("title", "Weekly sync");
  form.append("started_at", STARTED);
  form.append("a", ogg("alice speaking"));
  form.append("b", ogg("bob speaking"));
  form.append("speakers", JSON.stringify([{ file: "a", name: "Alice" }, { file: "b", name: "Bob", offset: 42.5 }]));
  form.append("external_media", JSON.stringify([SCREEN, CAMERA]));
  if (timeline) form.append("timeline", timeline);
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return form;
}

beforeAll(async () => {
  const admin = createKey(ctx.db, "admin", "admin").secret;
  integration = (await call("POST", "/keys", admin, { name: "meet", scope: "integration" })).body.secret;
  recorder = (await call("POST", "/keys", admin, { name: "Alice", scope: "recorder" })).body.secret;
  otherRecorder = (await call("POST", "/keys", admin, { name: "Bob", scope: "recorder" })).body.secret;
  const projectId = (await call("POST", "/projects", integration, { name: "Team" })).body.id;
  campaignId = (await call("POST", "/campaigns", integration, { project_id: projectId, name: "Internal meetings" })).body.id;
});

describe("external media", () => {
  test("a meeting import with speaker tracks, external files and a timeline", async () => {
    const r = await call("POST", "/calls/import", integration, meetingForm());
    expect(r.status).toBe(201);
    expect(r.body.input).toBe("speakers");
    expect(r.body.started_at).toBe(STARTED);
    expect(r.body.occurred_at).toBe(STARTED); // defaults to started_at when not given
    expect(r.body.external_media.map((m: Record<string, unknown>) => m.kind)).toEqual(["camera", "timeline", "screen"]); // by offset
    await runPending(ctx);

    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(c.media.map((m: Record<string, unknown>) => m.track)).toEqual(["s01", "s02"]); // the timeline is not a track
    const [camera, timeline, screen] = c.external_media;
    expect(screen).toMatchObject({ ...SCREEN, started_at: null });
    expect(screen.id).toMatch(/^xm_/);
    expect(camera).toMatchObject({ ...CAMERA, speaker: "Bob", content_type: "", duration_s: null, bytes: null, meta: null });
    expect(timeline).toMatchObject({ kind: "timeline", speaker: "", offset_s: 0, content_type: "application/x-ndjson", bytes: TIMELINE.length });
    expect(timeline.uri).toBe(`http://localhost:8080/calls/${r.body.id}/timeline`);
    expect(timeline.storage_key).toBeUndefined();

    const tl = await app(new Request(`http://x/calls/${r.body.id}/timeline`, { headers: { Authorization: `Bearer ${integration}` } }));
    expect(tl.headers.get("content-type")).toBe("application/x-ndjson");
    expect(await tl.text()).toBe(TIMELINE);

    const text = await callSummary(r.body.id);
    expect(text).toContain(`**External files** (offsets from the call's start (${STARTED}), like transcript times`);
    expect(text).toContain("- camera · Bob · offset -0:01 · https://media.example.com/r1/bob-camera.webm");
    expect(text).toContain("- screen · Alice · offset 0:56 · 10:00 long · s3://meet-recordings/r1/alice-screen.webm");
    expect(text).toContain(`- timeline · offset 0:00 · http://localhost:8080/calls/${r.body.id}/timeline`);
  });

  test("external media and timeline with the other inputs: file, them + me, JSON transcript", async () => {
    const one = new FormData();
    one.append("file", ogg("mixed recording"));
    one.append("external_media", JSON.stringify([SCREEN]));
    one.append("timeline", TIMELINE); // a text field works too
    const r1 = await call("POST", "/calls/import", integration, one);
    expect(r1.status).toBe(201);
    expect(r1.body.input).toBe("mixed");
    expect(r1.body.external_media.map((m: Record<string, unknown>) => m.kind)).toEqual(["timeline", "screen"]);

    const two = new FormData();
    two.append("them", ogg("their side"));
    two.append("me", ogg("our side"));
    two.append("timeline", new File([TIMELINE], "t.ndjson"));
    const r2 = await call("POST", "/calls/import", integration, two);
    expect(r2.status).toBe(201);
    expect(r2.body.input).toBe("tracks");
    expect(r2.body.external_media.length).toBe(1);

    const r3 = await call("POST", "/calls/import", integration, { transcript: "Alice: hello\nBob: hi", external_media: [CAMERA], started_at: STARTED, occurred_at: "2026-12-22" });
    expect(r3.status).toBe(201);
    expect(r3.body.input).toBe("transcript");
    expect(r3.body.occurred_at).toBe("2026-12-22");
    expect(r3.body.started_at).toBe(STARTED);
    expect(r3.body.external_media[0].uri).toBe(CAMERA.uri);
    await runPending(ctx);
    for (const r of [r1, r2, r3]) expect((await call("GET", `/calls/${r.body.id}`, integration)).body.status).toBe("done");
  });

  test("add later, delete, started_at on PATCH, and who may change them", async () => {
    const id = (await call("POST", "/calls/import", recorder, { transcript: "Alice: hello" })).body.id;
    expect((await call("GET", `/calls/${id}`, recorder)).body.external_media).toEqual([]);

    const added = await call("POST", `/calls/${id}/external-media`, recorder, SCREEN); // one object
    expect(added.status).toBe(201);
    expect(added.body.length).toBe(1);
    const more = await call("POST", `/calls/${id}/external-media`, recorder, [CAMERA, { kind: "composite", uri: "s3://b/k.mp4", offset_s: 0 }]); // or a list
    expect(more.body.map((m: Record<string, unknown>) => m.kind)).toEqual(["camera", "composite", "screen"]);

    // another recorder can't see the call; an integration key may change any call
    expect((await call("POST", `/calls/${id}/external-media`, otherRecorder, SCREEN)).status).toBe(404);
    expect((await call("DELETE", `/calls/${id}/external-media/${more.body[0].id}`, otherRecorder)).status).toBe(404);
    expect((await call("DELETE", `/calls/${id}/external-media/${more.body[0].id}`, integration)).status).toBe(200);
    expect((await call("DELETE", `/calls/${id}/external-media/${more.body[0].id}`, recorder)).status).toBe(404);
    expect((await call("DELETE", `/calls/${id}/external-media/xm_nope`, recorder)).status).toBe(404);
    expect((await call("GET", `/calls/${id}`, recorder)).body.external_media.map((m: Record<string, unknown>) => m.kind)).toEqual(["composite", "screen"]);

    expect((await call("PATCH", `/calls/${id}`, recorder, { started_at: "2026-12-22T10:00:03.250-05:00" })).body.started_at).toBe("2026-12-22T10:00:03.250-05:00");
    const badPatch = await call("PATCH", `/calls/${id}`, recorder, { title: "should not apply", started_at: "2026-12-22" });
    expect(badPatch.status).toBe(400);
    expect((await call("GET", `/calls/${id}`, recorder)).body.title).toBe(""); // nothing changed by the rejected request
    expect((await call("PATCH", `/calls/${id}`, recorder, { started_at: null })).body.started_at).toBeNull();

    // a stored timeline row can be deleted too, and its file goes with it
    const r = await call("POST", "/calls/import", integration, meetingForm());
    const tl = r.body.external_media.find((m: Record<string, unknown>) => m.kind === "timeline");
    const key = `calls/${r.body.id}/timeline.ndjson`;
    expect(new TextDecoder().decode(await ctx.storage.get(key))).toBe(TIMELINE);
    expect((await call("DELETE", `/calls/${r.body.id}/external-media/${tl.id}`, integration)).status).toBe(200);
    await expect(ctx.storage.get(key)).rejects.toThrow();
    expect((await call("GET", `/calls/${r.body.id}/timeline`, integration)).status).toBe(404);
  });

  test("validation errors", async () => {
    const id = (await call("POST", "/calls/import", integration, { transcript: "Alice: hello" })).body.id;
    const err = async (body: unknown) => {
      const r = await call("POST", `/calls/${id}/external-media`, integration, body);
      expect(r.status).toBe(400);
      return r.body.error as string;
    };
    expect(await err({ uri: "s3://b/k", offset_s: 0 })).toBe("body.kind is required");
    expect(await err({ kind: "screen", offset_s: 0 })).toBe("body.uri is required");
    expect(await err({ kind: "screen", uri: "http://insecure.example.com/x", offset_s: 0 })).toBe("body.uri must be an s3://bucket/key or https:// URL");
    expect(await err({ kind: "screen", uri: "file:///etc/passwd", offset_s: 0 })).toContain("must be an s3://");
    expect(await err({ kind: "screen", uri: "not a url", offset_s: 0 })).toContain("must be an s3://");
    expect(await err({ kind: "screen", uri: "s3://b/k" })).toContain("offset_s is required");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset_s: "5" })).toBe("body.offset_s must be a number");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset_s: 0, duration_s: -1 })).toBe("body.duration_s must be a number of 0 or more");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset_s: 0, bytes: 1.5 })).toBe("body.bytes must be a whole number");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset_s: 0, started_at: "yesterday" })).toContain("started_at must be an ISO 8601 time with a timezone");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset_s: 0, meta: [1] })).toBe("body.meta must be a JSON object");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset_s: 0, meta: { x: "y".repeat(5000) } })).toBe("body.meta is over 4096 bytes");
    expect(await err({ kind: "screen", uri: "s3://b/k", offset: 0 })).toContain("unknown field offset");
    expect(await err([{ kind: "screen", uri: "s3://b/k", offset_s: 0 }, null])).toBe("body[1] must be an object {kind, uri, offset_s, ...}");
    expect(await err([])).toBe("send at least one external file");
    const many = Array.from({ length: 150 }, (_, i) => ({ kind: "other", uri: `s3://b/${i}`, offset_s: i }));
    expect((await call("POST", `/calls/${id}/external-media`, integration, many)).status).toBe(201);
    expect(await err(many)).toBe("a call has at most 200 external files");
    expect(await err(Array.from({ length: 201 }, () => many[0]))).toBe("body allows at most 200 files per call");

    // import: checked before anything is created
    const before = (ctx.db.query("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n;
    const importErr = async (form: FormData | Record<string, unknown>, status = 400) => {
      const r = await call("POST", "/calls/import", integration, form);
      expect(r.status).toBe(status);
      return r.body.error as string;
    };
    expect(await importErr(meetingForm({ external_media: "nope" }))).toBe("external_media must be a JSON array of {kind, uri, offset_s, ...}");
    expect(await importErr(meetingForm({ external_media: JSON.stringify([{ kind: "screen", uri: "ftp://x/y", offset_s: 0 }]) }))).toContain("external_media[0].uri");
    expect(await importErr(meetingForm({ started_at: "2026-12-22 15:00" }))).toContain("started_at must be an ISO 8601 time");
    expect(await importErr(meetingForm({}, new File([], "t.ndjson")))).toBe("timeline is empty");
    expect(await importErr(meetingForm({}, new File([new Uint8Array(5 * 1024 * 1024 + 1)], "t.ndjson")), 413)).toBe("timeline is over 5 MB");
    const twice = meetingForm();
    twice.append("timeline", new File(["{}"], "t2.ndjson"));
    expect(await importErr(twice)).toBe('file part "timeline" is sent more than once');
    expect(await importErr({ transcript: "A: hi", timeline: 5 })).toBe("timeline must be NDJSON text or a file part");
    expect((ctx.db.query("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n).toBe(before);
  });

  test("deleting the call removes its rows and stored timeline, and never the external objects", async () => {
    // an "external" object in callnotes' own storage, to prove delete leaves it alone
    await ctx.storage.put("elsewhere/alice-screen.webm", new TextEncoder().encode("video"));
    const r = await call("POST", "/calls/import", integration, meetingForm({ external_media: JSON.stringify([{ ...SCREEN, uri: "s3://callnotes-test/elsewhere/alice-screen.webm" }]) }));
    const id = r.body.id;
    expect((ctx.db.query("SELECT COUNT(*) AS n FROM external_media WHERE call_id = ?").get(id) as { n: number }).n).toBe(2);
    expect((await call("DELETE", `/calls/${id}`, integration)).status).toBe(200);
    expect((ctx.db.query("SELECT COUNT(*) AS n FROM external_media WHERE call_id = ?").get(id) as { n: number }).n).toBe(0);
    await expect(ctx.storage.get(`calls/${id}/timeline.ndjson`)).rejects.toThrow();
    expect(new TextDecoder().decode(await ctx.storage.get("elsewhere/alice-screen.webm"))).toBe("video");
  });

  test("calls without external media look as before", async () => {
    const form = new FormData();
    form.append("file", ogg("mixed recording"));
    const r = await call("POST", "/calls/import", integration, form);
    expect(r.status).toBe(201);
    expect(r.body.started_at).toBeNull();
    expect(r.body.external_media).toEqual([]);
    await runPending(ctx);
    expect(await callSummary(r.body.id)).not.toContain("External files");
  });
});

test("an existing database gets calls.started_at and the external_media table, keeping its rows", () => {
  const path = `${process.env.DATA_DIR}/old-calls.db`;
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
  expect(db.query("SELECT id, started_at FROM calls").all()).toEqual([{ id: "call_old", started_at: null }]);
  expect(db.query("SELECT COUNT(*) AS n FROM external_media").get()).toEqual({ n: 0 });
  openDb(path).close();
  db.close();
});
