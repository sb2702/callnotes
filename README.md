# callnotes

Self-hosted customer-research calls. Record a call (Chrome extension) or import an old one, and callnotes transcribes
it, summarizes it against the research goals of the campaign it belongs to, and serves it to your tools and agents
over a REST API and MCP.

- **One deployment per organization.** Your own server, bucket, transcription and LLM keys. Separate organizations get
  separate deployments, so nothing is shared.
- **Projects and campaigns.** A project holds standing context; a campaign holds research goals, an optional success
  test and summary template. Each summary covers pains, workarounds, requests, verbatim quotes with timestamps,
  willingness to pay, follow-ups, a verdict against the success test and what the call didn't answer.
- **Chrome extension.** Records the call tab and your mic as two tracks (so speakers are known without diarization) and
  uploads while you talk; survives network drops and crashes.
- **Agents.** MCP tools: `campaigns`, `calls`, `call_summary`, `campaign_summaries` (for synthesis across a campaign),
  `transcript` (search within a call), `search`, `add_note`.
- **Small.** One Docker image (Bun + TypeScript + SQLite), Caddy for HTTPS, Litestream backing the database up to the
  same bucket as the audio. ElevenLabs or Deepgram for transcription, Claude for summaries.

**Set it up:** [docs/setup.md](docs/setup.md) (written so a coding agent can follow it).
Design: [DESIGN.md](DESIGN.md). Extension: [extension/README.md](extension/README.md).

## API
`Authorization: Bearer <key>`. Keys: `admin` (everything), `integration` (everything but keys), `recorder` (list
campaigns, upload and edit its own calls).

| | |
|---|---|
| `GET/POST /projects`, `GET/PATCH /projects/:id` | Project: `name`, `context` |
| `GET/POST /campaigns`, `GET/PATCH /campaigns/:id` | Campaign: `project_id`, `name`, `goals`, `template`, `success_test`, `status` (`active`/`closed`) |
| `GET /calls?campaign=&project=&status=&since=&untagged=true` | Calls with `one_line` and success-test `verdict` |
| `POST /calls/import` | One request: multipart with `file` (one mixed recording), or `them` + `me`, or `transcript` text (JSON also works). Fields: `campaign_id`, `title`, `interviewee`, `company`, `interviewer`, `occurred_at`, `notes`, `source` |
| `POST /calls` → `PUT /calls/:id/media/:track/chunks/:n` → `POST /calls/:id/complete` | Chunked, resumable upload (the extension). `input`: `tracks` (`them`, `me`) or `mixed` |
| `GET/PATCH/DELETE /calls/:id` | Changing `campaign_id` re-summarizes against the new campaign |
| `GET /calls/:id/transcript?q=&context=&from=&to=&format=text` | Whole transcript, or only the parts matching `q` |
| `GET /calls/:id/summary` (`?all=true` for every version) | Structured summary |
| `POST /calls/:id/notes`, `POST /calls/:id/rerun {"step": "transcribe"\|"summarize"}` | |
| `GET /calls/:id/media/:track` | The audio |
| `GET /search?q=&campaign=&project=` | Full-text search across transcripts |
| `GET/POST /keys`, `DELETE /keys/:id`, `GET /me` | Keys (admin only), and who a key belongs to |
| `POST /mcp` | MCP (Streamable HTTP); integration or admin key |

## Develop
`cd server && bun install && bun test`. Locally: `STORAGE=local TRANSCRIBE_PROVIDER=fake LLM_PROVIDER=fake bun src/index.ts`.
Extension end-to-end test: `python3 extension/test/e2e.py` (Playwright, ffmpeg). One real summary:
`bun server/test/live-summary.ts` (needs `ANTHROPIC_API_KEY`).

Getting consent to record is the user's responsibility; callnotes doesn't enforce it.

MIT licensed.
