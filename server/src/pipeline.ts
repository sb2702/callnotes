// Call processing: transcribe → summarize, run by a small SQLite-backed job queue.
import type { Database } from "bun:sqlite";
import { config } from "./config";
import { now } from "./db";
import type { Summarizer, Summary } from "./providers/llm";
import type { Segment, Transcriber } from "./providers/transcribe";
import type { Storage } from "./storage";

export interface Ctx {
  db: Database;
  storage: Storage;
  transcriber: Transcriber;
  summarizer: Summarizer;
}

export interface CallRow {
  id: string;
  campaign_id: string | null;
  suggested_campaign_id: string | null;
  title: string;
  interviewee: string;
  company: string;
  interviewer: string;
  occurred_at: string;
  source: string;
  input: "tracks" | "mixed" | "transcript";
  notes: string;
  status: string;
  error: string;
  user_speaker: string;
  language: string;
  duration_s: number | null;
  created_by_key: string;
  created_at: string;
  updated_at: string;
}

export const getCall = (db: Database, id: string) =>
  db.query<CallRow, [string]>("SELECT * FROM calls WHERE id = ?").get(id);

export function setStatus(db: Database, callId: string, status: string, error = "") {
  db.query("UPDATE calls SET status = ?, error = ?, updated_at = ? WHERE id = ?").run(status, error, now(), callId);
}

export function saveSegments(db: Database, callId: string, segments: Segment[]) {
  db.transaction(() => {
    db.query("DELETE FROM segments WHERE call_id = ?").run(callId);
    db.query("DELETE FROM segments_fts WHERE call_id = ?").run(callId);
    const ins = db.query("INSERT INTO segments (call_id, idx, start, end, speaker, text) VALUES (?, ?, ?, ?, ?, ?)");
    const fts = db.query("INSERT INTO segments_fts (text, call_id, idx) VALUES (?, ?, ?)");
    segments.forEach((s, i) => {
      ins.run(callId, i, s.start, s.end, s.speaker, s.text);
      fts.run(s.text, callId, i);
    });
  })();
}

export const getSegments = (db: Database, callId: string) =>
  db
    .query<Segment & { idx: number }, [string]>(
      "SELECT idx, start, end, speaker, text FROM segments WHERE call_id = ? ORDER BY idx",
    )
    .all(callId);

// ---------- jobs ----------

export function enqueue(db: Database, callId: string, kind: "transcribe" | "summarize") {
  const t = now();
  db.query("INSERT INTO jobs (call_id, kind, run_after, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    callId,
    kind,
    t,
    t,
    t,
  );
}

interface JobRow {
  id: number;
  call_id: string;
  kind: "transcribe" | "summarize";
  attempts: number;
}

const MAX_ATTEMPTS = 3;

/** An error retrying won't fix (e.g. silent audio). */
export class PermanentError extends Error {}

/** Runs one ready job. Returns false when there was none. */
export async function runOne(ctx: Ctx): Promise<boolean> {
  const { db } = ctx;
  const job = db.transaction(() => {
    const j = db
      .query<JobRow, [string]>(
        "SELECT id, call_id, kind, attempts FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY id LIMIT 1",
      )
      .get(now());
    if (j) db.query("UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now(), j.id);
    return j;
  })();
  if (!job) return false;
  try {
    if (job.kind === "transcribe") await transcribeCall(ctx, job.call_id);
    else await summarizeCall(ctx, job.call_id);
    db.query("UPDATE jobs SET status = 'done', error = '', updated_at = ? WHERE id = ?").run(now(), job.id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const attempts = job.attempts + 1;
    if (attempts < MAX_ATTEMPTS && !(e instanceof PermanentError) && getCall(db, job.call_id)) {
      const retryAt = new Date(Date.now() + 30_000 * attempts * attempts).toISOString();
      db.query("UPDATE jobs SET status = 'queued', run_after = ?, error = ?, updated_at = ? WHERE id = ?").run(
        retryAt,
        msg,
        now(),
        job.id,
      );
    } else {
      db.query("UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(msg, now(), job.id);
      if (getCall(db, job.call_id)) {
        setStatus(db, job.call_id, "failed", `${job.kind}: ${msg}`);
        void notify(job.call_id, "failed");
      }
    }
    console.error(`job ${job.id} ${job.kind} ${job.call_id} attempt ${attempts}: ${msg}`);
  }
  return true;
}

export async function runPending(ctx: Ctx) {
  while (await runOne(ctx)) {}
}

export function startWorker(ctx: Ctx) {
  ctx.db.query("UPDATE jobs SET status = 'queued' WHERE status = 'running'").run(); // after a restart
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runPending(ctx);
    } finally {
      busy = false;
    }
  }, config.workerPollMs);
}

async function notify(callId: string, event: "done" | "failed") {
  if (!config.webhookUrl) return;
  try {
    await fetch(config.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: `call.${event}`, call_id: callId }),
    });
  } catch (e) {
    console.error(`webhook failed: ${e}`);
  }
}

// ---------- transcribe ----------

interface MediaRow {
  track: string;
  storage_key: string;
  content_type: string;
}

export async function transcribeCall(ctx: Ctx, callId: string) {
  const { db, storage, transcriber } = ctx;
  const call = getCall(db, callId);
  if (!call) return;
  if (call.input === "transcript") {
    setStatus(db, callId, "summarizing");
    enqueue(db, callId, "summarize");
    return;
  }
  setStatus(db, callId, "transcribing");
  const media = db
    .query<MediaRow, [string]>(
      "SELECT track, storage_key, content_type FROM media WHERE call_id = ? AND complete = 1 ORDER BY track",
    )
    .all(callId);
  if (media.length === 0) throw new Error("no complete media");

  let segments: Segment[] = [];
  let language = "";
  for (const m of media) {
    const audio = await storage.get(m.storage_key);
    // The "them" track can hold several people, so it's diarized; "me" is one person.
    const diarize = m.track !== "me";
    const r = await transcriber.transcribe(audio, m.content_type, { diarize });
    language ||= r.language;
    if (m.track === "mixed") {
      segments.push(...r.segments);
    } else {
      const speakers = new Set(r.segments.map((s) => s.speaker));
      for (const s of r.segments) {
        const label = m.track === "them" && speakers.size > 1 ? `them ${s.speaker}` : m.track;
        segments.push({ ...s, speaker: label });
      }
    }
  }
  if (segments.length === 0) throw new PermanentError("transcription found no speech (is the recording silent?)");
  segments.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  saveSegments(db, callId, segments);
  const duration = segments.reduce((mx, s) => Math.max(mx, s.end ?? 0), 0) || null;
  db.query("UPDATE calls SET language = ?, duration_s = ?, updated_at = ? WHERE id = ?").run(
    language,
    duration,
    now(),
    callId,
  );
  setStatus(db, callId, "summarizing");
  enqueue(db, callId, "summarize");
}

// ---------- summarize ----------

interface CampaignCtx {
  id: string;
  name: string;
  goals: string;
  template: string;
  success_test: string;
  status: string;
  project_name: string;
  project_context: string;
}

const CAMPAIGN_CTX_SQL = `SELECT c.id, c.name, c.goals, c.template, c.success_test, c.status,
  p.name AS project_name, p.context AS project_context
  FROM campaigns c JOIN projects p ON p.id = c.project_id`;

const fmtTime = (s: number | null) => {
  if (s == null) return "--:--";
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

export const SYSTEM_PROMPT = `You summarize recorded customer research calls for the team that runs the research.
They read your summaries instead of re-listening, and use them later to decide what to build, so:
- Stay faithful to the transcript. Don't add facts, numbers or opinions the call doesn't contain; say when something is unclear.
- Use the interviewee's own words for pains and needs. Quotes must be verbatim (keep the original language; add a translation in brackets if it isn't English).
- Judge the call against the campaign's research goals and success test, and say what the call did not answer.
- Transcripts come from speech recognition and can mishear names and technical terms; correct obvious errors silently.
Write the summary in English.`;

export function buildPrompt(db: Database, call: CallRow, segments: Segment[]): string {
  const parts: string[] = [];
  const campaign = call.campaign_id
    ? db.query<CampaignCtx, [string]>(`${CAMPAIGN_CTX_SQL} WHERE c.id = ?`).get(call.campaign_id)
    : null;

  if (campaign) {
    parts.push(`# Project: ${campaign.project_name}\n\n${campaign.project_context || "(no context given)"}`);
    parts.push(
      `# Campaign: ${campaign.name}\n\n## Research goals\n${campaign.goals || "(none given)"}` +
        (campaign.success_test ? `\n\n## Success test\n${campaign.success_test}` : "\n\n(No success test: use not_applicable.)") +
        (campaign.template ? `\n\n## Summary template\n${campaign.template}` : ""),
    );
    parts.push("This call belongs to the campaign above. Leave suggested_campaign_id empty.");
  } else {
    const active = db.query<CampaignCtx, []>(`${CAMPAIGN_CTX_SQL} WHERE c.status = 'active' ORDER BY c.created_at`).all();
    const list = active
      .map(
        (c) =>
          `- id: ${c.id}\n  project: ${c.project_name}\n  campaign: ${c.name}\n  goals: ${c.goals.replace(/\n+/g, " ")}`,
      )
      .join("\n");
    parts.push(
      `# Campaign: not assigned\n\nThis call has no campaign yet. Pick the active campaign it best belongs to and put its id in suggested_campaign_id (empty if none fits), then summarize against that campaign's goals.\n\nActive campaigns:\n${list || "(none)"}`,
    );
  }

  const meta = [
    `- Date: ${call.occurred_at}`,
    call.title && `- Title: ${call.title}`,
    call.interviewee && `- Interviewee: ${call.interviewee}`,
    call.company && `- Company: ${call.company}`,
    call.interviewer && `- Interviewer (our side): ${call.interviewer}`,
    call.notes && `- Notes from the interviewer: ${call.notes}`,
  ].filter(Boolean);
  const notes = db
    .query<{ text: string; author: string }, [string]>(
      "SELECT text, author FROM call_notes WHERE call_id = ? ORDER BY id",
    )
    .all(call.id);
  for (const n of notes) meta.push(`- Note (${n.author}): ${n.text}`);
  parts.push(`# Call\n\n${meta.join("\n")}`);

  let speakers: string;
  if (call.input === "tracks") {
    speakers = `Speaker "me" is the interviewer (our side). "them" is the other side (numbered "them 1", "them 2" if several people). Leave user_speaker empty.`;
  } else if (call.input === "mixed") {
    speakers = call.user_speaker
      ? `Speakers are numbered by the transcription. Speaker ${call.user_speaker} is the interviewer (our side). Put "${call.user_speaker}" in user_speaker.`
      : `Speakers are numbered by the transcription. Work out which number is the interviewer (our side${call.interviewer ? `: ${call.interviewer}` : ""}) and put it in user_speaker.`;
  } else {
    speakers = "The transcript was imported as text; speaker names, if any, are as written. Leave user_speaker empty.";
  }
  const lines = segments.map((s) => `[${fmtTime(s.start)}] ${s.speaker || "?"}: ${s.text}`).join("\n");
  parts.push(`# Transcript\n\n${speakers}\n\n${lines}`);
  return parts.join("\n\n");
}

export async function summarizeCall(ctx: Ctx, callId: string) {
  const { db, summarizer } = ctx;
  const call = getCall(db, callId);
  if (!call) return;
  setStatus(db, callId, "summarizing");
  const segments = getSegments(db, callId);
  if (segments.length === 0) throw new PermanentError("no transcript");
  const summary: Summary = await summarizer.summarize(SYSTEM_PROMPT, buildPrompt(db, call, segments));

  db.transaction(() => {
    const v =
      (db.query<{ v: number | null }, [string]>("SELECT MAX(version) AS v FROM summaries WHERE call_id = ?").get(callId)
        ?.v ?? 0) + 1;
    db.query(
      "INSERT INTO summaries (call_id, version, model, campaign_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(callId, v, summarizer.model, call.campaign_id, JSON.stringify(summary), now());

    const sets: string[] = [];
    const vals: (string | null)[] = [];
    const suggested = summary.suggested_campaign_id;
    if (!call.campaign_id && suggested && db.query("SELECT 1 FROM campaigns WHERE id = ?").get(suggested)) {
      sets.push("suggested_campaign_id = ?");
      vals.push(suggested);
    }
    if (!call.interviewee && summary.interviewee.name) {
      sets.push("interviewee = ?");
      vals.push(summary.interviewee.name);
    }
    if (!call.company && summary.interviewee.company) {
      sets.push("company = ?");
      vals.push(summary.interviewee.company);
    }
    if (call.input === "mixed" && !call.user_speaker && summary.user_speaker) {
      sets.push("user_speaker = ?");
      vals.push(summary.user_speaker);
    }
    if (sets.length) db.query(`UPDATE calls SET ${sets.join(", ")} WHERE id = ?`).run(...vals, callId);
  })();
  setStatus(db, callId, "done");
  await notify(callId, "done");
}
