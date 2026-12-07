// OAuth 2.1 for MCP clients (Claude on the web, other clients that follow the MCP authorization spec).
// callnotes is its own authorization server: a person signed in to the dashboard approves an app on /authorize, and
// the app gets short-lived access tokens (refreshable, rotated) that act as that person's key, at /mcp only.
// Clients identify themselves with a client ID metadata document (an https URL) or by dynamic registration.
// Every secret (code, access token, refresh token, client secret) is stored only as a hash, like keys.
import type { Database } from "bun:sqlite";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getKey, sha256, type KeyRow, type Scope } from "./auth";
import { config } from "./config";
import { newId, now } from "./db";

export const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 86400;
const CODE_TTL_S = 120;
const REFRESH_REUSE_GRACE_MS = 30_000;
const CIMD_TTL_MS = 3600_000;
/** Roles that may connect an app (recorder keys only upload). */
export const OAUTH_SCOPES: Scope[] = ["admin", "member", "integration"];

const base = () => config.publicUrl;
export const resourceUrl = () => `${base()}/mcp`;
export const metadataUrl = () => `${base()}/.well-known/oauth-protected-resource/mcp`;
/** The WWW-Authenticate value on a 401 from /mcp (RFC 9728 section 5.1). */
export const challenge = (error?: string) =>
  `Bearer resource_metadata="${metadataUrl()}"${error ? `, error="${error}"` : ""}`;

const rand = (bytes = 32) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
const at = (secondsFromNow: number) => new Date(Date.now() + secondsFromNow * 1000).toISOString();
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

// ---------- clients ----------

export interface Client {
  id: string;
  kind: "cimd" | "dcr";
  name: string;
  redirect_uris: string[];
  auth_method: "none" | "client_secret_post" | "client_secret_basic";
  secret_hash: string | null;
  fetched_at: string | null;
}

const isLoopbackHost = (h: string) => h === "127.0.0.1" || h === "[::1]" || h === "localhost";

/** https, or http on a loopback host (native apps, RFC 8252). No fragments, no credentials, bounded length. */
export function validRedirectUri(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 512 || u.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 section 7.3; Claude Code needs localhost too). */
export function redirectMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !isLoopbackHost(r.hostname)) return false;
  return registered.some((x) => {
    try {
      const u = new URL(x);
      return u.protocol === "http:" && u.hostname === r.hostname && u.pathname === r.pathname && u.search === r.search;
    } catch {
      return false;
    }
  });
}

const rowToClient = (row: any): Client => ({ ...row, redirect_uris: JSON.parse(row.redirect_uris) });
const storedClient = (db: Database, id: string): Client | null => {
  const row = db.query("SELECT * FROM oauth_clients WHERE id = ?").get(id);
  return row ? rowToClient(row) : null;
};

const isCimdId = (id: string) => id.startsWith("https://");

/** Refuses addresses a metadata fetch must never reach (SSRF): loopback, private, link-local, CGNAT, multicast. */
export function isPublicAddress(ip: string): boolean {
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)));
  }
  const v6 = ip.toLowerCase();
  return !(v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("ff") || v6.startsWith("64:ff9b"));
}

/** Fetches a client ID metadata document (draft-ietf-oauth-client-id-metadata-document). Replaceable in tests. */
export const deps = {
  async fetchClientDocument(url: string): Promise<unknown> {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => !isPublicAddress(a.address))) throw new Error("client_id host is not public");
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } });
    if (res.status !== 200) throw new Error(`client_id document returned HTTP ${res.status}`);
    const reader = res.body!.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) {
        reader.cancel();
        throw new Error("client_id document is over 16 KB");
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  },
};

const cleanName = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").trim().slice(0, 80) : "";

/** A registered client, or a client ID metadata document fetched (and cached for an hour). */
async function resolveClient(db: Database, clientId: string): Promise<Client> {
  if (!clientId || clientId.length > 512) throw new Error("unknown client");
  const cached = storedClient(db, clientId);
  if (!isCimdId(clientId)) {
    if (!cached || cached.kind !== "dcr") throw new Error("unknown client");
    return cached;
  }
  if (cached?.fetched_at && Date.now() - Date.parse(cached.fetched_at) < CIMD_TTL_MS) return cached;
  const u = new URL(clientId);
  if (u.pathname === "/" || u.hash || u.username || u.password || u.port && u.port !== "443") throw new Error("client_id URL is not valid");
  let doc: any;
  try {
    if (!allow("cimd", 120, 3600_000)) throw new Error("too many lookups; try again later");
    doc = await deps.fetchClientDocument(clientId);
  } catch (e) {
    throw new Error(`couldn't read the client's metadata document: ${(e as Error).message}`);
  }
  if (!doc || typeof doc !== "object" || doc.client_id !== clientId) throw new Error("the client's metadata document doesn't name itself as this client_id");
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirectUri)) throw new Error("the client's metadata document has invalid redirect_uris");
  const method = doc.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new Error(`token_endpoint_auth_method ${method} isn't supported for metadata-document clients`);
  const name = cleanName(doc.client_name) || u.hostname;
  const t = now();
  db.query(
    `INSERT INTO oauth_clients (id, kind, name, redirect_uris, auth_method, created_at, fetched_at) VALUES (?, 'cimd', ?, ?, 'none', ?, ?)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
  ).run(clientId, name, JSON.stringify(uris), t, t);
  return storedClient(db, clientId)!;
}

// ---------- dynamic client registration (RFC 7591), bounded ----------

const hits = new Map<string, number[]>();
function allow(bucket: string, limit: number, windowMs: number): boolean {
  const t = Date.now();
  const list = (hits.get(bucket) ?? []).filter((x) => t - x < windowMs);
  if (list.length >= limit) return (hits.set(bucket, list), false);
  list.push(t);
  hits.set(bucket, list);
  return true;
}
export const resetRateLimits = () => hits.clear();
const MAX_UNUSED_CLIENTS = 500;

async function register(db: Database, req: Request): Promise<Response> {
  // Caddy sets X-Forwarded-For to the connecting address; the server port isn't published.
  const ip = (req.headers.get("x-forwarded-for") ?? "direct").split(",")[0].trim();
  if (!allow(`reg:${ip}`, 10, 3600_000) || !allow("reg", 100, 3600_000)) return oauthError("invalid_client_metadata", "too many registrations; try again later", 429);
  const text = await req.text();
  if (text.length > 8192) return oauthError("invalid_client_metadata", "registration is over 8 KB");
  let b: any;
  try {
    b = JSON.parse(text);
  } catch {
    return oauthError("invalid_client_metadata", "body must be JSON");
  }
  if (!b || typeof b !== "object") return oauthError("invalid_client_metadata", "body must be a JSON object");
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(validRedirectUri))
    return oauthError("invalid_redirect_uri", "redirect_uris: 1–5 https URLs, or http on localhost / 127.0.0.1 / [::1]");
  const grants = b.grant_types ?? ["authorization_code", "refresh_token"];
  if (!Array.isArray(grants) || !grants.includes("authorization_code") || grants.some((g: unknown) => g !== "authorization_code" && g !== "refresh_token"))
    return oauthError("invalid_client_metadata", "grant_types must be authorization_code (and refresh_token)");
  const responseTypes = b.response_types ?? ["code"];
  if (!Array.isArray(responseTypes) || responseTypes.some((r: unknown) => r !== "code")) return oauthError("invalid_client_metadata", "response_types must be code");
  const method = b.token_endpoint_auth_method ?? "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return oauthError("invalid_client_metadata", `token_endpoint_auth_method ${method} isn't supported`);

  // Registrations that never led to a connection are dropped after a day, and their number is capped.
  db.query("DELETE FROM oauth_clients WHERE kind = 'dcr' AND created_at < ? AND id NOT IN (SELECT client_id FROM oauth_grants)").run(at(-86400));
  const unused = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = 'dcr' AND id NOT IN (SELECT client_id FROM oauth_grants)").get()!.n;
  if (unused >= MAX_UNUSED_CLIENTS) return oauthError("invalid_client_metadata", "too many registrations; try again later", 429);

  const id = newId("cli");
  const secret = method === "none" ? null : "cns_" + rand();
  const name = cleanName(b.client_name) || "Unnamed app";
  const t = now();
  db.query("INSERT INTO oauth_clients (id, kind, name, redirect_uris, auth_method, secret_hash, created_at) VALUES (?, 'dcr', ?, ?, ?, ?, ?)").run(
    id, name, JSON.stringify(uris), method, secret ? sha256(secret) : null, t,
  );
  return json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(Date.parse(t) / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: uris,
      grant_types: grants,
      response_types: ["code"],
      token_endpoint_auth_method: method,
    },
    201,
  );
}

// ---------- authorization request (shown on /authorize, approved by a signed-in person) ----------

interface AuthzParams {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  resource?: string;
  scope?: string;
}

/** Canonical form for comparing resource indicators: lowercase scheme and host, no trailing slash. */
function canonical(u: string): string | null {
  try {
    const url = new URL(u);
    if (url.hash) return null;
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`.toLowerCase();
  } catch {
    return null;
  }
}
const ourResources = () => [canonical(resourceUrl()), canonical(base())];

function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  u.searchParams.set("iss", base()); // RFC 9207
  return u.toString();
}

type Checked =
  | { ok: false; error: string } // shown on the page, never redirected: the client or redirect URI can't be trusted
  | { ok: false; redirect: string } // an OAuth error sent back to the (verified) client
  | { ok: true; client: Client; p: Required<Pick<AuthzParams, "client_id" | "redirect_uri" | "code_challenge">> & AuthzParams };

async function checkRequest(db: Database, p: AuthzParams): Promise<Checked> {
  if (typeof p.client_id !== "string" || !p.client_id) return { ok: false, error: "The link is missing client_id." };
  let client: Client;
  try {
    client = await resolveClient(db, p.client_id);
  } catch (e) {
    return { ok: false, error: `This app isn't registered: ${(e as Error).message}.` };
  }
  if (typeof p.redirect_uri !== "string" || !redirectMatches(client.redirect_uris, p.redirect_uri))
    return { ok: false, error: "The app's return address (redirect_uri) doesn't match what it registered." };
  const fail = (error: string, description: string) => ({ ok: false as const, redirect: redirectWith(p.redirect_uri!, { error, error_description: description, state: p.state }) });
  if (p.state !== undefined && (typeof p.state !== "string" || p.state.length > 1024)) return fail("invalid_request", "state is too long");
  if (p.response_type !== "code") return fail("unsupported_response_type", "response_type must be code");
  if (p.code_challenge_method !== "S256" || typeof p.code_challenge !== "string" || !/^[\w-]{43}$/.test(p.code_challenge))
    return fail("invalid_request", "PKCE with code_challenge_method S256 is required");
  if (p.resource !== undefined && !ourResources().includes(canonical(String(p.resource))))
    return fail("invalid_target", `resource must be ${resourceUrl()}`);
  return { ok: true, client, p: p as any };
}

const hostOf = (uri: string) => new URL(uri).host;
const describeClient = (client: Client, redirectUri: string) => ({
  name: client.name,
  // Who vouches for the name: the host serving its metadata document, or nobody (self-registered).
  verified_host: client.kind === "cimd" ? new URL(client.id).host : null,
  redirect_host: hostOf(redirectUri),
  loopback: isLoopbackHost(new URL(redirectUri).hostname),
});

function issueCode(db: Database, key: KeyRow, client: Client, p: AuthzParams): string {
  const code = rand();
  db.query("DELETE FROM oauth_codes WHERE expires_at < ?").run(at(-3600));
  db.query("INSERT INTO oauth_codes (hash, client_id, key_id, redirect_uri, challenge, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    sha256(code), client.id, key.id, p.redirect_uri!, p.code_challenge!, resourceUrl(), at(CODE_TTL_S),
  );
  return code;
}

// ---------- token endpoint ----------

function issueTokens(db: Database, grantId: string) {
  const access = "cna_" + rand();
  const refresh = "cnr_" + rand();
  db.query("DELETE FROM oauth_tokens WHERE expires_at < ?").run(now());
  db.query("INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, 'access', ?)").run(sha256(access), grantId, at(ACCESS_TTL_S));
  db.query("INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, 'refresh', ?)").run(sha256(refresh), grantId, at(REFRESH_TTL_S));
  return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh }, 200, { Pragma: "no-cache" });
}

export function revokeGrant(db: Database, id: string): boolean {
  return db.query("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id).changes > 0;
}

/** Client authentication at the token endpoint: public clients send only client_id; others their secret. */
function authenticateClient(db: Database, req: Request, f: URLSearchParams): Client | null {
  let id = f.get("client_id") ?? "";
  let secret = f.get("client_secret");
  const basic = req.headers.get("authorization") ?? "";
  if (basic.startsWith("Basic ")) {
    const [u, s] = Buffer.from(basic.slice(6), "base64").toString().split(":");
    id = decodeURIComponent(u ?? "");
    secret = decodeURIComponent(s ?? "");
  }
  const client = id ? storedClient(db, id) : null;
  if (!client) return null;
  if (client.auth_method === "none") return client;
  return secret && client.secret_hash === sha256(secret) ? client : null;
}

async function token(db: Database, req: Request): Promise<Response> {
  const ct = req.headers.get("content-type") ?? "";
  let f: URLSearchParams;
  if (ct.includes("application/json")) {
    const b = await req.json().catch(() => ({}));
    f = new URLSearchParams(Object.entries(b ?? {}).map(([k, v]) => [k, String(v)]));
  } else f = new URLSearchParams(await req.text());
  const client = authenticateClient(db, req, f);
  if (!client) return oauthError("invalid_client", "unknown client or wrong client secret", 401);
  const resource = f.get("resource");
  if (resource !== null && !ourResources().includes(canonical(resource))) return oauthError("invalid_target", `resource must be ${resourceUrl()}`);
  const keyOk = (keyId: string) => {
    const k = getKey(db, keyId);
    return !!k && !k.revoked_at && OAUTH_SCOPES.includes(k.scope);
  };

  const grantType = f.get("grant_type");
  if (grantType === "authorization_code") {
    const code = f.get("code") ?? "";
    return db.transaction(() => {
      const row = db.query<any, [string]>("SELECT * FROM oauth_codes WHERE hash = ?").get(sha256(code));
      if (!row || row.client_id !== client.id) return oauthError("invalid_grant", "unknown authorization code");
      if (row.used_at) {
        // A code used twice may have been stolen: revoke what the first use issued (OAuth 2.1 section 4.1.3).
        if (row.grant_id) revokeGrant(db, row.grant_id);
        return oauthError("invalid_grant", "authorization code already used");
      }
      db.query("UPDATE oauth_codes SET used_at = ? WHERE hash = ?").run(now(), row.hash);
      if (row.expires_at < now()) return oauthError("invalid_grant", "authorization code expired");
      if (f.get("redirect_uri") !== row.redirect_uri) return oauthError("invalid_grant", "redirect_uri doesn't match the authorization request");
      const verifier = f.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || new Bun.CryptoHasher("sha256").update(verifier).digest("base64url") !== row.challenge)
        return oauthError("invalid_grant", "code_verifier doesn't match code_challenge");
      if (!keyOk(row.key_id)) return oauthError("invalid_grant", "the person who approved this has been removed");
      const grantId = newId("grt");
      db.query(
        "INSERT INTO oauth_grants (id, key_id, client_id, client_name, client_host, resource, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(grantId, row.key_id, client.id, client.name, client.kind === "cimd" ? new URL(client.id).host : hostOf(row.redirect_uri), row.resource, now());
      db.query("UPDATE oauth_codes SET grant_id = ? WHERE hash = ?").run(grantId, row.hash);
      return issueTokens(db, grantId);
    })();
  }
  if (grantType === "refresh_token") {
    const rt = f.get("refresh_token") ?? "";
    return db.transaction(() => {
      const row = db
        .query<any, [string]>(
          "SELECT t.*, g.client_id, g.key_id, g.revoked_at FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ? AND t.kind = 'refresh'",
        )
        .get(sha256(rt));
      if (!row || row.client_id !== client.id) return oauthError("invalid_grant", "unknown refresh token");
      if (row.used_at) {
        // Rotation: each refresh token works once. A reuse within a short grace period is most likely the client
        // retrying (a timeout, two requests at once): refuse it but keep the connection. A later reuse means the token
        // leaked, so the whole connection ends.
        if (Date.now() - Date.parse(row.used_at) < REFRESH_REUSE_GRACE_MS) return oauthError("invalid_grant", "refresh token already used");
        revokeGrant(db, row.grant_id);
        return oauthError("invalid_grant", "refresh token already used; the connection has been revoked");
      }
      if (row.revoked_at) return oauthError("invalid_grant", "this connection was revoked");
      if (row.expires_at < now()) return oauthError("invalid_grant", "refresh token expired");
      if (!keyOk(row.key_id)) return oauthError("invalid_grant", "the person who approved this has been removed");
      db.query("UPDATE oauth_tokens SET used_at = ? WHERE hash = ?").run(now(), row.hash);
      return issueTokens(db, row.grant_id);
    })();
  }
  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

// ---------- access tokens at /mcp ----------

/** The key an access token acts as, or null if the token, its connection or the person's key is no longer valid. */
export function keyForAccessToken(db: Database, req: Request): KeyRow | null {
  const header = req.headers.get("authorization") ?? "";
  const secret = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!secret.startsWith("cna_")) return null;
  const row = db
    .query<{ grant_id: string; key_id: string }, [string, string]>(
      `SELECT t.grant_id, g.key_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN keys k ON k.id = g.key_id
       WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ? AND g.revoked_at IS NULL AND k.revoked_at IS NULL`,
    )
    .get(sha256(secret), now());
  if (!row) return null;
  const key = getKey(db, row.key_id);
  if (!key || !OAUTH_SCOPES.includes(key.scope)) return null;
  const t = now();
  db.query("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").run(t, row.grant_id);
  db.query("UPDATE keys SET last_used_at = ? WHERE id = ?").run(t, key.id);
  return key;
}

/** Live connections: not revoked, with a refresh token that still works. */
export function listGrants(db: Database, keyId?: string) {
  return db
    .query<any, string[]>(
      `SELECT g.id, g.key_id, k.name AS person, g.client_name, g.client_host, g.created_at, g.last_used_at
       FROM oauth_grants g JOIN keys k ON k.id = g.key_id
       WHERE g.revoked_at IS NULL AND k.revoked_at IS NULL ${keyId ? "AND g.key_id = ?" : ""}
         AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > ?)
       ORDER BY g.created_at DESC`,
    )
    .all(...(keyId ? [keyId, now()] : [now()]));
}

export const getGrant = (db: Database, id: string) =>
  db.query<{ id: string; key_id: string; revoked_at: string | null }, [string]>("SELECT id, key_id, revoked_at FROM oauth_grants WHERE id = ?").get(id);

// ---------- HTTP ----------

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
};

export function protectedResourceMetadata() {
  return { resource: resourceUrl(), authorization_servers: [base()], bearer_methods_supported: ["header"], resource_name: `${config.orgName} research calls` };
}

export function authorizationServerMetadata() {
  return {
    issuer: base(),
    authorization_endpoint: `${base()}/authorize`,
    token_endpoint: `${base()}/token`,
    registration_endpoint: `${base()}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/**
 * Handles the OAuth endpoints; returns null for any other path. `authenticate` resolves a dashboard key (the
 * consent page sends the key it keeps in localStorage, so no cookie is involved and a cross-site form can't approve).
 */
export async function handleOAuth(db: Database, req: Request, path: string, authenticate: (req: Request) => KeyRow | null): Promise<Response | null> {
  const withCors = (res: Response) => {
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  };
  const publicPaths = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/token", "/register"];
  if (req.method === "OPTIONS" && publicPaths.includes(path)) return withCors(new Response(null, { status: 204 }));

  if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp"))
    return withCors(Response.json(protectedResourceMetadata()));
  if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") return withCors(Response.json(authorizationServerMetadata()));
  if (req.method === "POST" && path === "/register") return withCors(await register(db, req));
  if (req.method === "POST" && path === "/token") return withCors(await token(db, req));

  if (req.method === "GET" && path === "/authorize") {
    const page = join(config.webDir, "authorize.html");
    if (!existsSync(page)) return null;
    return new Response(Bun.file(page), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        // The consent page can't be framed (clickjacking) and doesn't leak its query string to other sites.
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  // The consent page's two calls. Same-origin only: no CORS headers.
  if (req.method === "POST" && (path === "/oauth/authorize/check" || path === "/oauth/authorize")) {
    const p = (await req.json().catch(() => ({}))) as AuthzParams & { allow?: boolean };
    const checked = await checkRequest(db, p);
    if (!checked.ok) return json(checked, "error" in checked ? 400 : 200);
    const key = authenticate(req);
    const who = key ? { name: key.name, scope: key.scope, can_connect: OAUTH_SCOPES.includes(key.scope) } : null;
    if (path === "/oauth/authorize/check") return json({ ok: true, org: config.orgName, client: describeClient(checked.client, checked.p.redirect_uri), me: who });
    if (p.allow === false) return json({ ok: true, redirect: redirectWith(checked.p.redirect_uri, { error: "access_denied", error_description: "the person declined", state: p.state }) });
    if (!key) return json({ ok: false, error: "Sign in first." }, 401);
    if (!OAUTH_SCOPES.includes(key.scope)) return json({ ok: false, error: "Your key can only record calls. Ask an admin for a member invite." }, 403);
    const code = issueCode(db, key, checked.client, checked.p);
    return json({ ok: true, redirect: redirectWith(checked.p.redirect_uri, { code, state: p.state }) });
  }
  return null;
}
