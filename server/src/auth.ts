import type { Database } from "bun:sqlite";
import { newId, now } from "./db";

export type Scope = "admin" | "integration" | "recorder";
export const SCOPES: Scope[] = ["admin", "integration", "recorder"];

export interface KeyRow {
  id: string;
  name: string;
  scope: Scope;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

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
