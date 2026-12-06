# callnotes

Record customer calls, get transcripts and summaries written against your research goals, and read them from your
own tools or an agent.

Self-hosted, one deployment per organization: bring your own transcription and LLM keys and an S3-compatible bucket.
Design: [DESIGN.md](DESIGN.md). Status: the server (API, MCP, import, transcribe, summarize, backups) and the Chrome extension
([extension/](extension/README.md)) work.

## Deploy
1. A small VM (a $6–12 droplet is enough) with Docker. Point a DNS A record at it; open only ports 80 and 443.
2. `git clone` this repo, `cp .env.example .env`, fill it in.
3. `docker compose up -d --build`. Caddy gets the TLS certificate for `DOMAIN`.
4. `docker compose exec server ./entrypoint.sh cli admin init` prints the admin key once.
5. Create keys for clients: `POST /keys {"name": "gtm-app", "scope": "integration"}` or
   `docker compose exec server ./entrypoint.sh cli keys create Sam recorder`.

With `S3_BUCKET` set, media goes to the bucket and Litestream streams the database there continuously. A new VM with
the same `.env` restores it on first start.

## API
`Authorization: Bearer <key>`. Keys: `admin` (everything), `integration` (everything but keys), `recorder` (list
campaigns, upload and edit its own calls).

| | |
|---|---|
| `GET/POST /projects`, `GET/PATCH /projects/:id` | Project: `name`, `context` |
| `GET/POST /campaigns`, `GET/PATCH /campaigns/:id` | Campaign: `project_id`, `name`, `goals`, `template`, `success_test`, `status` (`active`/`closed`) |
| `GET /calls?campaign=&project=&status=&since=&untagged=true` | Calls with `one_line` and success-test `verdict` |
| `POST /calls/import` | Backfill in one request. Multipart with `file` (one mixed recording), or `them` + `me`, or `transcript` text; JSON with `transcript` also works. Fields: `campaign_id`, `title`, `interviewee`, `company`, `interviewer`, `occurred_at`, `notes`, `source` |
| `POST /calls` → `PUT /calls/:id/media/:track/chunks/:n` → `POST /calls/:id/complete` | Chunked, resumable upload (the extension). `input`: `tracks` (`them`, `me`) or `mixed` |
| `GET/PATCH/DELETE /calls/:id` | Changing `campaign_id` re-summarizes against the new campaign |
| `GET /calls/:id/transcript?q=&context=&from=&to=&format=text` | Whole transcript, or only the parts matching `q` |
| `GET /calls/:id/summary` (`?all=true` for every version) | Structured summary |
| `POST /calls/:id/notes`, `POST /calls/:id/rerun {"step": "transcribe"\|"summarize"}` | |
| `GET /calls/:id/media/:track` | The audio |
| `GET /search?q=&campaign=&project=` | Full-text search across transcripts |
| `GET/POST /keys`, `DELETE /keys/:id` | Admin only |

Example backfill: `curl -H "Authorization: Bearer $KEY" -F campaign_id=cmp_… -F interviewee="Ada" -F occurred_at=2026-11-17 -F file=@call.m4a https://research.example.com/calls/import`.
Large videos: extract the audio first (`ffmpeg -i call.mp4 -vn -c:a copy call.m4a`).

## MCP
`POST /mcp` (Streamable HTTP, an integration or admin key as the Bearer token). Tools: `campaigns`, `calls`,
`call_summary`, `campaign_summaries` (every summary in a campaign, for synthesis), `transcript` (with `query` or
`from`/`to`), `search`, `add_note`. Claude Code:
`claude mcp add --transport http callnotes https://research.example.com/mcp --header "Authorization: Bearer $KEY"`.

## Develop
`cd server && bun install && bun test`. Run locally: `STORAGE=local bun src/index.ts`.
`bun test/live-summary.ts` runs one real summary (needs `ANTHROPIC_API_KEY`).

MIT.
