// Manual check against the real model: bun test/live-summary.ts (needs ANTHROPIC_API_KEY). Not part of `bun test`.
import { openDb, newId, now } from "../src/db";
import { saveSegments, summarizeCall, getCall, type Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber } from "../src/providers/transcribe";
import { makeStorage } from "../src/storage";
import { parseTranscript } from "../src/api";

const db = openDb(":memory:");
const ctx: Ctx = { db, storage: makeStorage(), transcriber: makeTranscriber("fake"), summarizer: makeSummarizer("anthropic") };
const t = now();
db.query("INSERT INTO projects VALUES ('prj_1', 'WebCodecs Cloud', 'GPU rendering of browser video (WebCodecs/WebGPU) on Mac minis over CDP, billed per second. Teams point Puppeteer/Playwright/Remotion at our endpoint.', ?, ?)").run(t, t);
db.query("INSERT INTO campaigns VALUES ('cmp_1', 'prj_1', 'Customer discovery', 'Do teams render browser video server-side? Do they need a real GPU? How painful is it today, what do they use, would they try an alternative and pay?', '', 'Fits if: renders server-side, needs a GPU, real pain, would try an alternative.', 'active', ?, ?)").run(t, t);
const id = newId("call");
db.query("INSERT INTO calls (id, campaign_id, occurred_at, source, input, status, created_by_key, created_at, updated_at, interviewer) VALUES (?, 'cmp_1', '2026-12-01', 'test', 'transcript', 'summarizing', 'k', ?, ?, 'Sam')").run(id, t, t);
saveSegments(db, id, parseTranscript(`[00:01] Sam: Thanks for joining. How do you render videos today?
[00:06] Priya: We run Remotion on Lambda, but our 3D scenes use three.js and Lambda has no GPU, so they take forever.
[00:15] Sam: How long?
[00:17] Priya: A 60 second clip takes about 9 minutes. Customers complain. We tried a g4dn instance with headless Chrome and it kept falling back to SwiftShader.
[00:30] Sam: Would you try a hosted option?
[00:33] Priya: If it just takes our Playwright script, yes. We'd pay maybe 200 a month to start. Send me the docs.`));
await summarizeCall(ctx, id);
const s = db.query<{ model: string; data: string }, [string]>("SELECT model, data FROM summaries WHERE call_id = ?").get(id)!;
console.log("model:", s.model, "· call:", getCall(db, id)!.status, getCall(db, id)!.interviewee, getCall(db, id)!.company);
console.log(JSON.stringify(JSON.parse(s.data), null, 2));
