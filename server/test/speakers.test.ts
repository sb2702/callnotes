import { beforeAll, describe, expect, test } from "bun:test";
import { makeApp } from "../src/api";
import { createKey } from "../src/auth";
import { openDb } from "../src/db";
import { runPending, type Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber, type Transcriber } from "../src/providers/transcribe";
import { makeStorage } from "../src/storage";

// The fake transcriber, except that audio starting with "silence" has no speech (a participant who never spoke).
const fake = makeTranscriber("fake");
const diarizeCalls: boolean[] = [];
const transcriber: Transcriber = {
  name: "fake-with-silence",
  async transcribe(audio, contentType, opts) {
    diarizeCalls.push(opts.diarize);
    if (new TextDecoder().decode(audio).startsWith("silence")) return { segments: [], language: "" };
    return fake.transcribe(audio, contentType, opts);
  },
};
const ctx: Ctx = { db: openDb(":memory:"), storage: makeStorage(), transcriber, summarizer: makeSummarizer("fake") };
const app = makeApp(ctx);
let integration = "";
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

const ogg = (text: string, name = "track.ogg") => new File([text], name, { type: "audio/ogg" });

/** A multipart import with one file part per entry of `speakers` (part names a, b, c, …) unless parts are given. */
function speakersForm(speakers: unknown, parts?: Record<string, File>, extra: Record<string, string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  const files = parts ?? Object.fromEntries((speakers as { file: string }[]).map((s) => [s.file, ogg(`audio of ${s.file}`)]));
  for (const [k, f] of Object.entries(files)) form.append(k, f);
  form.append("speakers", typeof speakers === "string" ? speakers : JSON.stringify(speakers));
  return form;
}

beforeAll(async () => {
  const admin = createKey(ctx.db, "admin", "admin").secret;
  integration = (await call("POST", "/keys", admin, { name: "meet", scope: "integration" })).body.secret;
  const projectId = (await call("POST", "/projects", integration, { name: "Team" })).body.id;
  campaignId = (await call("POST", "/campaigns", integration, { project_id: projectId, name: "Internal meetings", goals: "What are we working on, what's blocked?" })).body.id;
});

describe("speakers import: one named track per person", () => {
  test("three tracks, one late and one silent: transcribed without diarization, labelled, merged by time", async () => {
    diarizeCalls.length = 0;
    const form = new FormData();
    form.append("campaign_id", campaignId);
    form.append("title", "Weekly sync");
    form.append("interviewer", "Alice Smith");
    form.append("a", ogg("alice speaking", "alice.ogg"));
    form.append("b", ogg("bob speaking", "bob.webm"));
    form.append("c", ogg("silence", "carol.ogg"));
    form.append(
      "speakers",
      JSON.stringify([
        { file: "a", name: "Alice Smith" },
        { file: "b", name: "Bob", offset: 2.5 },
        { file: "c", name: "Carol", offset: 0 },
      ]),
    );
    const r = await call("POST", "/calls/import", integration, form);
    expect(r.status).toBe(201);
    expect(r.body.input).toBe("speakers");
    expect(r.body.status).toBe("transcribing");

    await runPending(ctx);
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(diarizeCalls).toEqual([false, false, false]);
    expect(c.media.map((m: Record<string, unknown>) => [m.track, m.speaker, m.offset_s, m.bytes])).toEqual([
      ["s01", "Alice Smith", 0, 14],
      ["s02", "Bob", 2.5, 12],
      ["s03", "Carol", 0, 7],
    ]);
    expect(c.duration_s).toBe(11.5); // Bob's last segment ends at 9 s into his track, which starts 2.5 s in
    expect(c.user_speaker).toBe("Alice Smith"); // the interviewer names a track: our side

    const tr = (await call("GET", `/calls/${r.body.id}/transcript`, integration)).body.segments;
    expect(tr.map((s: { start: number; end: number; speaker: string; text: string }) => [s.start, s.end, s.speaker, s.text])).toEqual([
      [0, 5, "Alice Smith", "fake transcript: alice speaking"],
      [2.5, 7.5, "Bob", "fake transcript: bob speaking"],
      [6, 9, "Alice Smith", "we render video on GPUs and it hurts"],
      [8.5, 11.5, "Bob", "we render video on GPUs and it hurts"],
    ]);

    const prompt: string = c.summary.data.summary_markdown;
    expect(prompt).toContain("Each speaker label is a named participant");
    expect(prompt).toContain("don't assume there is an interviewee");
    expect(prompt).toContain("- Bob (joined at 00:02)");
    expect(prompt).toContain("- Carol\n");
    expect(prompt).toContain('Alice Smith is our side. Put "Alice Smith" in user_speaker.');
    expect(prompt).toContain("[00:02] Bob: fake transcript: bob speaking");

    const media = await app(new Request(`http://x/calls/${r.body.id}/media/s02`, { headers: { Authorization: `Bearer ${integration}` } }));
    expect(await media.text()).toBe("bob speaking");

    // MCP transcript tool names the participants
    const res = await app(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${integration}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "transcript", arguments: { call_id: r.body.id } } }),
      }),
    );
    const text: string = (await res.json()).result.content[0].text;
    expect(text).toContain("Weekly sync");
    expect(text).toContain("named participants");
    expect(text).toContain("Alice Smith = our side: Alice Smith, Bob, Carol");
    expect(text).toContain("Bob: fake transcript: bob speaking");

    // search finds per-speaker lines; rerun transcribe gives the same transcript
    const hits = (await call("GET", `/search?q=bob speaking`, integration)).body;
    expect(hits[0].hits[0].speaker).toBe("Bob");
    expect((await call("POST", `/calls/${r.body.id}/rerun`, integration, { step: "transcribe" })).status).toBe(200);
    await runPending(ctx);
    expect((await call("GET", `/calls/${r.body.id}/transcript`, integration)).body.segments.length).toBe(4);

    // delete removes every track's media
    const keys = ctx.db.query<{ storage_key: string }, [string]>("SELECT storage_key FROM media WHERE call_id = ?").all(r.body.id);
    expect(keys.length).toBe(3);
    expect((await call("DELETE", `/calls/${r.body.id}`, integration)).status).toBe(200);
    for (const k of keys) await expect(ctx.storage.get(k.storage_key)).rejects.toThrow();
  });

  test("interviewer not among the speakers: user_speaker stays empty, no interviewee assumed", async () => {
    const r = await call("POST", "/calls/import", integration, speakersForm([{ file: "a", name: "Dana" }, { file: "b", name: "Eve" }], undefined, { interviewer: "Someone Else" }));
    expect(r.status).toBe(201);
    await runPending(ctx);
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(c.user_speaker).toBe("");
    expect(c.summary.data.summary_markdown).toContain("Leave user_speaker empty.");
  });

  test("every track silent fails the call, once", async () => {
    const r = await call("POST", "/calls/import", integration, speakersForm([{ file: "a", name: "Alice" }, { file: "b", name: "Bob" }], { a: ogg("silence"), b: ogg("silence") }));
    expect(r.status).toBe(201);
    await runPending(ctx);
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("failed");
    expect(c.error).toBe("transcribe: transcription found no speech in any track (are the recordings silent?)");
    const jobs = ctx.db.query<{ attempts: number }, [string]>("SELECT attempts FROM jobs WHERE call_id = ?").all(r.body.id);
    expect(jobs).toEqual([{ attempts: 1 }]);
  });

  test("one person in several files: every track carries the name, lines merge by time, the person is listed once", async () => {
    const form = speakersForm(
      [
        { file: "a", name: "Alice Smith" },
        { file: "b", name: "Bob", offset: 1 },
        { file: "c", name: "Alice Smith", offset: 30 }, // rejoined
      ],
      undefined,
      { interviewer: "Alice Smith", campaign_id: campaignId },
    );
    const r = await call("POST", "/calls/import", integration, form);
    expect(r.status).toBe(201);
    await runPending(ctx);
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(c.media.map((m: Record<string, unknown>) => [m.track, m.speaker, m.offset_s])).toEqual([
      ["s01", "Alice Smith", 0],
      ["s02", "Bob", 1],
      ["s03", "Alice Smith", 30],
    ]);
    expect(c.user_speaker).toBe("Alice Smith");
    const tr = (await call("GET", `/calls/${r.body.id}/transcript`, integration)).body.segments;
    expect(tr.map((s: { start: number; speaker: string; text: string }) => [s.start, s.speaker, s.text])).toEqual([
      [0, "Alice Smith", "fake transcript: audio of a"],
      [1, "Bob", "fake transcript: audio of b"],
      [6, "Alice Smith", "we render video on GPUs and it hurts"],
      [7, "Bob", "we render video on GPUs and it hurts"],
      [30, "Alice Smith", "fake transcript: audio of c"],
      [36, "Alice Smith", "we render video on GPUs and it hurts"],
    ]);
    const prompt: string = c.summary.data.summary_markdown;
    expect(prompt).toContain("Participants:\n- Alice Smith\n- Bob (joined at 00:01)\n\n");
  });

  test("validation errors", async () => {
    const err = async (form: FormData) => {
      const r = await call("POST", "/calls/import", integration, form);
      expect(r.status).toBe(400);
      return r.body.error as string;
    };
    expect(await err(speakersForm("not json", {}))).toContain("JSON array");
    expect(await err(speakersForm({ file: "a", name: "A" }, { a: ogg("x") }))).toContain("JSON array");
    expect(await err(speakersForm([], {}))).toBe("speakers needs at least one track");
    const many = Array.from({ length: 51 }, (_, i) => ({ file: `f${i}`, name: `P${i}` }));
    expect(await err(speakersForm(many))).toBe("speakers allows at most 50 tracks");
    expect(await err(speakersForm([{ file: "a", name: "  " }]))).toBe("speakers[0].name is required");
    expect(await err(speakersForm([{ file: "a" }]))).toBe("speakers[0].name is required");
    expect(await err(speakersForm([{ file: "a", name: "A", offset: -1 }]))).toBe("speakers[0].offset must be a number of seconds, 0 or more");
    expect(await err(speakersForm([{ file: "a", name: "A", offset: "5" }]))).toBe("speakers[0].offset must be a number of seconds, 0 or more");
    expect(await err(speakersForm([{ file: "z", name: "A" }], { a: ogg("x") }))).toBe('speakers[0].file: no file part named "z"');
    expect(await err(speakersForm([{ file: "a", name: "A" }, { file: "a", name: "B" }], { a: ogg("x") }))).toContain("already used");
    expect(await err(speakersForm([{ file: "a", name: "A" }], { a: ogg("x"), b: ogg("y") }))).toBe("file parts not listed in speakers: b");
    expect(await err(speakersForm([{ file: "a", name: "A" }], undefined, { transcript: "A: hi" }))).toBe("send speakers or a transcript, not both");
    const twice = speakersForm([{ file: "a", name: "A" }]);
    twice.append("a", ogg("again"));
    expect(await err(twice)).toBe('file part "a" is sent more than once');
    // nothing was created by the rejected requests
    const failed = ctx.db.query("SELECT COUNT(*) AS n FROM calls WHERE input = 'speakers'").get() as { n: number };
    expect(failed.n).toBe(3); // the three still-existing calls from the tests above
  });

  test("the other inputs still work: them + me, and speakers can't be uploaded in chunks", async () => {
    const form = new FormData();
    form.append("them", ogg("their side"));
    form.append("me", ogg("our side"));
    const r = await call("POST", "/calls/import", integration, form);
    expect(r.body.input).toBe("tracks");
    await runPending(ctx);
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(c.media.map((m: Record<string, unknown>) => [m.track, m.speaker, m.offset_s])).toEqual([["me", "", 0], ["them", "", 0]]);
    const tr = (await call("GET", `/calls/${r.body.id}/transcript`, integration)).body.segments;
    expect(tr.map((s: { speaker: string }) => s.speaker)).toEqual(["me", "them 1", "me", "them 2"]);
    expect((await call("POST", "/calls", integration, { input: "speakers" })).status).toBe(400);
  });
});

test("an existing database gets the new media columns, keeping its rows", () => {
  const path = `${process.env.DATA_DIR}/old.db`;
  const { Database } = require("bun:sqlite");
  const old = new Database(path, { create: true });
  old.exec(`CREATE TABLE media (call_id TEXT NOT NULL, track TEXT NOT NULL, storage_key TEXT NOT NULL DEFAULT '',
    content_type TEXT NOT NULL DEFAULT '', bytes INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (call_id, track))`);
  old.exec("INSERT INTO media (call_id, track, complete) VALUES ('call_old', 'them', 1)");
  old.close();
  const db = openDb(path);
  expect(db.query("SELECT track, speaker, offset_s FROM media").all()).toEqual([{ track: "them", speaker: "", offset_s: 0 }]);
  openDb(path).close(); // opening again is a no-op
  db.close();
});
