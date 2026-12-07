import type { Database } from "bun:sqlite";
import { newId, now } from "./db";

// admin: everything incl. people. integration: apps (all data, no people). member: a person (reads everything, records
// and edits their own calls, edits campaigns, MCP). recorder: upload-only (older setups).
export type Scope = "admin" | "integration" | "member" | "recorder";
export const SCOPES: Scope[] = ["admin", "integration", "member", "recorder"];

export interface KeyRow {
  id: string;
  name: string;
  scope: Scope;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

/** Creates a key and returns the secret once; only its hash is stored. */
export function createKey(db: Database, name: string, scope: Scope): { key: KeyRow; secret: string } {
  if (!SCOPES.includes(scope)) throw new Error(`scope must be one of ${SCOPES.join(", ")}`);
  const secret = "cn_" + Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  const id = newId("key");
  db.query(
    "INSERT INTO keys (id, name, scope, hash, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, name, scope, sha256(secret), secret.slice(0, 7), now());
  return { key: getKey(db, id)!, secret };
}

export function getKey(db: Database, id: string): KeyRow | null {
  return db
    .query<KeyRow, [string]>(
      "SELECT id, name, scope, prefix, created_at, last_used_at, revoked_at FROM keys WHERE id = ?",
    )
    .get(id);
}

export function listKeys(db: Database): KeyRow[] {
  return db
    .query<KeyRow, []>(
      "SELECT id, name, scope, prefix, created_at, last_used_at, revoked_at FROM keys ORDER BY created_at",
    )
    .all();
}

export function revokeKey(db: Database, id: string): boolean {
  return db.query("UPDATE keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id).changes > 0;
}

export function authenticate(db: Database, req: Request): KeyRow | null {
  const header = req.headers.get("authorization") ?? "";
  const secret = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!secret) return null;
  const row = db
    .query<KeyRow & { hash: string }, [string]>(
      "SELECT id, name, scope, prefix, created_at, last_used_at, revoked_at FROM keys WHERE hash = ? AND revoked_at IS NULL",
    )
    .get(sha256(secret));
  if (row) db.query("UPDATE keys SET last_used_at = ? WHERE id = ?").run(now(), row.id);
  return row;
}

export function hasAnyAdmin(db: Database): boolean {
  return !!db.query("SELECT 1 FROM keys WHERE scope = 'admin' AND revoked_at IS NULL").get();
}

// ---------- invites: single-use links that become a key when accepted ----------

export interface InviteRow {
  id: string;
  name: string;
  scope: Scope;
  created_by: string;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  key_id: string | null;
}

const INVITE_DAYS = 7;

export function createInvite(db: Database, name: string, scope: Scope, createdBy: string): { invite: InviteRow; token: string } {
  if (!SCOPES.includes(scope)) throw new Error(`scope must be one of ${SCOPES.join(", ")}`);
  if (!name.trim()) throw new Error("name is required");
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url");
  const id = newId("inv");
  const expires = new Date(Date.now() + INVITE_DAYS * 86400_000).toISOString();
  db.query(
    "INSERT INTO invites (id, token_hash, name, scope, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, sha256(token), name.trim(), scope, createdBy, now(), expires);
  return { invite: getInvite(db, id)!, token };
}

export const getInvite = (db: Database, id: string) =>
  db.query<InviteRow, [string]>("SELECT id, name, scope, created_by, created_at, expires_at, accepted_at, key_id FROM invites WHERE id = ?").get(id);

export const listInvites = (db: Database) =>
  db.query<InviteRow, []>("SELECT id, name, scope, created_by, created_at, expires_at, accepted_at, key_id FROM invites ORDER BY created_at DESC").all();

export const deleteInvite = (db: Database, id: string) =>
  db.query("DELETE FROM invites WHERE id = ? AND accepted_at IS NULL").run(id).changes > 0;

/** Looks up an open invite by its token (for the join page), without accepting it. */
export function peekInvite(db: Database, token: string): InviteRow | null {
  return db
    .query<InviteRow, [string, string]>(
      "SELECT id, name, scope, created_by, created_at, expires_at, accepted_at, key_id FROM invites WHERE token_hash = ? AND accepted_at IS NULL AND expires_at > ?",
    )
    .get(sha256(token), now());
}

/** Accepts an invite once: creates the key and returns its secret. */
export function acceptInvite(db: Database, token: string): { key: KeyRow; secret: string } | null {
  return db.transaction(() => {
    const inv = peekInvite(db, token);
    if (!inv) return null;
    const { key, secret } = createKey(db, inv.name, inv.scope);
    db.query("UPDATE invites SET accepted_at = ?, key_id = ? WHERE id = ?").run(now(), key.id, inv.id);
    return { key, secret };
  })();
}
