import { beforeAll, describe, expect, test } from "bun:test";
import { makeApp, parseTranscript } from "../src/api";
import { createKey } from "../src/auth";
import { openDb } from "../src/db";
import { runPending, type Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber } from "../src/providers/transcribe";
import { makeStorage } from "../src/storage";

const ctx: Ctx = {
  db: openDb(":memory:"),
  storage: makeStorage(),
  transcriber: makeTranscriber("fake"),
  summarizer: makeSummarizer("fake"),
};
const app = makeApp(ctx);
let admin = "";
let integration = "";
let recorder = "";
let otherRecorder = "";

async function call(method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${key}`, ...headers } };
  if (body instanceof FormData || body instanceof Uint8Array) init.body = body as BodyInit;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
  }
  const res = await app(new Request(`http://x${path}`, init));
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, body: ct.includes("json") ? await res.json() : await res.text() };
}

let projectId = "";
let campaignId = "";
let otherCampaignId = "";

beforeAll(async () => {
  admin = createKey(ctx.db, "admin", "admin").secret;
  integration = (await call("POST", "/keys", admin, { name: "gtm", scope: "integration" })).body.secret;
  recorder = (await call("POST", "/keys", admin, { name: "Sam", scope: "recorder" })).body.secret;
  otherRecorder = (await call("POST", "/keys", admin, { name: "Saurabh", scope: "recorder" })).body.secret;
  projectId = (await call("POST", "/projects", integration, { name: "WebCodecs Cloud", context: "GPU rendering of browser video on Mac minis." })).body.id;
  campaignId = (
    await call("POST", "/campaigns", integration, {
      project_id: projectId,
      name: "Customer discovery",
      goals: "Do teams render browser video server-side with a GPU need?",
      success_test: "≥4 of 10 teams fit",
    })
  ).body.id;
  const p2 = (await call("POST", "/projects", integration, { name: "Podcast app" })).body.id;
  otherCampaignId = (await call("POST", "/campaigns", integration, { project_id: p2, name: "White-label B2B", goals: "Do agencies want white-label editing?" })).body.id;
});

describe("auth", () => {
  test("no key / bad key", async () => {
    expect((await call("GET", "/projects", "")).status).toBe(401);
    expect((await call("GET", "/projects", "cn_nope")).status).toBe(401);
    expect((await app(new Request("http://x/health"))).status).toBe(200);
  });
  test("scopes", async () => {
    expect((await call("GET", "/keys", integration)).status).toBe(403);
    expect((await call("POST", "/projects", recorder, { name: "x" })).status).toBe(403);
    expect((await call("GET", "/campaigns", recorder)).status).toBe(200);
    expect((await call("GET", "/search?q=gpu", recorder)).status).toBe(403);
  });
  test("revoked key stops working", async () => {
    const k = (await call("POST", "/keys", admin, { name: "tmp", scope: "integration" })).body;
    expect((await call("GET", "/projects", k.secret)).status).toBe(200);
    expect((await call("DELETE", `/keys/${k.id}`, admin)).status).toBe(200);
    expect((await call("GET", "/projects", k.secret)).status).toBe(401);
  });
  test("/api prefix works too", async () => {
    expect((await call("GET", "/api/projects", integration)).status).toBe(200);
  });
});

describe("extension flow: chunked two-track upload", () => {
  test("upload, complete, transcribe, summarize", async () => {
    const c = await call("POST", "/calls", recorder, { campaign_id: campaignId, interviewee: "Ada", input: "tracks" });
    expect(c.status).toBe(201);
    expect(c.body.interviewer).toBe("Sam");
    const id = c.body.id;
    const enc = (s: string) => new TextEncoder().encode(s);
    // out of order and a retried chunk
    expect((await call("PUT", `/calls/${id}/media/them/chunks/1`, recorder, enc("world"), { "Content-Type": "audio/webm" })).status).toBe(200);
    expect((await call("POST", `/calls/${id}/complete`, recorder)).status).toBe(409); // chunk 0 missing
    await call("PUT", `/calls/${id}/media/them/chunks/0`, recorder, enc("hello "), { "Content-Type": "audio/webm" });
    await call("PUT", `/calls/${id}/media/them/chunks/0`, recorder, enc("hello "), { "Content-Type": "audio/webm" });
    await call("PUT", `/calls/${id}/media/me/chunks/0`, recorder, enc("me track"), { "Content-Type": "audio/webm" });
    expect((await call("PUT", `/calls/${id}/media/mixed/chunks/0`, recorder, enc("x"))).status).toBe(400);
    expect((await call("GET", `/calls/${id}/media/them/chunks`, recorder)).body.received).toEqual([0, 1]);

    const done = await call("POST", `/calls/${id}/complete`, recorder);
    expect(done.body.status).toBe("transcribing");
    // the other recorder can't see it
    expect((await call("GET", `/calls/${id}`, otherRecorder)).status).toBe(404);

    await runPending(ctx);
    const full = await call("GET", `/calls/${id}`, integration);
    expect(full.body.status).toBe("done");
    expect(full.body.media.map((m: { track: string; bytes: number }) => [m.track, m.bytes])).toEqual([["me", 8], ["them", 11]]);
    expect(full.body.summary.data.one_line).toBe("Fake summary.");
    const prompt: string = full.body.summary.data.summary_markdown;
    expect(prompt).toContain("GPU rendering of browser video on Mac minis.");
    expect(prompt).toContain("≥4 of 10 teams fit");
    expect(prompt).toContain('Speaker "me" is the interviewer');
    expect(prompt).toContain("fake transcript: hello world"); // chunks concatenated in order

    const media = await app(new Request(`http://x/calls/${id}/media/them`, { headers: { Authorization: `Bearer ${integration}` } }));
    expect(await media.text()).toBe("hello world");

    const tr = await call("GET", `/calls/${id}/transcript`, recorder);
    expect(tr.body.segments.map((s: { speaker: string }) => s.speaker)).toEqual(["me", "them 1", "me", "them 2"]);
    const text = await call("GET", `/calls/${id}/transcript?format=text&q=GPUs&context=0`, integration);
    expect(text.body).toBe("[00:06] me: we render video on GPUs and it hurts\n[00:06] them 2: we render video on GPUs and it hurts");

    const list = await call("GET", `/calls?campaign=${campaignId}`, integration);
    expect(list.body.length).toBe(1);
    expect(list.body[0].verdict).toBe("fits");
    expect((await call("GET", `/campaigns/${campaignId}`, integration)).body.call_count).toBe(1);
  });
});

describe("imports", () => {
  test("transcript import, untagged → suggested campaign, retag re-summarizes", async () => {
    const r = await call("POST", "/calls/import", integration, {
      title: "Acme call",
      occurred_at: "2026-11-17",
      transcript: "[00:01] Sam: How do you render today?\n[00:05] Jo: Headless Chrome on Linux, it's slow\nand flaky.\nSam: Thanks",
    });
    expect(r.status).toBe(201);
    expect(r.body.input).toBe("transcript");
    await runPending(ctx);
    let c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(c.suggested_campaign_id).toBe(campaignId); // fake model picks the first listed active campaign
    expect(c.campaign_id).toBe(null);
    expect(c.interviewee).toBe("Ada"); // filled from the summary
    expect(c.summary.data.summary_markdown).toContain("This call has no campaign yet");

    const tr = (await call("GET", `/calls/${r.body.id}/transcript`, integration)).body.segments;
    expect(tr[1]).toMatchObject({ start: 5, speaker: "Jo", text: "Headless Chrome on Linux, it's slow and flaky." });

    await call("PATCH", `/calls/${r.body.id}`, integration, { campaign_id: otherCampaignId });
    await runPending(ctx);
    c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.campaign.name).toBe("White-label B2B");
    expect(c.summary.version).toBe(2);
    expect(c.summary.data.summary_markdown).toContain("Do agencies want white-label editing?");
  });

  test("mixed file import is diarized; interviewer speaker guessed", async () => {
    const form = new FormData();
    form.append("campaign_id", campaignId);
    form.append("file", new File(["old recording"], "call.m4a", { type: "audio/mp4" }));
    const r = await call("POST", "/calls/import", integration, form);
    expect(r.status).toBe(201);
    expect(r.body.input).toBe("mixed");
    await runPending(ctx);
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("done");
    expect(c.user_speaker).toBe("1");
    expect(c.media[0]).toMatchObject({ track: "mixed", complete: 1 });
  });

  test("bad imports", async () => {
    expect((await call("POST", "/calls/import", integration, { title: "x" })).status).toBe(400);
    expect((await call("POST", "/calls/import", integration, { transcript: "hi", campaign_id: "cmp_nope" })).status).toBe(400);
  });
});

describe("search, notes, rerun, delete", () => {
  test("search finds transcript text across calls", async () => {
    const r = await call("GET", "/search?q=headless chrome", integration);
    expect(r.body.length).toBe(1);
    expect(r.body[0].hits[0].snippet).toContain("«Headless»");
    expect((await call("GET", `/search?q=headless&campaign=${campaignId}`, integration)).body.length).toBe(0);
    expect((await call("GET", `/search?q=")(*`, integration)).status).toBe(200); // junk doesn't break FTS
  });

  test("notes go into the next summary", async () => {
    const id = (await call("GET", `/calls?campaign=${campaignId}`, integration)).body.at(-1).id;
    expect((await call("POST", `/calls/${id}/notes`, integration, { text: "They said budget is $2k/month" })).status).toBe(201);
    expect((await call("POST", `/calls/${id}/rerun`, recorder, { step: "summarize" })).status).toBe(403);
    await call("POST", `/calls/${id}/rerun`, integration, { step: "summarize" });
    await runPending(ctx);
    const s = (await call("GET", `/calls/${id}/summary`, integration)).body;
    expect(s.data.summary_markdown).toContain("Note (gtm): They said budget is $2k/month");
  });

  test("failures are retried, then the call is marked failed", async () => {
    const broken: Ctx = { ...ctx, summarizer: { model: "x", summarize: async () => { throw new Error("boom"); } } };
    const r = await call("POST", "/calls/import", integration, { transcript: "A: hi", campaign_id: campaignId });
    for (let i = 0; i < 3; i++) {
      ctx.db.query("UPDATE jobs SET run_after = '2000-01-01' WHERE status = 'queued'").run();
      await runPending(broken);
    }
    const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
    expect(c.status).toBe("failed");
    expect(c.error).toBe("summarize: boom");
  });

  test("delete removes the call and its media", async () => {
    const own = (await call("GET", "/calls", recorder)).body;
    expect(own.length).toBe(1);
    expect((await call("DELETE", `/calls/${own[0].id}`, otherRecorder)).status).toBe(404);
    expect((await call("DELETE", `/calls/${own[0].id}`, recorder)).status).toBe(200);
    expect((await call("GET", `/calls/${own[0].id}`, integration)).status).toBe(404);
    expect((await call("GET", "/search?q=world", integration)).body.length).toBe(0);
  });
});

test("parseTranscript formats", () => {
  expect(parseTranscript("1:02:03 Ana: hola\nplain line\n\nBob: yes")).toEqual([
    { start: 3723, end: null, speaker: "Ana", text: "hola plain line" },
    { start: null, end: null, speaker: "Bob", text: "yes" },
  ]);
});

describe("mcp", () => {
  const rpc = async (key: string, method: string, params?: unknown, id: number | null = 1) => {
    const res = await app(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify(id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }),
      }),
    );
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  const tool = async (name: string, args: unknown = {}) => {
    const r = await rpc(integration, "tools/call", { name, arguments: args });
    return { text: r.body.result.content[0].text as string, isError: !!r.body.result.isError };
  };

  test("handshake, auth, tools/list", async () => {
    expect((await rpc("", "initialize")).status).toBe(401);
    expect((await rpc(recorder, "initialize")).status).toBe(403);
    const init = await rpc(integration, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    expect(init.body.result.instructions).toContain("campaign_summaries");
    expect((await rpc(integration, "notifications/initialized", undefined, null)).status).toBe(202);
    const names = (await rpc(integration, "tools/list")).body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(["campaigns", "calls", "call_summary", "campaign_summaries", "transcript", "search", "add_note"]);
    expect((await rpc(integration, "nope")).body.error.code).toBe(-32601);
  });

  test("tools return readable text", async () => {
    const camps = await tool("campaigns");
    expect(camps.text).toContain(`## Customer discovery (campaign_id ${campaignId})`);
    expect(camps.text).toContain("≥4 of 10 teams fit");

    const calls = await tool("calls", { campaign_id: campaignId });
    const callId = /call_id (call_\S+)\n  Fake summary/.exec(calls.text)![1];
    expect(calls.text).toContain("Fake summary.");

    const one = await tool("call_summary", { call_id: callId });
    expect(one.text).toContain("**Success test:** fits");
    expect(one.text).toContain('- "it hurts" (them, 0:06)');

    const all = await tool("campaign_summaries", { campaign_id: campaignId });
    expect(all.text).toContain("## Verdicts so far");
    expect(all.text).not.toContain("## System"); // brief by default: no written summaries
    expect((await tool("campaign_summaries", { campaign_id: campaignId, detail: "full" })).text).toContain("## System");

    const tr = await tool("transcript", { call_id: callId, query: "GPUs", context: 0 });
    expect(tr.text).toContain("GPUs");

    expect((await tool("search", { text: "GPUs" })).text).toContain(callId);
    expect((await tool("add_note", { call_id: callId, text: "hello" })).text).toContain("Note added");
    expect((await tool("call_summary", { call_id: callId })).text).toContain("Note (gtm");

    const missing = await tool("call_summary", { call_id: "call_nope" });
    expect(missing).toEqual({ text: "call not found", isError: true });
    expect((await tool("transcript", {})).isError).toBe(true);
  });
});

test("silent audio fails once, with a clear error", async () => {
  const silent: Ctx = { ...ctx, transcriber: { name: "silent", transcribe: async () => ({ segments: [], language: "" }) } };
  const form = new FormData();
  form.append("file", new File(["\0\0\0"], "silent.m4a", { type: "audio/mp4" }));
  const r = await call("POST", "/calls/import", integration, form);
  await runPending(silent);
  const c = (await call("GET", `/calls/${r.body.id}`, integration)).body;
  expect(c.status).toBe("failed");
  expect(c.error).toBe("transcribe: transcription found no speech (is the recording silent?)");
  const jobs = ctx.db.query<{ attempts: number }, [string]>("SELECT attempts FROM jobs WHERE call_id = ?").all(r.body.id);
  expect(jobs).toEqual([{ attempts: 1 }]);
});

describe("members and invites", () => {
  const post = (path: string, body?: unknown) =>
    app(new Request(`http://x${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));

  test("invite → peek → accept once → member key", async () => {
    expect((await call("POST", "/invites", integration, { name: "Alice" })).status).toBe(403);
    const inv = (await call("POST", "/invites", admin, { name: "Alice" })).body;
    expect(inv.scope).toBe("member");
    const token = inv.url.split("/join/")[1];
    const peek = await post(`/invites/${token}/peek`);
    expect(await peek.json()).toMatchObject({ name: "Alice", scope: "member", org: "callnotes" });
    const acc = await post(`/invites/${token}/accept`);
    expect(acc.status).toBe(201);
    const got = await acc.json();
    expect(got).toMatchObject({ name: "Alice", scope: "member" });
    expect((await post(`/invites/${token}/accept`)).status).toBe(404); // single use
    expect((await call("GET", "/me", got.key)).body.name).toBe("Alice");
    expect((await call("GET", "/invites", admin)).body[0].accepted_at).toBeTruthy();
  });

  test("members read everything, edit campaigns, change only their own calls", async () => {
    const inv = (await call("POST", "/invites", admin, { name: "Bob", scope: "member" })).body;
    const key = (await (await post(`/invites/${inv.url.split("/join/")[1]}/accept`)).json()).key;
    const all = (await call("GET", "/calls", key)).body;
    expect(all.length).toBeGreaterThan(1); // sees calls others made
    expect((await call("GET", "/search?q=GPUs", key)).status).toBe(200);
    expect((await call("PATCH", `/campaigns/${campaignId}`, key, { goals: "Do teams render browser video server-side with a GPU need?" })).status).toBe(200);
    const other = all[0].id;
    expect((await call("PATCH", `/calls/${other}`, key, { title: "x" })).status).toBe(403);
    expect((await call("POST", `/calls/${other}/notes`, key, { text: "member note" })).status).toBe(201);
    const mine = (await call("POST", "/calls/import", key, { transcript: "A: hi" })).body.id;
    expect((await call("PATCH", `/calls/${mine}`, key, { title: "mine" })).status).toBe(200);
    expect((await call("DELETE", `/calls/${mine}`, key)).status).toBe(200);
    expect((await call("GET", "/keys", key)).status).toBe(403);
  });

  test("info and dashboard are public; expired or bad invites fail", async () => {
    const info = await (await app(new Request("http://x/info"))).json();
    expect(info).toMatchObject({ org: "callnotes", version: expect.any(String) });
    expect(info.extension_version).toMatch(/^\d+\.\d+/);
    const page = await app(new Request("http://x/join/whatever"));
    expect(page.headers.get("content-type")).toContain("text/html");
    expect((await app(new Request("http://x/static/../src/config.ts"))).status).not.toBe(200);
    expect((await post("/invites/nope/accept")).status).toBe(404);
  });

  test("extension zip is served", async () => {
    const res = await app(new Request("http://x/extension.zip"));
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]); // "PK"
  });
});
