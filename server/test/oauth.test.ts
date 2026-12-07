import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { makeApp } from "../src/api";
import { createKey, revokeKey } from "../src/auth";
import { config } from "../src/config";
import { openDb } from "../src/db";
import { deps, isPublicAddress, redirectMatches, resetRateLimits } from "../src/oauth";
import type { Ctx } from "../src/pipeline";
import { makeSummarizer } from "../src/providers/llm";
import { makeTranscriber } from "../src/providers/transcribe";
import { makeStorage } from "../src/storage";

const ctx: Ctx = { db: openDb(":memory:"), storage: makeStorage(), transcriber: makeTranscriber("fake"), summarizer: makeSummarizer("fake") };
const app = makeApp(ctx);
const BASE = config.publicUrl;
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let admin = "";
let member = { id: "", secret: "" };
let recorder = "";

const req = (method: string, path: string, init: { body?: unknown; form?: Record<string, string>; key?: string; headers?: Record<string, string> } = {}) => {
  const headers: Record<string, string> = { ...(init.key ? { Authorization: `Bearer ${init.key}` } : {}), ...init.headers };
  let body: string | undefined;
  if (init.form) (headers["Content-Type"] = "application/x-www-form-urlencoded"), (body = new URLSearchParams(init.form).toString());
  else if (init.body !== undefined) (headers["Content-Type"] = "application/json"), (body = JSON.stringify(init.body));
  return app(new Request(`http://x${path}`, { method, headers, body }));
};
const rpc = (token: string, method: string, params: unknown = {}) =>
  req("POST", "/mcp", { key: token, body: { jsonrpc: "2.0", id: 1, method, params }, headers: { Accept: "application/json, text/event-stream" } });

const pkce = () => {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  return { verifier, challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url") };
};
async function register(redirect_uris = [REDIRECT], extra: Record<string, unknown> = {}) {
  const r = await req("POST", "/register", { body: { client_name: "Claude", redirect_uris, ...extra } });
  return { status: r.status, body: (await r.json()) as any };
}
/** Approves as `key` and returns the code from the redirect. */
async function authorize(clientId: string, key: string, challenge: string, over: Record<string, unknown> = {}) {
  const params = { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "st8", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE, ...over };
  const r = await req("POST", "/oauth/authorize", { key, body: { ...params, allow: true } });
  return { status: r.status, body: (await r.json()) as any };
}
const codeFrom = (redirect: string) => new URL(redirect).searchParams.get("code")!;
const exchange = (clientId: string, code: string, verifier: string, redirect = REDIRECT) =>
  req("POST", "/token", { form: { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, resource: RESOURCE } });
const refresh = (clientId: string, token: string) => req("POST", "/token", { form: { grant_type: "refresh_token", client_id: clientId, refresh_token: token, resource: RESOURCE } });

/** Register, approve as `key`, exchange: returns the tokens. */
async function connect(key: string) {
  const c = (await register()).body.client_id;
  const { verifier, challenge } = pkce();
  const code = codeFrom((await authorize(c, key, challenge)).body.redirect);
  const tok = (await (await exchange(c, code, verifier)).json()) as any;
  return { clientId: c, ...tok };
}

beforeAll(() => {
  admin = createKey(ctx.db, "Admin", "admin").secret;
  const m = createKey(ctx.db, "Sam", "member");
  member = { id: m.key.id, secret: m.secret };
  recorder = createKey(ctx.db, "Rec", "recorder").secret;
});
beforeEach(() => resetRateLimits());

describe("discovery", () => {
  test("protected-resource and authorization-server metadata", async () => {
    for (const p of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const prm = (await (await req("GET", p)).json()) as any;
      expect(prm.resource).toBe(RESOURCE);
      expect(prm.authorization_servers).toEqual([BASE]);
    }
    const as = (await (await req("GET", "/.well-known/oauth-authorization-server")).json()) as any;
    expect(as.issuer).toBe(BASE);
    expect(as.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(as.token_endpoint).toBe(`${BASE}/token`);
    expect(as.registration_endpoint).toBe(`${BASE}/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.token_endpoint_auth_methods_supported).toContain("none");
    expect(as.client_id_metadata_document_supported).toBe(true);
  });

  test("401 from /mcp points at the metadata", async () => {
    const r = await rpc("", "initialize");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    const bad = await rpc("cna_nope", "initialize");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  test("consent page is served unframeable", async () => {
    const r = await req("GET", "/authorize?client_id=x");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(await r.text()).toContain("/static/authorize.js");
  });
});

describe("registration", () => {
  test("registers a public client", async () => {
    const r = await register([REDIRECT, "http://localhost/callback"]);
    expect(r.status).toBe(201);
    expect(r.body.client_id).toStartWith("cli_");
    expect(r.body.token_endpoint_auth_method).toBe("none");
    expect(r.body.client_secret).toBeUndefined();
  });
  test("refuses bad redirect URIs and oversized requests", async () => {
    for (const bad of [["http://evil.example/cb"], ["javascript:alert(1)"], ["https://a.example/cb#x"], ["myapp://cb"], [], Array(6).fill(REDIRECT)])
      expect((await register(bad)).body.error).toBe("invalid_redirect_uri");
    const big = await req("POST", "/register", { body: { redirect_uris: [REDIRECT], client_name: "x".repeat(9000) } });
    expect(big.status).toBe(400);
  });
  test("rate-limited per address", async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await req("POST", "/register", { body: { redirect_uris: [REDIRECT] }, headers: { "X-Forwarded-For": "203.0.113.9" } })).status);
    expect(statuses.filter((s) => s === 429).length).toBe(2);
  });
});

describe("authorization code flow", () => {
  test("PKCE code flow end to end, to a working /mcp call", async () => {
    const clientId = (await register()).body.client_id;
    const { verifier, challenge } = pkce();

    const check = (await (await req("POST", "/oauth/authorize/check", { key: member.secret, body: { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE } })).json()) as any;
    expect(check.client).toEqual({ name: "Claude", verified_host: null, redirect_host: "claude.ai", loopback: false });
    expect(check.me).toEqual({ name: "Sam", scope: "member", can_connect: true });

    const a = await authorize(clientId, member.secret, challenge);
    const back = new URL(a.body.redirect);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st8");
    expect(back.searchParams.get("iss")).toBe(BASE);

    const res = await exchange(clientId, back.searchParams.get("code")!, verifier);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const tok = (await res.json()) as any;
    expect(tok.token_type).toBe("Bearer");
    expect(tok.access_token).toStartWith("cna_");
    expect(tok.refresh_token).toStartWith("cnr_");

    const init = await rpc(tok.access_token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.status).toBe(200);
    const call = (await (await rpc(tok.access_token, "tools/call", { name: "campaigns", arguments: {} })).json()) as any;
    expect(call.result.content[0].text).toBe("No projects yet.");

    // The token is for /mcp only: the REST API refuses it.
    expect((await req("GET", "/projects", { key: tok.access_token })).status).toBe(401);
    // Stored only as hashes.
    const raw = JSON.stringify(ctx.db.query("SELECT * FROM oauth_tokens").all()) + JSON.stringify(ctx.db.query("SELECT * FROM oauth_codes").all());
    expect(raw).not.toContain(tok.access_token);
    expect(raw).not.toContain(tok.refresh_token);
  });

  test("Cancel returns access_denied; signed-out and recorder can't approve", async () => {
    const clientId = (await register()).body.client_id;
    const { challenge } = pkce();
    const deny = await req("POST", "/oauth/authorize", { body: { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s", code_challenge: challenge, code_challenge_method: "S256", allow: false } });
    expect(new URL(((await deny.json()) as any).redirect).searchParams.get("error")).toBe("access_denied");
    expect((await authorize(clientId, "", challenge)).status).toBe(401);
    expect((await authorize(clientId, recorder, challenge)).status).toBe(403);
  });

  test("bad requests: unknown client and wrong redirect stay on the page; missing PKCE or wrong resource go back as errors", async () => {
    const clientId = (await register()).body.client_id;
    const { challenge } = pkce();
    expect((await authorize("cli_nope", member.secret, challenge)).body.error).toContain("isn't registered");
    const wrong = await authorize(clientId, member.secret, challenge, { redirect_uri: "https://evil.example/cb" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.redirect).toBeUndefined();
    const noPkce = await authorize(clientId, member.secret, challenge, { code_challenge_method: "plain" });
    expect(new URL(noPkce.body.redirect).searchParams.get("error")).toBe("invalid_request");
    const res = await authorize(clientId, member.secret, challenge, { resource: "https://other.example/mcp" });
    expect(new URL(res.body.redirect).searchParams.get("error")).toBe("invalid_target");
  });

  test("wrong verifier, reused code and mismatched redirect URI are refused", async () => {
    const clientId = (await register([REDIRECT, "https://claude.com/api/mcp/auth_callback"])).body.client_id;
    const { verifier, challenge } = pkce();

    const c1 = codeFrom((await authorize(clientId, member.secret, challenge)).body.redirect);
    const wrongVerifier = await exchange(clientId, c1, pkce().verifier);
    expect(wrongVerifier.status).toBe(400);
    expect(((await wrongVerifier.json()) as any).error).toBe("invalid_grant");
    expect((await exchange(clientId, c1, verifier)).status).toBe(400); // a failed attempt burns the code

    const c2 = codeFrom((await authorize(clientId, member.secret, challenge)).body.redirect);
    expect((await exchange(clientId, c2, verifier, "https://claude.com/api/mcp/auth_callback")).status).toBe(400);

    const c3 = codeFrom((await authorize(clientId, member.secret, challenge)).body.redirect);
    const ok = (await (await exchange(clientId, c3, verifier)).json()) as any;
    expect((await rpc(ok.access_token, "tools/list")).status).toBe(200);
    const again = await exchange(clientId, c3, verifier);
    expect(((await again.json()) as any).error).toBe("invalid_grant");
    expect((await rpc(ok.access_token, "tools/list")).status).toBe(401); // reuse revokes what the code issued

    const other = (await register()).body.client_id;
    const c4 = codeFrom((await authorize(clientId, member.secret, challenge)).body.redirect);
    expect(((await (await exchange(other, c4, verifier)).json()) as any).error).toBe("invalid_grant"); // another client's code
  });

  test("loopback redirects match on any port", () => {
    const reg = ["http://localhost/callback", "http://127.0.0.1/callback", REDIRECT];
    expect(redirectMatches(reg, "http://localhost:53123/callback")).toBe(true);
    expect(redirectMatches(reg, "http://127.0.0.1:9/callback")).toBe(true);
    expect(redirectMatches(reg, "http://localhost:53123/other")).toBe(false);
    expect(redirectMatches(reg, "https://claude.ai/api/mcp/auth_callback?x=1")).toBe(false);
    expect(redirectMatches(reg, "http://evil.example:80/callback")).toBe(false);
  });
});

describe("refresh and revocation", () => {
  test("refresh rotates; a reused refresh token ends the connection (after a short grace period)", async () => {
    const t = await connect(member.secret);
    const r1 = (await (await refresh(t.clientId, t.refresh_token)).json()) as any;
    expect(r1.access_token).toStartWith("cna_");
    expect(r1.refresh_token).not.toBe(t.refresh_token);
    expect((await rpc(r1.access_token, "tools/list")).status).toBe(200);

    // An immediate reuse (a client retry) is refused but keeps the connection.
    const retry = await refresh(t.clientId, t.refresh_token);
    expect(((await retry.json()) as any).error).toBe("invalid_grant");
    expect((await rpc(r1.access_token, "tools/list")).status).toBe(200);

    // A reuse after the grace period means the token leaked: the connection ends.
    ctx.db.query("UPDATE oauth_tokens SET used_at = ? WHERE used_at IS NOT NULL").run(new Date(Date.now() - 60_000).toISOString());
    const reuse = await refresh(t.clientId, t.refresh_token);
    expect(((await reuse.json()) as any).error).toBe("invalid_grant");
    expect((await rpc(r1.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(t.clientId, r1.refresh_token)).status).toBe(400);
  });

  test("a revoked grant is refused, and the person sees and revokes their apps", async () => {
    const t = await connect(member.secret);
    const mine = (await (await req("GET", "/oauth/grants", { key: member.secret })).json()) as any[];
    const g = mine.find((x) => x.client_name === "Claude" && x.client_host === "claude.ai")!;
    expect(g.person).toBe("Sam");
    // Someone else's member key can't revoke it; an admin sees everyone's and can.
    const other = createKey(ctx.db, "Other", "member").secret;
    expect((await req("DELETE", `/oauth/grants/${g.id}`, { key: other })).status).toBe(404);
    const everyone = (await (await req("GET", "/oauth/grants?all=true", { key: admin })).json()) as any[];
    expect(everyone.map((x) => x.id)).toContain(g.id);
    // Revoke every live grant of this connection's client so the check below is about this one.
    for (const x of mine) expect((await req("DELETE", `/oauth/grants/${x.id}`, { key: member.secret })).status).toBe(200);
    expect((await rpc(t.access_token, "tools/list")).status).toBe(401);
    expect(((await (await refresh(t.clientId, t.refresh_token)).json()) as any).error).toBe("invalid_grant");
    expect(((await (await req("GET", "/oauth/grants", { key: member.secret })).json()) as any[]).length).toBe(0);
  });

  test("a revoked person is refused", async () => {
    const p = createKey(ctx.db, "Leaver", "member");
    const t = await connect(p.secret);
    expect((await rpc(t.access_token, "tools/list")).status).toBe(200);
    revokeKey(ctx.db, p.key.id);
    expect((await rpc(t.access_token, "tools/list")).status).toBe(401);
    expect(((await (await refresh(t.clientId, t.refresh_token)).json()) as any).error).toBe("invalid_grant");
    // and a code approved before the revocation can't be exchanged after it
    const q = createKey(ctx.db, "Leaver2", "member");
    const c = (await register()).body.client_id;
    const { verifier, challenge } = pkce();
    const code = codeFrom((await authorize(c, q.secret, challenge)).body.redirect);
    revokeKey(ctx.db, q.key.id);
    expect(((await (await exchange(c, code, verifier)).json()) as any).error).toBe("invalid_grant");
  });

  test("plain key access still works at /mcp and the REST API", async () => {
    expect((await rpc(admin, "tools/list")).status).toBe(200);
    expect((await rpc(member.secret, "tools/list")).status).toBe(200);
    expect((await req("GET", "/projects", { key: member.secret })).status).toBe(200);
  });
});

describe("client ID metadata documents", () => {
  const CIMD = "https://app.example.com/oauth/client.json";
  test("fetched, checked, and shown by host", async () => {
    const original = deps.fetchClientDocument;
    let fetched = 0;
    deps.fetchClientDocument = async (url) => {
      fetched++;
      return { client_id: url, client_name: "Example App", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };
    };
    try {
      const { verifier, challenge } = pkce();
      const a = await authorize(CIMD, member.secret, challenge);
      const tok = (await (await exchange(CIMD, codeFrom(a.body.redirect), verifier)).json()) as any;
      expect((await rpc(tok.access_token, "tools/list")).status).toBe(200);
      const check = (await (await req("POST", "/oauth/authorize/check", { body: { response_type: "code", client_id: CIMD, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" } })).json()) as any;
      expect(check.client.verified_host).toBe("app.example.com");
      expect(fetched).toBe(1); // cached

      deps.fetchClientDocument = async () => ({ client_id: "https://someone.else/doc", redirect_uris: [REDIRECT] });
      const bad = await authorize("https://evil.example.com/doc.json", member.secret, challenge);
      expect(bad.body.error).toContain("doesn't name itself");
    } finally {
      deps.fetchClientDocument = original;
    }
  });
  test("never fetches private addresses", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "172.20.0.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])
      expect(isPublicAddress(ip)).toBe(false);
    expect(isPublicAddress("160.79.104.10")).toBe(true);
    const { challenge } = pkce();
    const r = await authorize("https://127.0.0.1/client.json", member.secret, challenge);
    expect(r.body.error).toContain("not public");
  });
});
