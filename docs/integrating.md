# Integrating callnotes into your own app

For a team that already has an internal dashboard (a GTM app, an admin panel) and wants research calls in it. callnotes
stays the system of record; your app reads and writes through the REST API.

## Auth
Create an **integration** key (dashboard → Team → invite with role Integration, open the link once, copy the key from
Connect; or `cli keys create my-app integration`). Keep it on your app's server (an environment secret) and call
callnotes from there: never send it to browsers. To manage people from your app (invites, revoking), use an **admin**
key the same way.

Every request: `Authorization: Bearer <key>`. Errors are `{"error": "..."}` with a 4xx/5xx status.

## What an app usually needs
| Screen | Calls |
|---|---|
| Campaign list | `GET /projects`, `GET /campaigns` (each has `call_count`, `status`) |
| Edit goals | `PATCH /campaigns/:id {goals, success_test, template, status}`; `PATCH /projects/:id {context}` |
| New campaign | `POST /projects {name, context}`, `POST /campaigns {project_id, name, goals, success_test}` |
| Calls in a campaign | `GET /calls?campaign=<id>`: newest first, each with `one_line`, `verdict`, `status`, `interviewee`, `company`, `occurred_at` |
| One call | `GET /calls/:id`: metadata (incl. `started_at`), `campaign`, `media`, `external_media`, `call_notes`, and `summary.data` (fields below) |
| Transcript | `GET /calls/:id/transcript` (`segments: [{start, end, speaker, text}]`), `?q=` for matches only, `?format=text` |
| Audio | `GET /calls/:id/media/them` / `me` / `mixed`, or `s01`, `s02`, … for per-speaker calls (each `media` entry has `track`, `speaker`, `offset_s`); stream it through your server |
| Search | `GET /search?q=&campaign=` → calls with highlighted snippets (`«match»`) |
| Retag / fix | `PATCH /calls/:id {campaign_id, interviewee, company, notes}`; `POST /calls/:id/notes {text}`; `POST /calls/:id/rerun {step}` |
| Untagged calls | `GET /calls?untagged=true`; each may have `suggested_campaign_id` |
| Team (admin key) | `GET /keys`, `DELETE /keys/:id`, `GET /invites`, `POST /invites {name, scope}` → `{url}`, `DELETE /invites/:id` |
| Org name, versions | `GET /info` (no key) |

`summary.data`: `one_line`, `summary_markdown`, `interviewee {name, company, role}`, `pains[]`, `workarounds[]`,
`requests[]`, `quotes[{text, speaker, at_seconds}]`, `willingness_to_pay`, `follow_ups[]`,
`success_test {verdict: fits|does_not_fit|unclear|not_applicable, reason}`.

## Sending recordings
`POST /calls/import` takes a whole call in one request (multipart): `file` (one mixed recording, diarized), `them` +
`me` (two tracks), or `transcript` text, plus `campaign_id`, `title`, `occurred_at`, `interviewer`, `notes`.

**One file per person** (a meeting app that records each participant separately): send each file as its own part and
a `speakers` JSON field listing every part once, `[{"file": "<part name>", "name": "<display name>", "offset": <seconds
from the start of the meeting; optional, default 0>}]`. Each file is transcribed without diarization, its lines get
the person's name and are shifted by the offset, and all tracks are merged by time. One person in several files (a
rejoin) sends each with the same name; every file part is listed once; at most 50 tracks; offsets ≥ 0; anything else
is a 400 with the reason. Tracks with no speech are skipped (the call fails only if every track is silent). If `interviewer` is one of the names, that person is our side; nothing
assumes an interviewee, so internal meetings work too. The request must fit in `MAX_UPLOAD_MB` (default 512).

**Send it once, safely:** add `external_id`, your own stable id for the call (≤ 200 characters, e.g.
`meet:<org>/<recording id>`). A repeat with the same `external_id` returns the existing call with 200 instead of
creating a second one (201), so retrying after a lost response is safe.

```sh
curl -X POST https://callnotes.example.com/calls/import -H "Authorization: Bearer $KEY" \
  -F campaign_id=cmp_... -F title="Weekly sync" -F occurred_at=2026-12-22T15:00:00Z \
  -F a=@alice.ogg -F b=@bob.ogg \
  --form-string 'speakers=[{"file":"a","name":"Alice Smith"},{"file":"b","name":"Bob","offset":42.5}]'
```

From Node:
```js
const form = new FormData();
form.append("campaign_id", campaignId);
form.append("title", "Weekly sync");
const speakers = tracks.map((t, i) => {
  form.append(`t${i}`, new Blob([t.bytes], { type: "audio/ogg" }), `t${i}.ogg`);
  return { file: `t${i}`, name: t.name, offset: t.offsetSeconds };
});
form.append("speakers", JSON.stringify(speakers));
await fetch(`${CALLNOTES_URL}/calls/import`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
```

**Video and the meeting's event log** (files that stay in your own bucket): add `started_at` (the exact instant the
meeting started, ISO 8601 with milliseconds and a timezone) and an `external_media` JSON list. Transcript times,
speaker offsets and every file's `offset_s` are all seconds from `started_at`, so the point in a file that matches a
transcript line is `line start − offset_s`. Each entry: `kind` (`camera` | `screen` | `composite` | `audio` |
`timeline` | `other`), `uri` (`s3://…` or `https://…`), `offset_s` (may be negative), and optional `speaker` (matching
a speaker name), `content_type`, `duration_s`, `started_at`, `bytes`, `meta` (JSON object, ≤ 4 KB); up to 200 per call.
callnotes stores only these rows and never touches the objects, even when the call is deleted. A `timeline` part
(NDJSON, ≤ 5 MB) is the exception: callnotes stores it, lists it as kind `timeline` with a `uri` of
`GET /calls/:id/timeline`, and deletes it with the call. Files that finish later: `POST /calls/:id/external-media`
with one object or a list; remove one with `DELETE /calls/:id/external-media/:mid`. Bad input is a 400 naming the field.

```sh
curl -X POST https://callnotes.example.com/calls/import -H "Authorization: Bearer $KEY" \
  -F campaign_id=cmp_... -F title="Weekly sync" --form-string started_at=2026-12-22T15:00:03.250Z \
  -F a=@alice.webm -F b=@bob.webm -F timeline=@timeline.ndjson \
  --form-string 'speakers=[{"file":"a","name":"Alice"},{"file":"b","name":"Bob","offset":42.5}]' \
  --form-string 'external_media=[{"kind":"screen","speaker":"Alice","uri":"s3://meet-recordings/r1/alice-screen.webm","content_type":"video/webm","offset_s":56.75,"duration_s":600}]'

# later, when Bob's camera file is ready
curl -X POST https://callnotes.example.com/calls/call_.../external-media -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"kind":"camera","speaker":"Bob","uri":"s3://meet-recordings/r1/bob-camera.webm","offset_s":42.5,"duration_s":1800}'
```

## Staying up to date
Set `WEBHOOK_URL` on the callnotes server to get `POST {"event": "call.done" | "call.failed", "call_id": "..."}` when a
call finishes; or poll `GET /calls?since=<date>`.

## Agents
Your app's agents can use the MCP endpoint (`/mcp`, same keys) instead of the REST API: `campaigns`, `calls`,
`call_summary` (includes external files with kind, speaker, offset, duration and uri), `campaign_summaries`, `transcript`, `search`, `add_note`.
