// REST API. makeApp(ctx) returns a fetch handler, so tests can call it without a server.
import type { Database } from "bun:sqlite";
import { acceptInvite, authenticate, createInvite, createKey, deleteInvite, listInvites, listKeys, peekInvite, revokeKey, type KeyRow, type Scope } from "./auth";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { config } from "./config";
import { newId, now } from "./db";
import { makeMcp } from "./mcp";
import { getGrant, handleOAuth, keyForAccessToken, listGrants, revokeGrant } from "./oauth";
import { enqueue, getCall, getSegments, saveSegments, type CallRow, type Ctx } from "./pipeline";
import type { Segment } from "./providers/transcribe";
import { isMissing } from "./storage";

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });
const bad = (msg: string) => new HttpError(400, msg);
const notFound = (what = "not found") => new HttpError(404, what);

type Params = Record<string, string>;
type Handler = (req: Request, p: Params, key: KeyRow, url: URL) => Promise<Response> | Response;
interface Route {
  method: string;
  re: RegExp;
  names: string[];
  scopes: Scope[];
  handler: Handler;
}

const ALL: Scope[] = ["admin", "integration", "member", "recorder"];
const READERS: Scope[] = ["admin", "integration", "member"]; // read everything, edit campaigns
const ADMIN: Scope[] = ["admin"];

const TRACKS = { tracks: ["them", "me"], mixed: ["mixed"] } as const;

// Input "speakers": one audio file per named person (e.g. a meeting app that records each participant separately).
// Only through /calls/import. Tracks are stored as s01, s02, … with the person's name and start offset beside them.
const MAX_SPEAKER_TRACKS = 50;
const MAX_SPEAKER_NAME = 100;

interface SpeakerTrack {
  track: string;
  file: File;
  name: string;
  offset: number;
}

/**
 * Validates the `speakers` field of an import: a JSON array of {file, name, offset?}, where `file` is the name of a
 * multipart file part. Every file part must be listed once. A name may label several tracks: one person recorded in
 * several files (a rejoin, a new recording after a device change); their lines all carry that name.
 */
export function parseSpeakers(spec: unknown, files: Record<string, File>, repeated: Set<string>): SpeakerTrack[] {
  let list: unknown = spec;
  if (typeof spec === "string") {
    try {
      list = JSON.parse(spec);
    } catch {
      throw bad("speakers must be a JSON array of {file, name, offset}");
    }
  }
  if (!Array.isArray(list)) throw bad("speakers must be a JSON array of {file, name, offset}");
  if (list.length === 0) throw bad("speakers needs at least one track");
  if (list.length > MAX_SPEAKER_TRACKS) throw bad(`speakers allows at most ${MAX_SPEAKER_TRACKS} tracks`);
  const used = new Set<string>();
  const out = list.map((e, i): SpeakerTrack => {
    const where = `speakers[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) throw bad(`${where} must be an object {file, name, offset}`);
    const { file: part, name: rawName, offset: rawOffset } = e as Record<string, unknown>;
    if (typeof part !== "string" || !part) throw bad(`${where}.file must name a file part`);
    const file = files[part];
    if (!file) throw bad(`${where}.file: no file part named "${part}"`);
    if (repeated.has(part)) throw bad(`file part "${part}" is sent more than once`);
    if (used.has(part)) throw bad(`${where}.file: file part "${part}" is already used by another speaker`);
    used.add(part);
    if (typeof rawName !== "string" || !rawName.trim()) throw bad(`${where}.name is required`);
    const name = rawName.trim();
    if (name.length > MAX_SPEAKER_NAME) throw bad(`${where}.name is over ${MAX_SPEAKER_NAME} characters`);
    const offset = rawOffset === undefined || rawOffset === null ? 0 : rawOffset;
    if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) throw bad(`${where}.offset must be a number of seconds, 0 or more`);
    return { track: `s${String(i + 1).padStart(2, "0")}`, file, name, offset };
  });
  const extra = Object.keys(files).filter((k) => !used.has(k));
  if (extra.length) throw bad(`file parts not listed in speakers: ${extra.join(", ")}`);
  return out;
}

// The importing system's own id for a call (e.g. "meet:<org>/<recording>"): unique per deployment, so an import is
// made once however often it is sent.
const MAX_EXTERNAL_ID = 200;

export function parseExternalId(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw bad("external_id must be text");
  const id = v.trim();
  if (!id) return null;
  if (id.length > MAX_EXTERNAL_ID) throw bad(`external_id is over ${MAX_EXTERNAL_ID} characters`);
  return id;
}

// Time 0 of a call: transcript times, speaker track offsets and external file offsets are all seconds from this
// instant. ISO 8601 with a time and a timezone, e.g. 2026-12-22T15:00:03.250Z or 2026-12-22T10:00:03.250-05:00.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

/** An optional exact instant: "" or null means none; anything else must be ISO 8601 with a time and timezone. */
export function parseInstant(v: unknown, name: string): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !ISO_INSTANT.test(v.trim()) || Number.isNaN(Date.parse(v.trim())))
    throw bad(`${name} must be an ISO 8601 time with a timezone, e.g. 2026-12-22T15:00:03.250Z`);
  return v.trim();
}

// External media: files of a call that stay in another system's storage (see the external_media table in db.ts).
export const EXTERNAL_KINDS = ["camera", "screen", "composite", "audio", "timeline", "other"]; // documented; others allowed
const MAX_EXTERNAL_PER_CALL = 200;
const MAX_EXTERNAL_META = 4096; // bytes of JSON
const MAX_TIMELINE_BYTES = 5 * 1024 * 1024;
const EXTERNAL_FIELDS = ["kind", "speaker", "uri", "content_type", "offset_s", "duration_s", "started_at", "bytes", "meta"];

export interface ExternalMedia {
  kind: string;
  speaker: string;
  uri: string;
  content_type: string;
  offset_s: number;
  duration_s: number | null;
  started_at: string | null;
  bytes: number | null;
  meta: string | null; // JSON
}

/**
 * Validates a list of external files: a JSON array (or JSON text of one) of {kind, uri, offset_s, …}. With `single`,
 * the list holds one object sent on its own, and messages name it `field` rather than `field[0]`.
 */
export function parseExternalMedia(spec: unknown, field = "external_media", single = false): ExternalMedia[] {
  let list: unknown = spec;
  if (typeof spec === "string") {
    try {
      list = JSON.parse(spec);
    } catch {
      throw bad(`${field} must be a JSON array of {kind, uri, offset_s, ...}`);
    }
  }
  if (!Array.isArray(list)) throw bad(`${field} must be a JSON array of {kind, uri, offset_s, ...}`);
  if (list.length > MAX_EXTERNAL_PER_CALL) throw bad(`${field} allows at most ${MAX_EXTERNAL_PER_CALL} files per call`);
  return list.map((e, i): ExternalMedia => {
    const where = single ? field : `${field}[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) throw bad(`${where} must be an object {kind, uri, offset_s, ...}`);
    const o = e as Record<string, unknown>;
    const unknown = Object.keys(o).filter((k) => !EXTERNAL_FIELDS.includes(k));
    if (unknown.length) throw bad(`${where}: unknown field ${unknown.join(", ")} (allowed: ${EXTERNAL_FIELDS.join(", ")})`);
    const text = (k: string, max: number, required = false) => {
      const v = o[k];
      if (v === undefined || v === null) {
        if (required) throw bad(`${where}.${k} is required`);
        return "";
      }
      if (typeof v !== "string") throw bad(`${where}.${k} must be a string`);
      const t = v.trim();
      if (required && !t) throw bad(`${where}.${k} is required`);
      if (t.length > max) throw bad(`${where}.${k} is over ${max} characters`);
      return t;
    };
    const num = (k: string, min: number | null) => {
      const v = o[k];
      if (v === undefined || v === null) return null;
      if (typeof v !== "number" || !Number.isFinite(v) || (min !== null && v < min))
        throw bad(`${where}.${k} must be a number${min === null ? "" : ` of ${min} or more`}`);
      return v;
    };
    const kind = text("kind", 40, true);
    const uri = text("uri", 2048, true);
    let parsed: URL | null = null;
    try {
      parsed = new URL(uri);
    } catch {}
    if (!parsed || !["s3:", "https:"].includes(parsed.protocol) || !parsed.host)
      throw bad(`${where}.uri must be an s3://bucket/key or https:// URL`);
    if (o.offset_s === undefined || o.offset_s === null) throw bad(`${where}.offset_s is required (seconds from the start of the call; may be negative)`);
    const offset = num("offset_s", null)!;
    const bytes = num("bytes", 0);
    if (bytes !== null && !Number.isInteger(bytes)) throw bad(`${where}.bytes must be a whole number`);
    let meta: string | null = null;
    if (o.meta !== undefined && o.meta !== null) {
      if (typeof o.meta !== "object" || Array.isArray(o.meta)) throw bad(`${where}.meta must be a JSON object`);
      meta = JSON.stringify(o.meta);
      if (new TextEncoder().encode(meta).length > MAX_EXTERNAL_META) throw bad(`${where}.meta is over ${MAX_EXTERNAL_META} bytes`);
    }
    return {
      kind,
      speaker: text("speaker", MAX_SPEAKER_NAME),
      uri,
      content_type: text("content_type", 200),
      offset_s: offset,
      duration_s: num("duration_s", 0),
      started_at: parseInstant(o.started_at, `${where}.started_at`),
      bytes,
      meta,
    };
  });
}

const EXT: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "video/mp4": "mp4",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "video/quicktime": "mov",
};

async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw bad("body must be JSON");
  }
}

const strField = (v: unknown, name: string): string => {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw bad(`${name} must be a string`);
  return v;
};

/** Parses a pasted transcript. Recognizes "[00:12] Name: text", "00:01:02 Name: text" and "Name: text" lines. */
export function parseTranscript(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /^\s*\[?((?:\d{1,2}:)?\d{1,2}:\d{2})(?:\.\d+)?\]?\s*[-–]?\s*(?:([^:\n]{1,40}):\s+)?(.*)$|^\s*([^:\n]{1,40}):\s+(.+)$/;
  const toSec = (t: string) => t.split(":").reduce((acc, n) => acc * 60 + Number(n), 0);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = re.exec(line);
    if (m && m[1] !== undefined) {
      out.push({ start: toSec(m[1]), end: null, speaker: (m[2] ?? "").trim(), text: m[3].trim() });
    } else if (m && m[4] !== undefined) {
      out.push({ start: null, end: null, speaker: m[4].trim(), text: m[5].trim() });
    } else if (out.length) {
      out[out.length - 1].text += " " + line;
    } else {
      out.push({ start: null, end: null, speaker: "", text: line });
    }
  }
  return out.filter((s) => s.text);
}

export function makeApp(ctx: Ctx) {
  const { db, storage } = ctx;
  const routes: Route[] = [];
  const route = (method: string, path: string, scopes: Scope[], handler: Handler) => {
    const names: string[] = [];
    const re = new RegExp(
      "^" +
        path.replace(/:(\w+)/g, (_, n) => {
          names.push(n);
          return "([^/]+)";
        }) +
        "/?$",
    );
    routes.push({ method, re, names, scopes, handler });
  };

  const isFull = (key: KeyRow) => key.scope !== "recorder"; // can read every call
  const canEditAny = (key: KeyRow) => key.scope === "admin" || key.scope === "integration";
  /** A call the key may read, or (write = true) change: members and recorders change only their own calls. */
  const callFor = (id: string, key: KeyRow, write = false): CallRow => {
    const call = getCall(db, id);
    if (!call || (!isFull(key) && call.created_by_key !== key.id)) throw notFound("call not found");
    if (write && !canEditAny(key) && call.created_by_key !== key.id) throw new HttpError(403, "you can only change your own calls");
    return call;
  };
  const requireCampaign = (id: string) => {
    if (!db.query("SELECT 1 FROM campaigns WHERE id = ?").get(id)) throw bad(`unknown campaign ${id}`);
  };

  // ---------- projects ----------
  route("GET", "/projects", ALL, () => json(db.query("SELECT * FROM projects ORDER BY created_at").all()));
  route("POST", "/projects", READERS, async (req) => {
    const b = await body(req);
    const name = strField(b.name, "name").trim();
    if (!name) throw bad("name is required");
    const id = newId("prj");
    const t = now();
    db.query("INSERT INTO projects (id, name, context, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      id,
      name,
      strField(b.context, "context"),
      t,
      t,
    );
    return json(db.query("SELECT * FROM projects WHERE id = ?").get(id), 201);
  });
  route("GET", "/projects/:id", ALL, (_r, p) => {
    const row = db.query("SELECT * FROM projects WHERE id = ?").get(p.id);
    if (!row) throw notFound();
    return json(row);
  });
  route("PATCH", "/projects/:id", READERS, async (req, p) => {
    const b = await body(req);
    if (!db.query("SELECT 1 FROM projects WHERE id = ?").get(p.id)) throw notFound();
    for (const f of ["name", "context"] as const) {
      if (b[f] !== undefined) db.query(`UPDATE projects SET ${f} = ?, updated_at = ? WHERE id = ?`).run(strField(b[f], f), now(), p.id);
    }
    return json(db.query("SELECT * FROM projects WHERE id = ?").get(p.id));
  });

  // ---------- campaigns ----------
  const CAMPAIGN_FIELDS = ["name", "goals", "template", "success_test", "status"] as const;
  const campaignWithCounts = `SELECT c.*, p.name AS project_name,
    (SELECT COUNT(*) FROM calls WHERE campaign_id = c.id) AS call_count
    FROM campaigns c JOIN projects p ON p.id = c.project_id`;
  route("GET", "/campaigns", ALL, (_r, _p, _k, url) => {
    const project = url.searchParams.get("project");
    const status = url.searchParams.get("status");
    const where: string[] = [];
    const vals: string[] = [];
    if (project) where.push("c.project_id = ?") && vals.push(project);
    if (status) where.push("c.status = ?") && vals.push(status);
    const sql = `${campaignWithCounts} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.created_at`;
    return json(db.query(sql).all(...vals));
  });
  route("POST", "/campaigns", READERS, async (req) => {
    const b = await body(req);
    const projectId = strField(b.project_id, "project_id");
    if (!db.query("SELECT 1 FROM projects WHERE id = ?").get(projectId)) throw bad("unknown project_id");
    const name = strField(b.name, "name").trim();
    if (!name) throw bad("name is required");
    const status = strField(b.status, "status") || "active";
    if (!["active", "closed"].includes(status)) throw bad("status must be active or closed");
    const id = newId("cmp");
    const t = now();
    db.query(
      "INSERT INTO campaigns (id, project_id, name, goals, template, success_test, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, projectId, name, strField(b.goals, "goals"), strField(b.template, "template"), strField(b.success_test, "success_test"), status, t, t);
    return json(db.query(`${campaignWithCounts} WHERE c.id = ?`).get(id), 201);
  });
  route("GET", "/campaigns/:id", ALL, (_r, p) => {
    const row = db.query(`${campaignWithCounts} WHERE c.id = ?`).get(p.id);
    if (!row) throw notFound();
    return json(row);
  });
  route("PATCH", "/campaigns/:id", READERS, async (req, p) => {
    const b = await body(req);
    if (!db.query("SELECT 1 FROM campaigns WHERE id = ?").get(p.id)) throw notFound();
    if (b.status !== undefined && !["active", "closed"].includes(String(b.status))) throw bad("status must be active or closed");
    for (const f of CAMPAIGN_FIELDS) {
      if (b[f] !== undefined) db.query(`UPDATE campaigns SET ${f} = ?, updated_at = ? WHERE id = ?`).run(strField(b[f], f), now(), p.id);
    }
    return json(db.query(`${campaignWithCounts} WHERE c.id = ?`).get(p.id));
  });

  // ---------- calls ----------
  const latestSummary = (callId: string) => {
    const row = db
      .query<{ version: number; model: string; campaign_id: string | null; data: string; created_at: string }, [string]>(
        "SELECT version, model, campaign_id, data, created_at FROM summaries WHERE call_id = ? ORDER BY version DESC LIMIT 1",
      )
      .get(callId);
    return row ? { ...row, data: JSON.parse(row.data) } : null;
  };

  const callListItem = (c: CallRow) => {
    const s = latestSummary(c.id);
    return {
      ...c,
      one_line: s?.data.one_line ?? "",
      verdict: s?.data.success_test?.verdict ?? "",
    };
  };

  function createCall(b: Record<string, unknown>, key: KeyRow, input: CallRow["input"], source: string, externalId: string | null = null): CallRow {
    const campaignId = strField(b.campaign_id, "campaign_id") || null;
    if (campaignId) requireCampaign(campaignId);
    const startedAt = parseInstant(b.started_at, "started_at");
    const id = newId("call");
    const t = now();
    db.query(
      `INSERT INTO calls (id, campaign_id, title, interviewee, company, interviewer, occurred_at, started_at, source, input,
        notes, status, created_by_key, created_at, updated_at, external_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      campaignId,
      strField(b.title, "title"),
      strField(b.interviewee, "interviewee"),
      strField(b.company, "company"),
      strField(b.interviewer, "interviewer") || key.name,
      strField(b.occurred_at, "occurred_at") || startedAt || t,
      startedAt,
      source,
      input,
      strField(b.notes, "notes"),
      input === "transcript" ? "summarizing" : "uploading",
      key.id,
      t,
      t,
      externalId,
    );
    return getCall(db, id)!;
  }

  // ---------- external media ----------
  type ExternalRow = Omit<ExternalMedia, "meta"> & { id: string; meta: string | null; created_at: string };
  const externalMedia = (callId: string) =>
    db
      .query<ExternalRow, [string]>(
        `SELECT id, kind, speaker, uri, content_type, offset_s, duration_s, started_at, bytes, meta, created_at
         FROM external_media WHERE call_id = ? ORDER BY offset_s, created_at, id`,
      )
      .all(callId)
      .map((r) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null }));
  const externalCount = (callId: string) =>
    (db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM external_media WHERE call_id = ?").get(callId)?.n ?? 0);
  const requireExternalRoom = (callId: string, adding: number) => {
    if (externalCount(callId) + adding > MAX_EXTERNAL_PER_CALL) throw bad(`a call has at most ${MAX_EXTERNAL_PER_CALL} external files`);
  };
  function insertExternal(callId: string, items: ExternalMedia[], storageKey = "") {
    const ins = db.query(
      `INSERT INTO external_media (id, call_id, kind, speaker, uri, content_type, offset_s, duration_s, started_at, bytes,
        meta, storage_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const t = now();
    db.transaction(() => {
      for (const m of items) {
        ins.run(newId("xm"), callId, m.kind, m.speaker, m.uri, m.content_type, m.offset_s, m.duration_s, m.started_at, m.bytes, m.meta, storageKey, t);
      }
    })();
  }
  // A meeting's event log (joins, leaves, screen share start/stop, active speaker) sent with an import: the only
  // external_media row whose file callnotes stores itself, served at GET /calls/:id/timeline and deleted with the call.
  const timelineKey = (callId: string) => `calls/${callId}/timeline.ndjson`;
  async function storeTimeline(callId: string, data: Uint8Array) {
    await storage.put(timelineKey(callId), data, "application/x-ndjson");
    insertExternal(
      callId,
      [{ kind: "timeline", speaker: "", uri: `${config.publicUrl}/calls/${callId}/timeline`, content_type: "application/x-ndjson", offset_s: 0, duration_s: null, started_at: null, bytes: data.byteLength, meta: null }],
      timelineKey(callId),
    );
  }

  route("GET", "/calls", ALL, (_r, _p, key, url) => {
    const q = url.searchParams;
    const where: string[] = [];
    const vals: string[] = [];
    if (q.get("campaign")) where.push("c.campaign_id = ?") && vals.push(q.get("campaign")!);
    if (q.get("project")) where.push("cmp.project_id = ?") && vals.push(q.get("project")!);
    if (q.get("status")) where.push("c.status = ?") && vals.push(q.get("status")!);
    if (q.get("since")) where.push("c.occurred_at >= ?") && vals.push(q.get("since")!);
    if (q.get("untagged") === "true") where.push("c.campaign_id IS NULL");
    if (!isFull(key)) where.push("c.created_by_key = ?") && vals.push(key.id);
    const limit = Math.min(Number(q.get("limit") ?? 200) || 200, 1000);
    const rows = db
      .query<CallRow, string[]>(
        `SELECT c.* FROM calls c LEFT JOIN campaigns cmp ON cmp.id = c.campaign_id
         ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.occurred_at DESC LIMIT ${limit}`,
      )
      .all(...vals);
    return json(rows.map(callListItem));
  });

  route("POST", "/calls", ALL, async (req, _p, key) => {
    const b = await body(req);
    const input = (strField(b.input, "input") || "tracks") as CallRow["input"];
    if (!(input in TRACKS)) throw bad("input must be tracks or mixed (use /calls/import for transcripts)");
    const call = createCall(b, key, input, strField(b.source, "source") || "extension");
    return json(call, 201);
  });

  route("GET", "/calls/:id", ALL, (_r, p, key) => {
    const call = callFor(p.id, key);
    const media = db
      .query("SELECT track, content_type, bytes, complete, speaker, offset_s FROM media WHERE call_id = ? ORDER BY track")
      .all(call.id);
    const callNotes = db.query("SELECT id, text, author, created_at FROM call_notes WHERE call_id = ? ORDER BY id").all(call.id);
    const campaign = call.campaign_id
      ? db.query("SELECT c.id, c.name, p.id AS project_id, p.name AS project_name FROM campaigns c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(call.campaign_id)
      : null;
    return json({ ...call, campaign, media, external_media: externalMedia(call.id), call_notes: callNotes, summary: latestSummary(call.id) });
  });

  route("PATCH", "/calls/:id", ALL, async (req, p, key) => {
    const call = callFor(p.id, key, true);
    const b = await body(req);
    const startedAt = b.started_at === undefined ? undefined : parseInstant(b.started_at, "started_at"); // check before changing anything
    const fields = ["title", "interviewee", "company", "interviewer", "occurred_at", "notes", "user_speaker"] as const;
    for (const f of fields) {
      if (b[f] !== undefined) db.query(`UPDATE calls SET ${f} = ?, updated_at = ? WHERE id = ?`).run(strField(b[f], f), now(), call.id);
    }
    if (startedAt !== undefined) db.query("UPDATE calls SET started_at = ?, updated_at = ? WHERE id = ?").run(startedAt, now(), call.id);
    let resummarize = false;
    if (b.campaign_id !== undefined) {
      const cid = b.campaign_id === null ? null : strField(b.campaign_id, "campaign_id") || null;
      if (cid) requireCampaign(cid);
      if (cid !== call.campaign_id) {
        db.query("UPDATE calls SET campaign_id = ?, updated_at = ? WHERE id = ?").run(cid, now(), call.id);
        resummarize = true;
      }
    }
    if (b.user_speaker !== undefined && (call.input === "mixed" || call.input === "speakers")) resummarize = true;
    // A new campaign means new research goals: summarize again once a transcript exists.
    if (resummarize && ["done", "failed"].includes(call.status) && getSegments(db, call.id).length) {
      db.query("UPDATE calls SET status = 'summarizing', error = '' WHERE id = ?").run(call.id);
      enqueue(db, call.id, "summarize");
    }
    return json(getCall(db, call.id));
  });

  route("DELETE", "/calls/:id", ALL, async (_r, p, key) => {
    const call = callFor(p.id, key, true);
    const keys = db
      .query<{ storage_key: string }, [string]>("SELECT storage_key FROM media WHERE call_id = ? AND storage_key != ''")
      .all(call.id);
    const chunks = db
      .query<{ track: string; n: number }, [string]>("SELECT track, n FROM media_chunks WHERE call_id = ?")
      .all(call.id);
    // Files callnotes stored itself (a meeting's timeline). External files' own objects are never deleted: callnotes
    // only drops its rows (ON DELETE CASCADE), the system that owns the bucket keeps the files.
    const stored = db
      .query<{ storage_key: string }, [string]>("SELECT storage_key FROM external_media WHERE call_id = ? AND storage_key != ''")
      .all(call.id);
    for (const k of [...keys, ...stored]) await storage.del(k.storage_key);
    for (const c of chunks) await storage.del(chunkKey(call.id, c.track, c.n));
    db.transaction(() => {
      db.query("DELETE FROM segments_fts WHERE call_id = ?").run(call.id);
      db.query("DELETE FROM calls WHERE id = ?").run(call.id);
    })();
    return json({ deleted: call.id });
  });

  // Chunked, resumable upload: PUT each chunk (any order, retries are fine), then POST /complete.
  const chunkKey = (callId: string, track: string, n: number) => `calls/${callId}/chunks/${track}/${String(n).padStart(6, "0")}`;

  route("PUT", "/calls/:id/media/:track/chunks/:n", ALL, async (req, p, key) => {
    const call = callFor(p.id, key, true);
    if (call.status !== "uploading") throw new HttpError(409, `call is ${call.status}, not uploading`);
    const allowed: readonly string[] = TRACKS[call.input as keyof typeof TRACKS] ?? [];
    if (!allowed.includes(p.track)) throw bad(`track must be one of ${allowed.join(", ")}`);
    const n = Number(p.n);
    if (!Number.isInteger(n) || n < 0 || n > 999_999) throw bad("chunk number must be 0–999999");
    const data = new Uint8Array(await req.arrayBuffer());
    if (data.byteLength === 0) throw bad("empty chunk");
    if (data.byteLength > 64 * 1024 * 1024) throw new HttpError(413, "chunk over 64 MB");
    await storage.put(chunkKey(call.id, p.track, n), data);
    const contentType = (req.headers.get("content-type") ?? "").split(";")[0] || "application/octet-stream";
    db.transaction(() => {
      db.query(
        "INSERT INTO media (call_id, track, content_type) VALUES (?, ?, ?) ON CONFLICT (call_id, track) DO NOTHING",
      ).run(call.id, p.track, contentType);
      db.query(
        "INSERT INTO media_chunks (call_id, track, n, bytes) VALUES (?, ?, ?, ?) ON CONFLICT (call_id, track, n) DO UPDATE SET bytes = excluded.bytes",
      ).run(call.id, p.track, n, data.byteLength);
    })();
    return json({ call_id: call.id, track: p.track, n, bytes: data.byteLength });
  });

  route("GET", "/calls/:id/media/:track/chunks", ALL, (_r, p, key) => {
    const call = callFor(p.id, key);
    const rows = db
      .query<{ n: number }, [string, string]>("SELECT n FROM media_chunks WHERE call_id = ? AND track = ? ORDER BY n")
      .all(call.id, p.track);
    return json({ received: rows.map((r) => r.n) });
  });

  route("POST", "/calls/:id/complete", ALL, async (_r, p, key) => {
    const call = callFor(p.id, key, true);
    if (call.status !== "uploading") throw new HttpError(409, `call is ${call.status}, not uploading`);
    const tracks = db
      .query<{ track: string; content_type: string; storage_key: string; complete: number }, [string]>(
        "SELECT track, content_type, storage_key, complete FROM media WHERE call_id = ?",
      )
      .all(call.id);
    if (tracks.length === 0) throw bad("no media uploaded");
    const chunksOf = (track: string) =>
      db
        .query<{ n: number }, [string, string]>("SELECT n FROM media_chunks WHERE call_id = ? AND track = ? ORDER BY n")
        .all(call.id, track)
        .map((r) => r.n);
    // A track assembled by an earlier attempt is kept; only its leftover chunks are cleaned up below.
    const todo = tracks.filter((t) => !(t.complete && t.storage_key));
    for (const t of todo) {
      const ns = chunksOf(t.track);
      const missing = ns.length ? Array.from({ length: ns[ns.length - 1] + 1 }, (_, i) => i).filter((i) => !ns.includes(i)) : [];
      if (missing.length) throw new HttpError(409, `track ${t.track} is missing chunks ${missing.slice(0, 20).join(", ")}`);
    }
    for (const t of todo) {
      const ns = chunksOf(t.track);
      const parts = await Promise.all(ns.map((n) => storage.get(chunkKey(call.id, t.track, n))));
      const blob = new Blob(parts, { type: t.content_type });
      const storageKey = `calls/${call.id}/${t.track}.${EXT[t.content_type] ?? "bin"}`;
      await storage.put(storageKey, blob, t.content_type);
      db.query("UPDATE media SET storage_key = ?, bytes = ?, complete = 1 WHERE call_id = ? AND track = ?").run(
        storageKey,
        blob.size,
        call.id,
        t.track,
      );
    }
    db.query("UPDATE calls SET status = 'transcribing', updated_at = ? WHERE id = ?").run(now(), call.id);
    enqueue(db, call.id, "transcribe");
    // Best effort: a chunk that fails to delete keeps its row, so deleting the call can still remove it.
    for (const t of tracks) {
      for (const n of chunksOf(t.track)) {
        try {
          await storage.del(chunkKey(call.id, t.track, n));
        } catch (e) {
          if (!isMissing(e)) {
            console.error(`chunk cleanup failed: ${chunkKey(call.id, t.track, n)}`, e);
            continue;
          }
        }
        db.query("DELETE FROM media_chunks WHERE call_id = ? AND track = ? AND n = ?").run(call.id, t.track, n);
      }
    }
    return json(getCall(db, call.id));
  });

  // One-request import: multipart (file | them + me | speakers | transcript) or JSON (transcript).
  route("POST", "/calls/import", ALL, async (req, _p, key) => {
    const ct = req.headers.get("content-type") ?? "";
    let fields: Record<string, unknown> = {};
    const files: Record<string, File> = {};
    const repeated = new Set<string>();
    if (ct.startsWith("multipart/form-data")) {
      const form = await req.formData();
      for (const [k, v] of form.entries()) {
        if (typeof v === "string") fields[k] = v;
        else {
          if (files[k]) repeated.add(k);
          files[k] = v as File;
        }
      }
    } else {
      fields = await body(req);
    }
    const source = strField(fields.source, "source") || "import";
    // An import that names its source's id for the call is made once: a repeat (a retry after a lost response)
    // gets the existing call back with 200, and nothing is stored or transcribed again.
    const externalId = parseExternalId(fields.external_id);
    const existing = () => {
      const row = externalId
        ? db.query<{ id: string }, [string]>("SELECT id FROM calls WHERE external_id = ?").get(externalId)
        : null;
      if (!row) return null;
      const c = getCall(db, row.id)!;
      if (!isFull(key) && c.created_by_key !== key.id) throw new HttpError(409, "external_id is already used by another call");
      return json({ ...c, external_media: externalMedia(c.id) }, 200);
    };
    const prior = existing();
    if (prior) return prior;
    // Two copies of one import arriving together: the unique index turns the second insert into a conflict, which
    // answers with the call the first one made.
    const newCall = (input: CallRow["input"]): CallRow | Response => {
      try {
        return createCall(fields, key, input, source, externalId);
      } catch (e) {
        if (externalId && String(e).includes("UNIQUE constraint failed: calls.external_id")) {
          const won = existing();
          if (won) return won;
        }
        throw e;
      }
    };
    // Optional with every input: external files (rows only) and the meeting's event log (stored here). Both are checked
    // before anything is created, so a bad request leaves nothing behind.
    const external = fields.external_media === undefined ? [] : parseExternalMedia(fields.external_media);
    let timeline: Uint8Array | null = null;
    if (files.timeline || fields.timeline !== undefined) {
      if (repeated.has("timeline")) throw bad('file part "timeline" is sent more than once');
      if (files.timeline && fields.timeline !== undefined) throw bad("send timeline once, as a file part or a text field");
      if (files.timeline) timeline = new Uint8Array(await files.timeline.arrayBuffer());
      else if (typeof fields.timeline === "string") timeline = new TextEncoder().encode(fields.timeline);
      else throw bad("timeline must be NDJSON text or a file part");
      if (!timeline.byteLength) throw bad("timeline is empty");
      if (timeline.byteLength > MAX_TIMELINE_BYTES) throw new HttpError(413, `timeline is over ${MAX_TIMELINE_BYTES / 1024 / 1024} MB`);
      delete files.timeline;
    }
    if (external.length + (timeline ? 1 : 0) > MAX_EXTERNAL_PER_CALL) throw bad(`a call has at most ${MAX_EXTERNAL_PER_CALL} external files`);
    const created = async (c: CallRow) => {
      insertExternal(c.id, external);
      if (timeline) await storeTimeline(c.id, timeline);
      return json({ ...getCall(db, c.id), external_media: externalMedia(c.id) }, 201);
    };

    let call: CallRow;
    if (fields.speakers !== undefined) {
      if (fields.transcript !== undefined) throw bad("send speakers or a transcript, not both");
      const tracks = parseSpeakers(fields.speakers, files, repeated);
      const made = newCall("speakers");
      if (made instanceof Response) return made;
      call = made;
      for (const t of tracks) {
        const type = t.file.type || "application/octet-stream";
        const storageKey = `calls/${call.id}/${t.track}.${EXT[type] ?? (t.file.name.split(".").pop() || "bin")}`;
        await storage.put(storageKey, t.file, type);
        db.query(
          "INSERT INTO media (call_id, track, storage_key, content_type, bytes, complete, speaker, offset_s) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        ).run(call.id, t.track, storageKey, type, t.file.size, t.name, t.offset);
      }
      db.query("UPDATE calls SET status = 'transcribing' WHERE id = ?").run(call.id);
      enqueue(db, call.id, "transcribe");
      return created(call);
    }
    if (typeof fields.transcript !== "string" && files.transcript) fields.transcript = await files.transcript.text();
    if (typeof fields.transcript === "string" && fields.transcript.trim()) {
      const segments = parseTranscript(fields.transcript);
      const made = newCall("transcript");
      if (made instanceof Response) return made;
      call = made;
      saveSegments(db, call.id, segments);
      enqueue(db, call.id, "summarize");
    } else {
      const tracks: [string, File][] = files.file
        ? [["mixed", files.file]]
        : files.them
          ? Object.entries(files).filter(([k]) => k === "them" || k === "me")
          : [];
      if (!tracks.length) throw bad("send a transcript, a file, or them (+ me) files");
      const made = newCall(files.file ? "mixed" : "tracks");
      if (made instanceof Response) return made;
      call = made;
      for (const [track, f] of tracks) {
        const type = f.type || "application/octet-stream";
        const storageKey = `calls/${call.id}/${track}.${EXT[type] ?? (f.name.split(".").pop() || "bin")}`;
        await storage.put(storageKey, f, type);
        db.query("INSERT INTO media (call_id, track, storage_key, content_type, bytes, complete) VALUES (?, ?, ?, ?, ?, 1)").run(
          call.id,
          track,
          storageKey,
          type,
          f.size,
        );
      }
      db.query("UPDATE calls SET status = 'transcribing' WHERE id = ?").run(call.id);
      enqueue(db, call.id, "transcribe");
    }
    return created(call);
  });

  // External files added after the import (some finish after the audio), and removed. Same rules as other call edits.
  route("POST", "/calls/:id/external-media", ALL, async (req, p, key) => {
    const call = callFor(p.id, key, true);
    const b = await body<unknown>(req);
    const items = Array.isArray(b) ? parseExternalMedia(b, "body") : parseExternalMedia([b], "body", true);
    if (!items.length) throw bad("send at least one external file");
    requireExternalRoom(call.id, items.length);
    insertExternal(call.id, items);
    return json(externalMedia(call.id), 201);
  });
  route("DELETE", "/calls/:id/external-media/:mid", ALL, async (_r, p, key) => {
    const call = callFor(p.id, key, true);
    const row = db
      .query<{ storage_key: string }, [string, string]>("SELECT storage_key FROM external_media WHERE id = ? AND call_id = ?")
      .get(p.mid, call.id);
    if (!row) throw notFound("external file not found");
    if (row.storage_key) await storage.del(row.storage_key); // a stored timeline; external objects are left alone
    db.query("DELETE FROM external_media WHERE id = ?").run(p.mid);
    return json({ deleted: p.mid });
  });
  route("GET", "/calls/:id/timeline", READERS, async (_r, p, key) => {
    const call = callFor(p.id, key);
    const row = db
      .query<{ storage_key: string }, [string]>("SELECT storage_key FROM external_media WHERE call_id = ? AND storage_key != '' AND kind = 'timeline' LIMIT 1")
      .get(call.id);
    if (!row) throw notFound("no timeline stored for this call");
    return new Response(await storage.get(row.storage_key), { headers: { "Content-Type": "application/x-ndjson" } });
  });

  route("GET", "/calls/:id/media/:track", READERS, async (_r, p, key) => {
    const call = callFor(p.id, key);
    const m = db
      .query<{ storage_key: string; content_type: string }, [string, string]>(
        "SELECT storage_key, content_type FROM media WHERE call_id = ? AND track = ? AND complete = 1",
      )
      .get(call.id, p.track);
    if (!m) throw notFound("media not found");
    return new Response(await storage.get(m.storage_key), { headers: { "Content-Type": m.content_type } });
  });

  route("GET", "/calls/:id/transcript", ALL, (_r, p, key, url) => {
    const call = callFor(p.id, key);
    let segs = getSegments(db, call.id);
    const q = url.searchParams.get("q");
    if (q) {
      const hits = new Set(
        db
          .query<{ idx: number }, [string, string]>("SELECT idx FROM segments_fts WHERE segments_fts MATCH ? AND call_id = ?")
          .all(ftsQuery(q), call.id)
          .map((r) => Number(r.idx)),
      );
      const ctxN = Number(url.searchParams.get("context") ?? 2);
      segs = segs.filter((s) => [...hits].some((h) => Math.abs(h - s.idx) <= ctxN));
    }
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (from) segs = segs.filter((s) => (s.start ?? 0) >= Number(from));
    if (to) segs = segs.filter((s) => (s.start ?? 0) <= Number(to));
    if (url.searchParams.get("format") === "text") {
      const lines = segs.map((s) => `[${s.start == null ? "--:--" : fmt(s.start)}] ${s.speaker || "?"}: ${s.text}`);
      return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return json({ call_id: call.id, language: call.language, user_speaker: call.user_speaker, segments: segs });
  });

  route("GET", "/calls/:id/summary", ALL, (_r, p, key, url) => {
    const call = callFor(p.id, key);
    if (url.searchParams.get("all") === "true") {
      const rows = db
        .query<{ data: string }, [string]>("SELECT * FROM summaries WHERE call_id = ? ORDER BY version DESC")
        .all(call.id);
      return json(rows.map((r) => ({ ...r, data: JSON.parse(r.data) })));
    }
    const s = latestSummary(call.id);
    if (!s) throw notFound(`no summary yet (call is ${call.status})`);
    return json(s);
  });

  route("POST", "/calls/:id/notes", ALL, async (req, p, key) => {
    const call = callFor(p.id, key);
    const text = strField((await body(req)).text, "text").trim();
    if (!text) throw bad("text is required");
    db.query("INSERT INTO call_notes (call_id, text, author, created_at) VALUES (?, ?, ?, ?)").run(call.id, text, key.name, now());
    return json(db.query("SELECT * FROM call_notes WHERE call_id = ? ORDER BY id DESC LIMIT 1").get(call.id), 201);
  });

  route("POST", "/calls/:id/rerun", READERS, async (req, p, key) => {
    const call = callFor(p.id, key, true);
    const step = strField((await body(req)).step, "step") || "summarize";
    if (step !== "transcribe" && step !== "summarize") throw bad("step must be transcribe or summarize");
    if (step === "transcribe" && call.input === "transcript") throw bad("this call was imported as a transcript");
    if (step === "summarize" && !getSegments(db, call.id).length) throw bad("no transcript yet");
    db.query("UPDATE calls SET status = ?, error = '', updated_at = ? WHERE id = ?").run(
      step === "transcribe" ? "transcribing" : "summarizing",
      now(),
      call.id,
    );
    enqueue(db, call.id, step);
    return json(getCall(db, call.id));
  });

  // ---------- search ----------
  route("GET", "/search", READERS, (_r, _p, _k, url) => {
    const q = url.searchParams.get("q") ?? "";
    if (!q.trim()) throw bad("q is required");
    const where: string[] = ["segments_fts MATCH ?"];
    const vals: string[] = [ftsQuery(q)];
    if (url.searchParams.get("campaign")) where.push("c.campaign_id = ?") && vals.push(url.searchParams.get("campaign")!);
    if (url.searchParams.get("project")) where.push("cmp.project_id = ?") && vals.push(url.searchParams.get("project")!);
    const rows = db
      .query<{ call_id: string; idx: number; snippet: string }, string[]>(
        `SELECT f.call_id, f.idx, snippet(segments_fts, 0, '«', '»', '…', 24) AS snippet
         FROM segments_fts f JOIN calls c ON c.id = f.call_id LEFT JOIN campaigns cmp ON cmp.id = c.campaign_id
         WHERE ${where.join(" AND ")} ORDER BY rank LIMIT 200`,
      )
      .all(...vals);
    const byCall = new Map<string, { call_id: string; title: string; interviewee: string; occurred_at: string; hits: { idx: number; start: number | null; speaker: string; snippet: string }[] }>();
    for (const r of rows) {
      let entry = byCall.get(r.call_id);
      if (!entry) {
        const c = getCall(db, r.call_id)!;
        entry = { call_id: c.id, title: c.title, interviewee: c.interviewee, occurred_at: c.occurred_at, hits: [] };
        byCall.set(r.call_id, entry);
      }
      const seg = db
        .query<{ start: number | null; speaker: string }, [string, number]>("SELECT start, speaker FROM segments WHERE call_id = ? AND idx = ?")
        .get(r.call_id, Number(r.idx));
      entry.hits.push({ idx: Number(r.idx), start: seg?.start ?? null, speaker: seg?.speaker ?? "", snippet: r.snippet });
    }
    return json([...byCall.values()]);
  });

  // ---------- keys ----------
  route("GET", "/keys", ADMIN, () => json(listKeys(db)));
  route("POST", "/keys", ADMIN, async (req) => {
    const b = await body(req);
    const name = strField(b.name, "name").trim();
    if (!name) throw bad("name is required");
    try {
      const { key, secret } = createKey(db, name, strField(b.scope, "scope") as Scope);
      return json({ ...key, secret }, 201);
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  route("DELETE", "/keys/:id", ADMIN, (_r, p) => {
    if (!revokeKey(db, p.id)) throw notFound("key not found or already revoked");
    return json({ revoked: p.id });
  });
  route("GET", "/me", ALL, (_r, _p, key) => json(key));

  // Invites: single-use links (7 days) that turn into a personal key on the join page or in the extension.
  const inviteUrl = (token: string) => `${config.publicUrl}/join/${token}`;
  route("GET", "/invites", ADMIN, () => json(listInvites(db)));
  route("POST", "/invites", ADMIN, async (req, _p, key) => {
    const b = await body(req);
    try {
      const { invite, token } = createInvite(db, strField(b.name, "name"), (strField(b.scope, "scope") || "member") as Scope, key.name);
      return json({ ...invite, url: inviteUrl(token) }, 201);
    } catch (e) {
      throw bad((e as Error).message);
    }
  });
  route("DELETE", "/invites/:id", ADMIN, (_r, p) => {
    if (!deleteInvite(db, p.id)) throw notFound("invite not found or already accepted");
    return json({ deleted: p.id });
  });

  // Connected apps (OAuth grants): a person sees and revokes their own; an admin sees and revokes anyone's.
  route("GET", "/oauth/grants", READERS, (_r, _p, key, url) =>
    json(listGrants(db, key.scope === "admin" && url.searchParams.get("all") === "true" ? undefined : key.id)),
  );
  route("DELETE", "/oauth/grants/:id", READERS, (_r, p, key) => {
    const g = getGrant(db, p.id);
    if (!g || (g.key_id !== key.id && key.scope !== "admin")) throw notFound("connection not found");
    revokeGrant(db, g.id);
    return json({ revoked: g.id });
  });

  // MCP tools call the REST API with the caller's credentials. Only these internal requests may carry an OAuth access
  // token: tokens are issued for the /mcp resource (RFC 8707), so the REST API itself refuses them.
  const internal = new WeakSet<Request>();
  const authenticateAny = (req: Request) => authenticate(db, req) ?? (internal.has(req) ? keyForAccessToken(db, req) : null);
  const mcp = makeMcp((req) => {
    internal.add(req);
    return handle(req);
  });

  // ---------- public: org info, invites, dashboard, extension zip ----------
  function info() {
    return {
      org: config.orgName,
      url: config.publicUrl,
      version: SERVER_VERSION,
      extension_version: extensionVersion(),
    };
  }
  function invitePublic(token: string, action: string): Response {
    if (action === "peek") {
      const inv = peekInvite(db, token);
      if (!inv) return json({ error: "This invite link is invalid, expired or already used." }, 404);
      return json({ org: config.orgName, name: inv.name, scope: inv.scope, expires_at: inv.expires_at });
    }
    const r = acceptInvite(db, token);
    if (!r) return json({ error: "This invite link is invalid, expired or already used." }, 404);
    return json({ org: config.orgName, url: config.publicUrl, name: r.key.name, scope: r.key.scope, key: r.secret }, 201);
  }
  return handle;
  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api(?=\/)/, ""); // /api/... and /... both work
    if (path === "/health") return json({ ok: true });
    if (path === "/info") return withCors(json(info()));
    const oauth = await handleOAuth(db, req, path, (r) => authenticate(db, r));
    if (oauth) return oauth;
    const inviteMatch = /^\/invites\/([\w-]+)\/(accept|peek)$/.exec(path);
    if (inviteMatch && req.method === "POST") return withCors(invitePublic(inviteMatch[1], inviteMatch[2]));
    if (req.method === "GET") {
      const page = staticResponse(path);
      if (page) return page;
    }
    if (path === "/mcp" && req.method !== "OPTIONS") return withCors(await mcp(req));
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      const matches = routes.filter((r) => r.re.test(path));
      if (!matches.length) throw notFound();
      const r = matches.find((m) => m.method === req.method);
      if (!r) throw new HttpError(405, "method not allowed");
      const key = authenticateAny(req);
      if (!key) throw new HttpError(401, "missing or invalid API key");
      if (!r.scopes.includes(key.scope)) throw new HttpError(403, `needs a ${r.scopes.join(" or ")} key`);
      const m = r.re.exec(path)!;
      const params: Params = {};
      r.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
      const res = await r.handler(req, params, key, url);
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
      return res;
    } catch (e) {
      if (e instanceof HttpError) return withCors(json({ error: e.message }, e.status));
      console.error(e);
      return withCors(json({ error: "internal error" }, 500));
    }
  }
}

const SERVER_VERSION = "0.3.0";

function extensionVersion(): string {
  try {
    return JSON.parse(readFileSync(join(config.extensionDir, "manifest.json"), "utf8")).version;
  } catch {
    return "";
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".zip": "application/zip",
};

/** The dashboard (/, /app/..., /join/...), its assets (/static/...) and /extension.zip. */
function staticResponse(path: string): Response | null {
  if (path === "/extension.zip") {
    const zip = extensionZip();
    return zip ? new Response(Bun.file(zip), { headers: { "Content-Type": MIME[".zip"], "Content-Disposition": 'attachment; filename="callnotes-extension.zip"' } }) : null;
  }
  if (path === "/" || path === "/app" || path.startsWith("/app/") || path.startsWith("/join/")) {
    const index = join(config.webDir, "index.html");
    return existsSync(index) ? new Response(Bun.file(index), { headers: { "Content-Type": MIME[".html"], "Cache-Control": "no-cache" } }) : null;
  }
  if (path.startsWith("/static/")) {
    const file = normalize(join(config.webDir, path.slice("/static/".length)));
    if (!file.startsWith(normalize(config.webDir)) || !existsSync(file) || !statSync(file).isFile()) return null;
    const ext = file.slice(file.lastIndexOf("."));
    return new Response(Bun.file(file), { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": "no-cache" } });
  }
  return null;
}

/** Zips the extension folder once per version (needs the `zip` command). */
function extensionZip(): string | null {
  const version = extensionVersion();
  if (!version) return null;
  const dir = join(config.dataDir, "extension");
  const out = join(dir, `callnotes-extension-${version}.zip`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  const r = Bun.spawnSync(["zip", "-qr", out, ".", "-x", "test/*", "-x", "*/__pycache__/*"], { cwd: config.extensionDir });
  return r.exitCode === 0 && existsSync(out) ? out : null;
}

// The extension calls from a chrome-extension:// origin; keys, not cookies, authorize requests.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};
const withCors = (res: Response) => {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
};

/** Turns free text into a safe FTS5 query: every word must appear (prefix match on the last one). */
export function ftsQuery(q: string): string {
  const terms = q.match(/[\p{L}\p{N}_'-]+/gu) ?? [];
  if (!terms.length) return '""';
  return terms.map((t, i) => `"${t.replace(/"/g, '""')}"${i === terms.length - 1 ? "*" : ""}`).join(" ");
}

function fmt(s: number) {
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export { HttpError };
export const maxBody = config.maxUploadBytes;
