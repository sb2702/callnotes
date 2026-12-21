import { beforeAll, describe, expect, test } from "bun:test";
import { makeApp } from "../src/api";
import { createKey } from "../src/auth";
import { openDb } from "../src/db";
import { runPending, type Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber } from "../src/providers/transcribe";
import { makeStorage, withRetry, type Storage } from "../src/storage";

// Local storage with a switch to make deletes fail, as a dropped S3 connection would.
const local = makeStorage();
let failDel: (key: string) => boolean = () => false;
const storage: Storage = {
  put: (k, d, t) => local.put(k, d, t),
  get: (k) => local.get(k),
  del: async (k) => {
    if (failDel(k)) throw Object.assign(new Error("connection closed"), { code: "ConnectionClosed" });
    return local.del(k);
  },
};
const ctx: Ctx = { db: openDb(":memory:"), storage, transcriber: makeTranscriber("fake"), summarizer: makeSummarizer("fake") };
const app = makeApp(ctx);
let integration = "";
let recorder = "";
let campaignId = "";

async function call(method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${key}`, ...headers } };
  if (body instanceof Uint8Array) init.body = body as BodyInit;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
  }
  const res = await app(new Request(`http://x${path}`, init));
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, body: ct.includes("json") ? await res.json() : await res.text() };
}

const enc = (s: string) => new TextEncoder().encode(s);
const chunkKey = (id: string, track: string, n: number) => `calls/${id}/chunks/${track}/${String(n).padStart(6, "0")}`;
const chunkRows = (id: string) =>
  ctx.db.query<{ track: string; n: number }, [string]>("SELECT track, n FROM media_chunks WHERE call_id = ? ORDER BY track, n").all(id);

/** A two-track call with every chunk uploaded. */
async function uploaded(chunks: Record<string, string[]>) {
  const id = (await call("POST", "/calls", recorder, { campaign_id: campaignId, interviewee: "Ada", input: "tracks" })).body.id;
  for (const [track, parts] of Object.entries(chunks))
    for (const [n, s] of parts.entries())
      expect((await call("PUT", `/calls/${id}/media/${track}/chunks/${n}`, recorder, enc(s), { "Content-Type": "audio/webm" })).status).toBe(200);
  return id;
}

async function media(id: string, track: string) {
  return (await app(new Request(`http://x/calls/${id}/media/${track}`, { headers: { Authorization: `Bearer ${integration}` } }))).text();
}

beforeAll(async () => {
  const admin = createKey(ctx.db, "admin", "admin").secret;
  integration = (await call("POST", "/keys", admin, { name: "gtm", scope: "integration" })).body.secret;
  recorder = (await call("POST", "/keys", admin, { name: "Sam", scope: "recorder" })).body.secret;
  const projectId = (await call("POST", "/projects", integration, { name: "Test project" })).body.id;
  campaignId = (await call("POST", "/campaigns", integration, { project_id: projectId, name: "Discovery", goals: "Learn things." })).body.id;
});

describe("POST /complete after a partial failure", () => {
  test("a track assembled before chunk cleanup failed is skipped; the other is assembled", async () => {
    const id = await uploaded({ me: ["me ", "track ", "here"], them: ["hello ", "world"] });
    // The stuck state: `me` was assembled and marked complete, then cleanup died after deleting its first chunks,
    // leaving every chunk row. `them` was never reached.
    await local.put(`calls/${id}/me.webm`, enc("me track here"), "audio/webm");
    ctx.db.query("UPDATE media SET storage_key = ?, bytes = 13, complete = 1 WHERE call_id = ? AND track = 'me'").run(`calls/${id}/me.webm`, id);
    await local.del(chunkKey(id, "me", 0));
    await local.del(chunkKey(id, "me", 1));
    expect(chunkRows(id).length).toBe(5);

    const done = await call("POST", `/calls/${id}/complete`, recorder);
    expect(done.status).toBe(200);
    expect(done.body.status).toBe("transcribing");
    expect(chunkRows(id)).toEqual([]);
    expect(await media(id, "me")).toBe("me track here");
    expect(await media(id, "them")).toBe("hello world");

    await runPending(ctx);
    const full = await call("GET", `/calls/${id}`, integration);
    expect(full.body.status).toBe("done");
    expect(full.body.media.map((m: { track: string; bytes: number }) => [m.track, m.bytes])).toEqual([["me", 13], ["them", 11]]);
  });

  test("a chunk that fails to delete doesn't fail the call; it keeps its row", async () => {
    const id = await uploaded({ me: ["me"], them: ["hello ", "world"] });
    failDel = (k) => k === chunkKey(id, "them", 0);
    try {
      const done = await call("POST", `/calls/${id}/complete`, recorder);
      expect(done.status).toBe(200);
      expect(done.body.status).toBe("transcribing");
    } finally {
      failDel = () => false;
    }
    expect(chunkRows(id)).toEqual([{ track: "them", n: 0 }]);
    expect(await media(id, "them")).toBe("hello world");
    const again = await call("POST", `/calls/${id}/complete`, recorder);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("call is transcribing, not uploading");
  });

  test("a missing chunk on a track not yet assembled is still a 409", async () => {
    const id = await uploaded({ me: ["me"] });
    await call("PUT", `/calls/${id}/media/them/chunks/1`, recorder, enc("world"), { "Content-Type": "audio/webm" });
    const r = await call("POST", `/calls/${id}/complete`, recorder);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("track them is missing chunks 0");
  });
});

describe("storage retry", () => {
  const err = (code: string) => Object.assign(new Error(code), { code });

  test("transient errors are retried", async () => {
    let tries = 0;
    const out = await withRetry(async () => {
      if (++tries < 3) throw err("ConnectionClosed");
      return "ok";
    }, [1, 1, 1]);
    expect(out).toBe("ok");
    expect(tries).toBe(3);
  });

  test("gives up after the last delay", async () => {
    let tries = 0;
    const p = withRetry(async () => {
      tries++;
      throw err("ConnectionClosed");
    }, [1, 1]);
    await expect(p).rejects.toThrow("ConnectionClosed");
    expect(tries).toBe(3);
  });

  test("NoSuchKey and auth errors are not retried", async () => {
    for (const code of ["NoSuchKey", "AccessDenied"]) {
      let tries = 0;
      const p = withRetry(async () => {
        tries++;
        throw err(code);
      }, [1, 1]);
      await expect(p).rejects.toThrow(code);
      expect(tries).toBe(1);
    }
  });
});
