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
| One call | `GET /calls/:id`: metadata, `campaign`, `media`, `call_notes`, and `summary.data` (fields below) |
| Transcript | `GET /calls/:id/transcript` (`segments: [{start, end, speaker, text}]`), `?q=` for matches only, `?format=text` |
| Audio | `GET /calls/:id/media/them` / `me` / `mixed` (stream it through your server) |
| Search | `GET /search?q=&campaign=` → calls with highlighted snippets (`«match»`) |
| Retag / fix | `PATCH /calls/:id {campaign_id, interviewee, company, notes}`; `POST /calls/:id/notes {text}`; `POST /calls/:id/rerun {step}` |
| Untagged calls | `GET /calls?untagged=true`; each may have `suggested_campaign_id` |
| Team (admin key) | `GET /keys`, `DELETE /keys/:id`, `GET /invites`, `POST /invites {name, scope}` → `{url}`, `DELETE /invites/:id` |
| Org name, versions | `GET /info` (no key) |

`summary.data`: `one_line`, `summary_markdown`, `interviewee {name, company, role}`, `pains[]`, `workarounds[]`,
`requests[]`, `quotes[{text, speaker, at_seconds}]`, `willingness_to_pay`, `follow_ups[]`,
`success_test {verdict: fits|does_not_fit|unclear|not_applicable, reason}`.

## Staying up to date
Set `WEBHOOK_URL` on the callnotes server to get `POST {"event": "call.done" | "call.failed", "call_id": "..."}` when a
call finishes; or poll `GET /calls?since=<date>`.

## Agents
Your app's agents can use the MCP endpoint (`/mcp`, same keys) instead of the REST API: `campaigns`, `calls`,
`call_summary`, `campaign_summaries`, `transcript`, `search`, `add_note`.
