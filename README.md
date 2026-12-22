# callnotes

Self-hosted customer-research calls. Record a call (Chrome extension) or import an old one, and callnotes transcribes
it, summarizes it against the research goals of the campaign it belongs to, and serves it to your tools and agents
over a REST API and MCP.

- **One deployment per organization.** Your own server, bucket, transcription and LLM keys. Separate organizations get
  separate deployments, so nothing is shared.
- **Projects and campaigns.** A project holds standing context; a campaign holds research goals, an optional success
  test and summary template. Each summary covers pains, workarounds, requests, verbatim quotes with timestamps,
  willingness to pay, follow-ups, a verdict against the success test and what the call didn't answer.
- **Team setup in a link.** Admins invite people from the dashboard; the invite link signs them in and gives them
  copy-paste setup for the extension and Claude (MCP): Claude Code with a key, Claude on the web as a custom
  connector that signs in. Roles: admin, member, integration (apps).
- **Dashboard** at `/app`: campaigns and goals, calls with summary, transcript search and audio, team.
- **Chrome extension.** Records the call tab and your mic as two tracks (so speakers are known without diarization) and
  uploads while you talk; survives network drops and crashes.
- **Agents.** MCP tools: `campaigns`, `calls`, `call_summary` (also lists a call's external recordings and offsets), `campaign_summaries` (for synthesis across a campaign),
  `transcript` (search within a call), `search`, `add_note`.
- **Small.** One Docker image (Bun + TypeScript + SQLite), Caddy for HTTPS, Litestream backing the database up to the
  same bucket as the audio. ElevenLabs or Deepgram for transcription, Claude for summaries.

**Set it up:** [docs/setup.md](docs/setup.md) (written so a coding agent can follow it).
**Use it from your own app:** [docs/integrating.md](docs/integrating.md).
Design: [DESIGN.md](DESIGN.md). Extension: [extension/README.md](extension/README.md).

## API
`Authorization: Bearer <key>`. Keys: `admin` (everything), `integration` (apps: all data, no team), `member` (a person:
reads everything, edits campaigns, changes only their own calls), `recorder` (upload-only).

| | |
|---|---|
| `GET/POST /projects`, `GET/PATCH /projects/:id` | Project: `name`, `context` |
| `GET/POST /campaigns`, `GET/PATCH /campaigns/:id` | Campaign: `project_id`, `name`, `goals`, `template`, `success_test`, `status` (`active`/`closed`) |
| `GET /calls?campaign=&project=&status=&since=&untagged=true` | Calls with `one_line` and success-test `verdict` |
| `POST /calls/import` | One request: multipart with `file` (one mixed recording), or `them` + `me`, or `speakers` (one file per named person, below), or `transcript` text (JSON also works). Fields: `campaign_id`, `title`, `interviewee`, `company`, `interviewer`, `occurred_at`, `started_at`, `notes`, `source`; optional `external_media` and `timeline` with any input (below), and `external_id` (below). A repeat with a known `external_id` returns that call with 200 instead of 201 |
| `POST /calls` → `PUT /calls/:id/media/:track/chunks/:n` → `POST /calls/:id/complete` | Chunked, resumable upload (the extension). `input`: `tracks` (`them`, `me`) or `mixed` |
| `GET/PATCH/DELETE /calls/:id` | Changing `campaign_id` re-summarizes against the new campaign. `GET` includes `external_media` |
| `POST /calls/:id/external-media`, `DELETE /calls/:id/external-media/:mid` | Add external files (one object or a list) or remove one (below) |
| `GET /calls/:id/timeline` | The meeting's event log stored with the import (NDJSON) |
| `GET /calls/:id/transcript?q=&context=&from=&to=&format=text` | Whole transcript, or only the parts matching `q` |
| `GET /calls/:id/summary` (`?all=true` for every version) | Structured summary |
| `POST /calls/:id/notes`, `POST /calls/:id/rerun {"step": "transcribe"\|"summarize"}` | |
| `GET /calls/:id/media/:track` | The audio (`them`, `me`, `mixed`, or `s01`, `s02`, … for speakers) |
| `GET /search?q=&campaign=&project=` | Full-text search across transcripts |
| `GET/POST /keys`, `DELETE /keys/:id`, `GET /me` | Keys (admin only), and who a key belongs to |
| `GET/POST /invites`, `DELETE /invites/:id` | Invites (admin). `POST /invites/:token/peek` and `/accept` need no key |
| `GET /info`, `GET /extension.zip`, `/app`, `/join/:token` | Public: org name and versions, the extension, the dashboard |
| `POST /mcp` | MCP (Streamable HTTP): a member, admin or integration key, or an OAuth access token |
| `GET /.well-known/oauth-protected-resource[/mcp]`, `GET /.well-known/oauth-authorization-server` | OAuth metadata for MCP clients (Claude on the web) |
| `GET /authorize`, `POST /token`, `POST /register` | OAuth 2.1: consent page, tokens (PKCE S256, rotated refresh tokens), dynamic client registration. Client ID metadata documents work too |
| `GET /oauth/grants` (`?all=true` admin), `DELETE /oauth/grants/:id` | Apps connected over OAuth: your own, or everyone's for an admin |

### Importing once: `external_id`
An integration that might send the same call twice (a retry after a timeout or a crash) passes its own id for the call
as `external_id` on `POST /calls/import`: free text up to 200 characters, unique within this deployment, e.g.
`meet:<org>/<recording id>`. If a call with that `external_id` exists, the import returns it with 200 and stores and
transcribes nothing; otherwise it creates the call as usual (201). Two copies sent at once still make one call. A
recorder key can't reach another key's call this way (409). `GET /calls/:id` returns `external_id`.

### Per-speaker tracks
For apps that record each participant separately (a meeting app with its own media server): one audio file per
person, each transcribed without diarization, labelled with that person's name and merged by time. Send every file as
its own part, plus a `speakers` field: a JSON array of `{"file": "<part name>", "name": "<display name>", "offset":
<seconds from the start of the meeting, optional, default 0>}`, one entry per file part. One person recorded in
several files (a rejoin, a new recording after a device change) sends each file with the same name: all their lines
carry that name, and the dashboard plays whichever of their files a line is in. Up to 50 tracks. A track with no speech (someone who never talked) is skipped; the call fails only if all are
silent. If `interviewer` matches a name, that person is our side (`user_speaker`). Use `--form-string` for the JSON so
curl doesn't read `;` or `@` in names.

```sh
curl -X POST https://callnotes.example.com/calls/import -H "Authorization: Bearer $KEY" \
  -F campaign_id=cmp_... -F title="Weekly sync" -F occurred_at=2026-12-22T15:00:00Z -F interviewer="Alice Smith" \
  -F a=@alice.ogg -F b=@bob.ogg -F c=@carol.ogg \
  --form-string 'speakers=[{"file":"a","name":"Alice Smith"},{"file":"b","name":"Bob","offset":42.5},{"file":"c","name":"Carol"}]'
```

### External media and the call's timeline
A meeting app may keep video (camera, screen share, a composite) in its own bucket. callnotes doesn't copy it: it keeps
a list of those files with enough timing to line them up with the transcript. **Every time in a call is seconds from
`started_at`** (the exact instant the call started, ISO 8601 with a timezone, e.g. `2026-12-22T15:00:03.250Z`):
transcript `start`/`end`, speaker `offset`s and external files' `offset_s`. So the frame of a screen share at the moment
a line was said is at `line start − file offset_s` into that file. `occurred_at` stays the free-text date shown in
lists (often date-only); it defaults to `started_at` when only that is sent. Set `started_at` on import or with
`PATCH /calls/:id`.

`external_media` (on import, multipart or JSON, with any input; or later with `POST /calls/:id/external-media`) is a
JSON array of objects: `kind` (required; `camera`, `screen`, `composite`, `audio`, `timeline` or `other`), `uri`
(required; `s3://bucket/key` or `https://`), `offset_s` (required; seconds from `started_at`, negative if the file
began earlier), and optional `speaker` (the speaker track's name when the file is a person's), `content_type`,
`duration_s`, `started_at` (the file's own start, ISO 8601), `bytes`, `meta` (a JSON object up to 4 KB). Up to 200
per call. callnotes never reads or deletes the objects these point to; deleting a call drops only its rows.

`timeline` (optional, import only): the meeting server's event log (`timeline.ndjson`: joins, leaves, screen share
start/stop, active speaker), as a file part or text field, up to 5 MB. callnotes stores it next to the call's audio,
lists it in `external_media` as kind `timeline` with `offset_s` 0 and a `uri` of `GET /calls/:id/timeline`, and deletes
it with the call.

```sh
curl -X POST https://callnotes.example.com/calls/import -H "Authorization: Bearer $KEY" \
  -F campaign_id=cmp_... -F title="Weekly sync" --form-string started_at=2026-12-22T15:00:03.250Z \
  -F a=@alice.webm -F b=@bob.webm -F timeline=@timeline.ndjson \
  --form-string 'speakers=[{"file":"a","name":"Alice"},{"file":"b","name":"Bob","offset":42.5}]' \
  --form-string 'external_media=[{"kind":"screen","speaker":"Alice","uri":"s3://meet-recordings/r1/alice-screen.webm","content_type":"video/webm","offset_s":56.75,"duration_s":600},{"kind":"camera","speaker":"Bob","uri":"s3://meet-recordings/r1/bob-camera.webm","content_type":"video/webm","offset_s":42.5}]'
```

The whole request must fit in `MAX_UPLOAD_MB` (default 512; the bundled Caddyfile allows 600 MB); the server holds it
in memory while storing the files.

## Develop
`cd server && bun install && bun test`. Locally: `STORAGE=local TRANSCRIBE_PROVIDER=fake LLM_PROVIDER=fake bun src/index.ts`.
Extension end-to-end test: `python3 extension/test/e2e.py` (Playwright, ffmpeg). One real summary:
`bun server/test/live-summary.ts` (needs `ANTHROPIC_API_KEY`).

Getting consent to record is the user's responsibility; callnotes doesn't enforce it.

MIT licensed.
