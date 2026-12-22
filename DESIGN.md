# callnotes: design

_2026-12-06. Server, MCP and extension built; Built-in UI not yet._

## Why
Customer discovery means many calls, then hours of re-listening and note-taking. callnotes does the manual part: a call
is recorded, transcribed and summarized against the goals of the research it belongs to, and the result is context any
tool or agent can read. Planning sessions then work from the calls instead of from memory.

It's open source so the same tool can serve organizations that must stay fully separate. It's a small personal tool,
not a platform.

## Principles
- **One deployment = one organization.** No multi-tenancy. Separation between organizations comes from separate
  servers, keys and buckets.
- **The server stores, transcribes, summarizes and searches.** Cross-call synthesis (turning many calls into a roadmap)
  happens in agent sessions that read calls over MCP, not in the server.
- **Everything is in the API.** The built-in UI and any organization's own dashboard are clients of the same API.
- Consent to record is the user's responsibility; the tool doesn't enforce it.
- Small: one container, SQLite, one or two providers per kind behind small adapters.

## Data model
- **Project**: standing context (what it is, who it's for, what we know). Markdown.
- **Campaign**: belongs to a project. Research goals, questions to answer, who we talk to, a summary template, an
  optional success test (e.g. "continue if ≥4 of 10 teams fit"), status `active | closed`.
- **Call**: belongs to a campaign (or untagged, with a suggested campaign). Date, interviewee name/company, source
  (`extension | upload | transcript`), notes, status `uploading → transcribing → summarizing → done | failed`.
- **Media**: the audio for a call: two tracks (`them`, `me`), one mixed file, or one track per named speaker (`s01`, …,
  each with the person's name and start offset). Stored in the bucket.
- **External media**: files of a call kept in another system's storage (camera, screen share, composite video): kind,
  speaker, uri, offset from the call's `started_at`, duration. Rows only; callnotes never copies or deletes them. A
  meeting's event log sent with the import is stored here and listed the same way.
- **Transcript**: timestamped segments with a speaker (`me`, `them`, or `speaker 1…n` for mixed audio, with the
  user's speaker editable).
- **Summary**: markdown plus structured fields: pains, current workarounds, quotes (with timestamps), requests,
  willingness to pay, follow-ups, and a score against the campaign's success test. Versioned; can be re-run.
- **Key**: API key, `admin | integration | recorder`, named, revocable.

## Pipeline
1. **Ingest**: chunks from the extension during the call, or a finished upload. Three input kinds:
   - two tracks (extension): transcribe each separately; speakers come from the track, no diarization.
   - one mixed audio/video file (old recordings): transcribe with diarization; the agent guesses which speaker is
     the user, editable.
   - an existing transcript or notes, no audio: skip to step 3.
2. **Transcribe**: provider adapter (Deepgram or ElevenLabs Scribe). Two-track transcripts are merged by timestamp.
   Language auto-detected.
3. **Summarize**: LLM adapter (Anthropic or OpenAI). Prompt = project context + campaign goals + template +
   transcript. If the call is untagged, the agent first suggests a campaign from the active ones.
4. **Notify**: optional webhook on `done`/`failed`.

Jobs run in-process from a SQLite-backed queue; failed steps can be retried from the API.

## Stack
- **Bun + TypeScript.** Runs TypeScript directly (no build step), built-in HTTP server and SQLite, one small image.
  The extension stays plain JS.
- **SQLite** (`bun:sqlite`, WAL mode) on the VM disk. Transcript search via SQLite FTS5.
- **Litestream** in the same container streams the database continuously to the bucket (point-in-time restore,
  works with any S3-compatible store). Restore on a fresh VM = `litestream restore`, then start.
- **Caddy** for TLS. Docker compose with two services: `server` (Bun + Litestream) and `caddy`.

## API (REST, JSON, `Authorization: Bearer <key>`)
- `GET/POST/PATCH /projects`, `/campaigns` (`?project=`)
- `GET /calls?campaign=&project=&status=&since=`; `GET/PATCH/DELETE /calls/:id` (retag, edit interviewee/notes)
- `POST /calls` create (metadata) → `PUT /calls/:id/media/:track/chunks/:n` → `POST /calls/:id/complete`
  (chunked, resumable; used by the extension and scripts alike)
- `POST /calls/import` one request: file or transcript text + metadata (for backfills)
- `GET /calls/:id/transcript` (`?q=` returns only matching segments with context); `GET /calls/:id/summary`
- `POST /calls/:id/rerun` (`transcribe | summarize`)
- `GET /search?q=&campaign=`
- `POST/GET/DELETE /keys` (admin)

Key scopes: **admin** everything incl. keys; **integration** everything except keys (dashboards, MCP);
**recorder** list projects/campaigns, create and upload calls, edit its own calls.

## MCP (`/mcp`, same keys, or OAuth: see below)
`campaigns(project?)`, `calls(campaign?)` (date, interviewee, verdict, one-line summary), `call_summary(call)`,
`campaign_summaries(campaign)` (all summaries in one document, for synthesis), `transcript(call, query?, from?, to?)`,
`search(text, campaign?)`, `add_note(call, text)`. Stateless Streamable HTTP with JSON responses; each tool calls the
REST API with the caller's key.

## OAuth for MCP clients
Claude on the web (a custom connector takes only a URL) and other clients that follow the MCP authorization spec sign
in with OAuth 2.1. callnotes is its own authorization server; identity is the dashboard sign-in, nothing external.
- **Discovery**: a 401 from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata=…` (RFC 9728); the
  authorization-server metadata (RFC 8414) has issuer = `PUBLIC_URL` (from `DOMAIN`).
- **Clients**: client ID metadata documents (an https `client_id` URL, fetched with SSRF guards, cached an hour) or
  dynamic registration (RFC 7591; rate-limited, unused registrations dropped after a day). Redirect URIs: https, or
  http on loopback with any port.
- **Consent**: `/authorize` is a page that uses the dashboard's key from localStorage and posts it as a Bearer header
  (no cookie, so no CSRF); it can't be framed, names the app (by its document's host, or "unverified name") and the
  host it returns to. Only exact registered redirect URIs are ever redirected to; anything else is shown on the page.
- **Tokens**: a **grant** (one app connected by one person) points at that person's key row; codes (2 min, single
  use, PKCE S256), access tokens (1 h) and refresh tokens (30 days, rotated; reuse revokes the grant) are stored as
  hashes. Access tokens work only at `/mcp` (audience = the `/mcp` resource, RFC 8707), never at the REST API, and
  stop working when the grant or the person's key is revoked. Redirects carry `iss` (RFC 9207).

## Chrome extension
Grown from an existing personal recorder (MV3, tabCapture + offscreen MediaRecorder, `them`/`me` tracks as Opus WebM,
10 s chunks buffered in IndexedDB so a crash loses nothing).
- **Servers**: the options page holds one or more servers (name, URL, recorder key). The popup shows which server
  you're recording to. One extension, because only one extension can capture a tab at a time.
- **Before recording**: pick the campaign (defaults to the last used), interviewee, optional note. Can be changed
  during or after the call.
- **Upload**: chunks go to the server during the call and are deleted locally only once the server has them.
- **Install**: load unpacked, or an unlisted Chrome Web Store listing for other people.
- Later: a connect flow (enter URL, sign in on the server, key returned via `launchWebAuthFlow`) instead of pasting
  a key. A per-organization build (fixed name, icon, URL) is one build flag if ever needed.

## Built-in UI
Minimal, for organizations without their own dashboard: campaigns, calls, transcript + summary, edit project and
campaign context, keys.

## Deploy
1. Any VM (a $6–12 droplet is enough). Docker; clone; fill `.env`; `docker compose up -d`.
2. DNS A record for the domain → the VM's IP. Firewall: 80 and 443 only (SSH via VPN or restricted).
3. Caddy (in the compose file) gets the TLS certificate.
4. `docker compose exec server callnotes admin init` prints the admin key once.

`.env`: `DOMAIN`, `TRANSCRIBE_PROVIDER` + key, `LLM_PROVIDER` + key + model, `S3_ENDPOINT`, `S3_BUCKET`, `S3_KEY`,
`S3_SECRET` (AWS S3, DigitalOcean Spaces, Cloudflare R2, GCS interop; or `STORAGE=local`), `WEBHOOK_URL`
(optional). SQLite lives on the VM disk; Litestream replicates it to the bucket.

## Open questions
- Users per instance: personal recorder keys are enough for a few people; real sign-in only if that grows.
- Audio retention: keep, or delete N days after transcription and keep text only.
- Project/campaign context: edited here only, or also pushed from an organization's own tooling (API supports both).

## Order of work
1. ✅ Server: data model, import endpoint, transcribe + summarize, API, keys, Litestream backups. Backfill old calls through `/calls/import`.
   ElevenLabs + Claude verified on a real 30-minute call; Deepgram not yet.
2. ✅ MCP.
3. ✅ Extension: servers, campaign picker, upload during the call, crash/offline recovery (`extension/`).
4. Built-in UI.
