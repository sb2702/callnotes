import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  goals TEXT NOT NULL DEFAULT '',
  template TEXT NOT NULL DEFAULT '',
  success_test TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES campaigns(id),
  suggested_campaign_id TEXT REFERENCES campaigns(id),
  title TEXT NOT NULL DEFAULT '',
  interviewee TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  interviewer TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  source TEXT NOT NULL,
  input TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  user_speaker TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  duration_s REAL,
  started_at TEXT,
  created_by_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calls_campaign ON calls(campaign_id, occurred_at);
CREATE TABLE IF NOT EXISTS media (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  track TEXT NOT NULL,
  storage_key TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0,
  speaker TEXT NOT NULL DEFAULT '',
  offset_s REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (call_id, track)
);
-- Files that belong to a call but live elsewhere (camera, screen share, composite recordings in a meeting app's own
-- bucket): only their location and enough timing to line them up with the transcript. callnotes never reads, copies
-- or deletes the objects a uri points to. The one exception is a meeting's event log sent with an import: that is
-- stored by callnotes (storage_key set) and deleted with the call.
CREATE TABLE IF NOT EXISTS external_media (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  speaker TEXT NOT NULL DEFAULT '',
  uri TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT '',
  offset_s REAL NOT NULL,
  duration_s REAL,
  started_at TEXT,
  bytes INTEGER,
  meta TEXT,
  storage_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS external_media_call ON external_media(call_id, offset_s);
CREATE TABLE IF NOT EXISTS media_chunks (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  track TEXT NOT NULL,
  n INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (call_id, track, n)
);
CREATE TABLE IF NOT EXISTS segments (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  start REAL,
  end REAL,
  speaker TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  PRIMARY KEY (call_id, idx)
);
CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(text, call_id UNINDEXED, idx UNINDEXED);
CREATE TABLE IF NOT EXISTS summaries (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  model TEXT NOT NULL,
  campaign_id TEXT,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (call_id, version)
);
CREATE TABLE IF NOT EXISTS call_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  key_id TEXT
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(status, run_after);
-- OAuth for MCP clients (oauth.ts). A grant is one app connected by one person; it acts with that person's key.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'none',
  secret_hash TEXT,
  created_at TEXT NOT NULL,
  fetched_at TEXT
);
CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL REFERENCES keys(id),
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_host TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  grant_id TEXT
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
  kind TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
`;

// Columns added after the first release: [table, column, definition]. CREATE TABLE above already has them, so these
// only run on databases created before; ADD COLUMN keeps existing rows (with the default).
const ADDED_COLUMNS: [string, string, string][] = [
  ["media", "speaker", "TEXT NOT NULL DEFAULT ''"], // the person on a per-speaker track (input "speakers")
  ["media", "offset_s", "REAL NOT NULL DEFAULT 0"], // when that track starts, in seconds from the start of the call
  ["calls", "started_at", "TEXT"], // the exact instant the call started (ISO 8601): time 0 of the transcript
  ["calls", "external_id", "TEXT"], // the importing system's id for the call; an import with a known one is not repeated
];

function addMissingColumns(db: Database) {
  for (const [table, column, def] of ADDED_COLUMNS) {
    const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

export function openDb(path = config.dbPath): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  addMissingColumns(db);
  // After addMissingColumns, which adds the column to older databases. NULLs (calls without one) never collide.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS calls_external_id ON calls(external_id) WHERE external_id IS NOT NULL");
  return db;
}

export const now = () => new Date().toISOString();

export function newId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return `${prefix}_${Buffer.from(bytes).toString("base64url")}`;
}
