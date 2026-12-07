// callnotes admin CLI. In Docker: docker compose exec server bun src/cli.ts <command>
import { createInvite, createKey, hasAnyAdmin, listKeys, revokeKey, SCOPES, type Scope } from "./auth";
import { config } from "./config";
import { openDb } from "./db";

const [cmd, sub, ...rest] = process.argv.slice(2);
const db = openDb();
const usage = `usage:
  admin init                         create the first admin key (once), plus an admin invite link for a person
  invite <name> [member|admin|integration]   a single-use link (7 days) that sets someone up
  keys list
  keys create <name> <${SCOPES.join("|")}>
  keys revoke <key id>`;

if (cmd === "admin" && sub === "init") {
  if (hasAnyAdmin(db)) {
    console.error("An admin key already exists. Create more with `keys create <name> admin`.");
    process.exit(1);
  }
  const { key, secret } = createKey(db, "admin", "admin");
  const { token } = createInvite(db, "Admin", "admin", "setup");
  console.log(`Admin key ${key.id} (shown once, for scripts and agents; store it now):\n${secret}`);
  console.log(`\nAdmin invite for a person (opens the dashboard, single use, 7 days):\n${config.publicUrl}/join/${token}`);
} else if (cmd === "invite" && sub) {
  const scope = (rest[0] ?? "member") as Scope;
  const { invite, token } = createInvite(db, sub, scope, "cli");
  console.log(`${invite.scope} invite for ${invite.name}, valid until ${invite.expires_at.slice(0, 10)}:\n${config.publicUrl}/join/${token}`);
} else if (cmd === "keys" && sub === "list") {
  console.table(listKeys(db));
} else if (cmd === "keys" && sub === "create" && rest.length === 2) {
  const { key, secret } = createKey(db, rest[0], rest[1] as Scope);
  console.log(`${key.scope} key ${key.id} for ${key.name} (shown once):\n${secret}`);
} else if (cmd === "keys" && sub === "revoke" && rest.length === 1) {
  console.log(revokeKey(db, rest[0]) ? `revoked ${rest[0]}` : "not found or already revoked");
} else {
  console.error(usage);
  process.exit(1);
}
