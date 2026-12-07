# For agents working on or deploying callnotes

- **Deploying for an organization:** follow [docs/setup.md](docs/setup.md) step by step and run each step's check
  before moving on. Ask the human for anything you can't get yourself: the cloud account or CLI login, the domain and
  where its DNS is managed, the transcription and Anthropic keys, and who should get recorder keys.
- **One deployment per organization.** Never point an organization's tools, keys or MCP at another organization's
  server, and never copy calls between deployments.
- **Secrets:** `.env` lives only on the server (`chmod 600`). Give people access with **invite links**
  (`cli invite <name> member`), not raw keys: the link sets them up in their browser, so their key never passes through
  chat, git or issue trackers. Keys are shown once; if one is lost, revoke it and send a new invite.
- **Seeding campaigns:** project context and campaign goals drive every summary. Write them from the organization's own
  docs (what the product is, who it's for, what they want to learn), and confirm them with the human.
- **Changing the code:** `cd server && bun test` and `bunx tsc --noEmit` must pass; for extension changes run
  `python3 extension/test/e2e.py`. Keep it small: plain TypeScript, SQLite, few dependencies.
