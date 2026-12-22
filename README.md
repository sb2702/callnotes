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
- **Agents.** MCP tools: `campaigns`, `calls`, `call_summary`, `campaign_summaries` (for synthesis across a campaign),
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
| `POST /calls/import` | One request: multipart with `file` (one mixed recording), or `them` + `me`, or `speakers` (one file per named person, below), or `transcript` text (JSON also works). Fields: `campaign_id`, `title`, `interviewee`, `company`, `interviewer`, `occurred_at`, `notes`, `source` |
| `POST /calls` → `PUT /calls/:id/media/:track/chunks/:n` → `POST /calls/:id/complete` | Chunked, resumable upload (the extension). `input`: `tracks` (`them`, `me`) or `mixed` |
| `GET/PATCH/DELETE /calls/:id` | Changing `campaign_id` re-summarizes against the new campaign |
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

### Per-speaker tracks
For apps that record each participant separately (a meeting app with its own media server): one audio file per
person, each transcribed without diarization, labelled with that person's name and merged by time. Send every file as
its own part, plus a `speakers` field: a JSON array of `{"file": "<part name>", "name": "<display name>", "offset":
<seconds from the start of the meeting, optional, default 0>}`, one entry per file part. Names are unique within a
call; up to 50 tracks. A track with no speech (someone who never talked) is skipped; the call fails only if all are
silent. If `interviewer` matches a name, that person is our side (`user_speaker`). Use `--form-string` for the JSON so
curl doesn't read `;` or `@` in names.

```sh
curl -X POST https://callnotes.example.com/calls/import -H "Authorization: Bearer $KEY" \
  -F campaign_id=cmp_... -F title="Weekly sync" -F occurred_at=2026-12-22T15:00:00Z -F interviewer="Alice Smith" \
  -F a=@alice.ogg -F b=@bob.ogg -F c=@carol.ogg \
  --form-string 'speakers=[{"file":"a","name":"Alice Smith"},{"file":"b","name":"Bob","offset":42.5},{"file":"c","name":"Carol"}]'
```

The whole request must fit in `MAX_UPLOAD_MB` (default 512; the bundled Caddyfile allows 600 MB); the server holds it
in memory while storing the files.

## Develop
`cd server && bun install && bun test`. Locally: `STORAGE=local TRANSCRIBE_PROVIDER=fake LLM_PROVIDER=fake bun src/index.ts`.
Extension end-to-end test: `python3 extension/test/e2e.py` (Playwright, ffmpeg). One real summary:
`bun server/test/live-summary.ts` (needs `ANTHROPIC_API_KEY`).

Getting consent to record is the user's responsibility; callnotes doesn't enforce it.

MIT licensed.
