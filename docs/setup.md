# Setting up callnotes for an organization

One deployment per organization: its own server, bucket, keys and domain. Nothing is shared between deployments, so
deploy a second copy for a second organization rather than adding it to an existing one.

Written so a person or a coding agent can follow it top to bottom. Each step ends with a check.

## 0. What you need
| Thing | Notes |
|---|---|
| A Linux VM with a public IP | 1 vCPU / 2 GB RAM is enough (DigitalOcean $12, Lightsail, EC2 t4g.small, GCE e2-small). Ubuntu 24.04 |
| An S3-compatible bucket + a key for it | DigitalOcean Spaces, AWS S3, Cloudflare R2, or GCS with HMAC keys. Private bucket; key scoped to that bucket |
| A domain name you can add a DNS record to | e.g. `user-research.example.com` |
| A transcription key | ElevenLabs (default; `TRANSCRIBE_PROVIDER=elevenlabs`) or Deepgram |
| An Anthropic API key | For summaries. Default model `claude-opus-5-5` |

Costs: the VM and bucket (~$15–20/month), transcription per audio minute, and a few cents of Claude per call.

## 1. Server and bucket
Create the VM with your SSH key and install Docker. Example with DigitalOcean (`doctl` authenticated to the
organization's account):

```sh
doctl compute droplet create callnotes --region nyc3 --size s-1vcpu-2gb --image ubuntu-24-04-x64 \
  --ssh-keys <key id> --tag-names callnotes --wait \
  --user-data "$(printf '#!/bin/sh\ncurl -fsSL https://get.docker.com | sh\nfallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo \"/swapfile none swap sw 0 0\" >> /etc/fstab\n')"
doctl compute firewall create --name callnotes-web --tag-names callnotes \
  --inbound-rules "protocol:tcp,ports:22,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:80,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0" \
  --outbound-rules "protocol:tcp,ports:all,address:0.0.0.0/0,address:::/0 protocol:udp,ports:all,address:0.0.0.0/0,address:::/0 protocol:icmp,address:0.0.0.0/0,address:::/0"
```

Elsewhere: any VM works; open only ports 80, 443 and SSH. Install Docker with `curl -fsSL https://get.docker.com | sh`.

Bucket: create a private bucket and a key that can read and write only that bucket. For Spaces:
`doctl spaces keys create callnotes-server --grants 'bucket=<bucket>;permission=readwrite'` (create the bucket first,
e.g. `aws --endpoint-url https://nyc3.digitaloceanspaces.com s3 mb s3://<bucket>` with a temporary full-access key,
then delete that key).

Check: `ssh root@<ip> docker --version` works.

## 2. DNS
Add an A record for your domain pointing at the VM's IP (Route 53, Cloudflare, your registrar). With Cloudflare, use
"DNS only" (grey cloud) so the server can get its own certificate.

Check: `dig +short <domain>` prints the IP.

## 3. Install
On the VM:

```sh
git clone https://github.com/sb2702/callnotes.git /opt/callnotes
cd /opt/callnotes
cp .env.example .env && chmod 600 .env   # then fill it in (below)
docker compose up -d --build
```

`.env`: `DOMAIN`, `ORG_NAME` (shown to your team), the transcription key, `ANTHROPIC_API_KEY`, and the bucket (`S3_BUCKET`, `S3_ENDPOINT` (empty for
AWS, e.g. `https://nyc3.digitaloceanspaces.com`), `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`). Comments
must be on their own lines (Docker doesn't strip comments at the end of a line). Never commit `.env`.

Check: `curl https://<domain>/health` returns `{"ok":true}` (the certificate can take a minute), and
`docker compose logs server` shows `snapshot written` lines (the database is being backed up to the bucket).

## 4. Admin and team
```sh
docker compose exec server ./entrypoint.sh cli admin init
```
This prints two things, once:
- an **admin key**, for scripts and agents (the rest of this guide uses it as `$K`). Keep it out of git and chat logs.
- an **admin invite link** for the person who runs this. Send it to them; opening it signs them in to the dashboard
  (`https://<domain>/app`), where the **Connect** page sets up their extension and Claude in a couple of clicks.

Everyone else gets an invite from the dashboard's **Team** page (or `cli invite <name> [member|admin|integration]`).
An invite is a single-use link valid for 7 days; opening it gives that person their own key. Roles:
- **member**: a person. Records calls, reads everything, edits campaigns, uses MCP. Changes only their own calls.
- **admin**: a member who also manages the team.
- **integration**: an app or service (e.g. your own GTM dashboard): all data, no team management.

Revoke someone on the Team page; their calls stay. Keys are stored only as hashes.

## 5. Projects and campaigns
A **project** is what you're researching (a product, an idea) with standing context. A **campaign** is one round of
research: goals, an optional success test and summary template. Summaries are written against them, so put real
context in: what the product is, who it's for, what you already know.

```sh
K=<integration key>; U=https://<domain>
curl -s -H "Authorization: Bearer $K" -H 'Content-Type: application/json' $U/projects \
  -d '{"name": "Acme Cloud", "context": "What it is, who it is for, what we know so far..."}'
curl -s -H "Authorization: Bearer $K" -H 'Content-Type: application/json' $U/campaigns \
  -d '{"project_id": "prj_...", "name": "Customer discovery", "goals": "- Do teams ...\n- How painful ...", "success_test": "Continue if at least 4 of 10 teams ..."}'
```
Or do it in the dashboard: **New campaign** on the Campaigns page. Edit later there or with `PATCH /projects/:id` and
`PATCH /campaigns/:id` (`status: "closed"` hides a finished campaign from the
extension's list).

## 6. Backfill old calls
`scripts/backfill.sh` imports recordings (any audio or video; the audio is extracted with ffmpeg) and transcripts
(`.txt`, `.md`):

```sh
CALLNOTES_URL=$U CALLNOTES_KEY=$K scripts/backfill.sh --campaign cmp_... --date 2026-08-01 --interviewer Sam ~/calls/*.mp4
```
One file is one call. Use `--interviewee-from-filename` if files are named after the person. Each call takes about a
minute to process; check with `curl -H "Authorization: Bearer $K" $U/calls`. A failed call shows its error there
(for example, a recording with a silent audio track).

## 7. Extension and Claude for each person
Each person opens their invite link and follows the **Connect** page:
- **Chrome extension:** download the zip from the page (`https://<domain>/extension.zip`), unzip it, `chrome://extensions`
  → Developer mode → **Load unpacked**, then paste the connection link from the page into the extension's
  **Add server**. (Pasting the invite link itself into the extension also works, if they won't use the dashboard.)
  One extension can hold several organizations' servers; each call goes only to the one picked when recording starts.
  When the server has a newer extension, the popup says so.
- **Claude Code (MCP):** copy the `claude mcp add …` command from the page and run it in the project folder whose
  sessions should see this organization's calls. Other MCP clients: Streamable HTTP at `https://<domain>/mcp` with
  `Authorization: Bearer <key>`.
- **Claude on the web** (and the Claude desktop and mobile apps): in Claude, **Settings → Connectors → Add custom
  connector**, paste `https://<domain>/mcp`, then **Connect**. This site asks the person (signed in to the dashboard,
  or by pasting their key or invite link) to allow Claude, and sends them back. Claude then acts as that person; they
  can disconnect it on the Connect page, and revoking the person on the Team page disconnects it too. Nothing to set
  up on the server: the sign-in pages use `DOMAIN` (or `PUBLIC_URL`, if set). Other MCP clients that sign in with
  OAuth use the same URL.

Check: record a short test call; it appears in the dashboard's Calls page and reaches `done` within a minute or two.
Delete it from its page. For Claude on the web:
`curl -si -X POST https://<domain>/mcp | grep -i www-authenticate` shows a `resource_metadata` link, and
`curl -s https://<domain>/.well-known/oauth-authorization-server` shows `"issuer": "https://<domain>"`.

## Operating
- Update: `cd /opt/callnotes && git pull && docker compose up -d --build`.
- Logs: `docker compose logs --tail 100 server`.
- Backups: Litestream streams the SQLite database to the bucket continuously; media is in the bucket. A new VM with the
  same `.env` restores the database on first start.
- Re-summarize after changing a campaign's goals: `POST /calls/:id/rerun {"step": "summarize"}`.
