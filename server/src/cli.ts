// callnotes admin CLI. In Docker: docker compose exec server bun src/cli.ts <command>
import { createKey, hasAnyAdmin, listKeys, revokeKey, SCOPES, type Scope } from "./auth";
import { openDb } from "./db";

const [cmd, sub, ...rest] = process.argv.slice(2);
const db = openDb();
const usage = `usage:
  admin init                         create the first admin key (once)
  keys list
  keys create <name> <${SCOPES.join("|")}>
  keys revoke <key id>`;

if (cmd === "admin" && sub === "init") {
  if (hasAnyAdmin(db)) {
    console.error("An admin key already exists. Create more with `keys create <name> admin`.");
    process.exit(1);
  }
  const { key, secret } = createKey(db, "admin", "admin");
  console.log(`Admin key ${key.id} (shown once, store it now):\n${secret}`);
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
