// MCP endpoint (Streamable HTTP, stateless, JSON responses) at /mcp.
// Each tool calls the REST API internally with the caller's own key, so scopes and rules are the same as the API's.

import { challenge } from "./oauth";

type Api = (req: Request) => Promise<Response>;
type Args = Record<string, unknown>;

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const INSTRUCTIONS = `callnotes holds this organization's customer research calls: transcripts and structured summaries, grouped into projects and campaigns (a campaign = research goals, e.g. "Customer discovery").
Start with campaigns() to see what's being researched, then calls(campaign_id) for the list. For a whole campaign, campaign_summaries(campaign_id) gives every call's key points in one go (detail "full" adds the written summaries; use it for small campaigns): use it when planning or looking for patterns across interviews. Use call_summary(call_id) for one call, and transcript(call_id, query) to check what was actually said; quote from the transcript, not from memory. search(text) finds words across all transcripts.
Summaries are machine-written from speech recognition; when a detail matters, check the transcript.`;

const str = (description: string) => ({ type: "string", description });
const TOOLS = [
  {
    name: "campaigns",
    description: "Projects and their research campaigns: goals, success test, status and number of calls.",
    inputSchema: { type: "object", properties: { project_id: str("Only this project (optional).") } },
  },
  {
    name: "calls",
    description:
      "List calls, newest first: date, interviewee, company, status, success-test verdict and a one-line summary.",
    inputSchema: {
      type: "object",
      properties: {
        campaign_id: str("Only this campaign."),
        project_id: str("Only this project."),
        since: str("Only calls on or after this date (YYYY-MM-DD)."),
        untagged: { type: "boolean", description: "Only calls with no campaign yet." },
      },
    },
  },
  {
    name: "call_summary",
    description: "One call's details and full summary (pains, workarounds, requests, quotes, willingness to pay, follow-ups, verdict), plus notes and any external recordings (screen share, camera) with their offsets.",
    inputSchema: { type: "object", properties: { call_id: str("The call id.") }, required: ["call_id"] },
  },
  {
    name: "campaign_summaries",
    description:
      "Every summarized call in a campaign, oldest first, in one document. Use for synthesis: patterns, how many fit the success test, what's still unanswered. Default detail 'brief' (key fields per call, fits large campaigns); 'full' adds each call's written summary.",
    inputSchema: {
      type: "object",
      properties: {
        campaign_id: str("The campaign id."),
        detail: { type: "string", enum: ["brief", "full"], description: "brief (default) or full." },
      },
      required: ["campaign_id"],
    },
  },
  {
    name: "transcript",
    description:
      "A call's transcript as timestamped lines. With query, only the matching parts (plus `context` lines around each). Long calls: use query or from/to.",
    inputSchema: {
      type: "object",
      properties: {
        call_id: str("The call id."),
        query: str("Words to find (all must appear)."),
        context: { type: "number", description: "Lines of context around each match (default 2)." },
        from: { type: "number", description: "Start, in seconds." },
        to: { type: "number", description: "End, in seconds." },
      },
      required: ["call_id"],
    },
  },
  {
    name: "search",
    description: "Full-text search across all transcripts. Returns matching snippets grouped by call.",
    inputSchema: {
      type: "object",
      properties: { text: str("Words to find."), campaign_id: str("Only this campaign."), project_id: str("Only this project.") },
      required: ["text"],
    },
  },
  {
    name: "add_note",
    description: "Add a note to a call (context the recording lacks, corrections). Notes are used the next time the call is summarized.",
    inputSchema: {
      type: "object",
      properties: { call_id: str("The call id."), text: str("The note.") },
      required: ["call_id", "text"],
    },
  },
];

// ---------- formatting ----------

interface Summary {
  one_line: string;
  summary_markdown: string;
  interviewee: { name: string; company: string; role: string };
  pains: string[];
  workarounds: string[];
  requests: string[];
  quotes: { text: string; speaker: string; at_seconds: number }[];
  willingness_to_pay: string;
  follow_ups: string[];
  success_test: { verdict: string; reason: string };
}

const fmtTime = (s: number | null | undefined) => {
  if (s == null || s < 0) return "";
  const t = Math.floor(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
const list = (title: string, items: string[]) => (items.length ? `**${title}**\n${items.map((i) => `- ${i}`).join("\n")}\n` : "");
const date = (iso: string) => iso.slice(0, 10);

function callHeader(c: Record<string, any>): string {
  const who = [c.interviewee, c.company].filter(Boolean).join(", ") || (c.input === "speakers" ? c.title || "(meeting)" : "(unknown interviewee)");
  const campaign = c.campaign ? `${c.campaign.project_name} / ${c.campaign.name}` : c.campaign_id ?? "no campaign";
  const suggested = !c.campaign_id && c.suggested_campaign_id ? ` (suggested: ${c.suggested_campaign_id})` : "";
  const dur = c.duration_s ? ` · ${Math.round(c.duration_s / 60)} min` : "";
  return `## ${who} · ${date(c.occurred_at)}${dur}\ncall_id ${c.id} · ${campaign}${suggested} · status ${c.status}${c.error ? ` (${c.error})` : ""} · source ${c.source}${c.title ? ` · "${c.title}"` : ""}`;
}

function summaryText(s: Summary, brief = false): string {
  const quotes = s.quotes.map((q) => `- "${q.text}" (${q.speaker}${fmtTime(q.at_seconds) ? `, ${fmtTime(q.at_seconds)}` : ""})`);
  return [
    `**One line:** ${s.one_line}\n**Success test:** ${s.success_test.verdict}: ${s.success_test.reason}`,
    brief ? "" : s.summary_markdown,
    list("Pains", s.pains),
    list("Workarounds", s.workarounds),
    list("Requests", s.requests),
    s.willingness_to_pay ? `**Willingness to pay:** ${s.willingness_to_pay}` : "",
    quotes.length ? `**Quotes**\n${quotes.join("\n")}` : "",
    list("Follow-ups", s.follow_ups),
  ]
    .map((x) => x.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** Seconds as m:ss, keeping the sign: an external file may start before the call. */
const fmtOffset = (s: number) => (s < 0 ? `-${fmtTime(-s)}` : fmtTime(s));

function externalText(c: Record<string, any>): string {
  const files: any[] = c.external_media ?? [];
  if (!files.length) return "";
  const start = c.started_at ? `the call's start (${c.started_at})` : "the call's start";
  const lines = files.map(
    (m) => `- ${m.kind}${m.speaker ? ` · ${m.speaker}` : ""} · offset ${fmtOffset(m.offset_s)}${m.duration_s != null ? ` · ${fmtTime(m.duration_s)} long` : ""} · ${m.uri}`,
  );
  return `**External files** (offsets from ${start}, like transcript times; position in a file = transcript time − its offset)\n${lines.join("\n")}`;
}

// ---------- server ----------

class ToolError extends Error {}

export function makeMcp(api: Api) {
  async function call(auth: string, method: string, path: string, body?: unknown): Promise<any> {
    const res = await api(
      new Request(`http://internal${path}`, {
        method,
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("json") ? await res.json() : await res.text();
    if (!res.ok) throw new ToolError(typeof data === "object" && data?.error ? data.error : `HTTP ${res.status}`);
    return data;
  }
  const q = (params: Record<string, unknown>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const id = (v: unknown, name: string) => {
    if (typeof v !== "string" || !v) throw new ToolError(`${name} is required`);
    return encodeURIComponent(v);
  };

  const tools: Record<string, (auth: string, a: Args) => Promise<string>> = {
    async campaigns(auth, a) {
      const projects: any[] = await call(auth, "GET", "/projects");
      const campaigns: any[] = await call(auth, "GET", `/campaigns${q({ project: a.project_id })}`);
      const out: string[] = [];
      for (const p of projects) {
        const cs = campaigns.filter((c) => c.project_id === p.id);
        if (a.project_id && p.id !== a.project_id) continue;
        out.push(`# ${p.name} (project_id ${p.id})`);
        if (!cs.length) out.push("No campaigns.");
        for (const c of cs) {
          out.push(
            `## ${c.name} (campaign_id ${c.id}) · ${c.status} · ${c.call_count} calls\n### Goals\n${c.goals || "(none)"}` +
              (c.success_test ? `\n### Success test\n${c.success_test}` : ""),
          );
        }
      }
      return out.join("\n\n") || "No projects yet.";
    },

    async calls(auth, a) {
      const rows: any[] = await call(
        auth,
        "GET",
        `/calls${q({ campaign: a.campaign_id, project: a.project_id, since: a.since, untagged: a.untagged ? "true" : "" })}`,
      );
      if (!rows.length) return "No calls match.";
      return rows
        .map((c) => {
          const who = [c.interviewee, c.company].filter(Boolean).join(", ") || "(unknown)";
          return `- ${date(c.occurred_at)} · ${who} · ${c.status}${c.verdict ? ` · ${c.verdict}` : ""} · call_id ${c.id}${c.campaign_id ? "" : " · untagged"}\n  ${c.one_line || c.error || ""}`;
        })
        .join("\n");
    },

    async call_summary(auth, a) {
      const c = await call(auth, "GET", `/calls/${id(a.call_id, "call_id")}`);
      const parts = [callHeader(c)];
      parts.push(c.summary ? summaryText(c.summary.data) : `No summary yet (status ${c.status}).`);
      if (c.notes) parts.push(`**Interviewer's notes:** ${c.notes}`);
      for (const n of c.call_notes ?? []) parts.push(`- Note (${n.author}, ${date(n.created_at)}): ${n.text}`);
      const ext = externalText(c);
      if (ext) parts.push(ext);
      return parts.join("\n\n");
    },

    async campaign_summaries(auth, a) {
      const cid = id(a.campaign_id, "campaign_id");
      const camp = await call(auth, "GET", `/campaigns/${cid}`);
      const rows: any[] = await call(auth, "GET", `/calls${q({ campaign: a.campaign_id })}`);
      rows.reverse(); // oldest first
      const out = [
        `# ${camp.project_name} / ${camp.name} · ${rows.length} calls\n## Goals\n${camp.goals || "(none)"}` +
          (camp.success_test ? `\n## Success test\n${camp.success_test}` : ""),
      ];
      const verdicts: Record<string, number> = {};
      for (const r of rows) {
        const c = await call(auth, "GET", `/calls/${encodeURIComponent(r.id)}`);
        if (c.summary) verdicts[c.summary.data.success_test.verdict] = (verdicts[c.summary.data.success_test.verdict] ?? 0) + 1;
        const brief = a.detail !== "full";
        out.push(`${callHeader(c)}\n\n${c.summary ? summaryText(c.summary.data, brief) : `No summary yet (status ${c.status}).`}`);
      }
      if (Object.keys(verdicts).length) {
        out[0] += `\n## Verdicts so far\n${Object.entries(verdicts).map(([k, v]) => `${k}: ${v}`).join(", ")}`;
      }
      return out.join("\n\n---\n\n");
    },

    async transcript(auth, a) {
      const text: string = await call(
        auth,
        "GET",
        `/calls/${id(a.call_id, "call_id")}/transcript${q({ format: "text", q: a.query, context: a.context, from: a.from, to: a.to })}`,
      );
      const c = await call(auth, "GET", `/calls/${id(a.call_id, "call_id")}`);
      const speakers =
        c.input === "tracks"
          ? `Speakers: "me" = interviewer (${c.interviewer || "our side"}), "them" = interviewee.`
          : c.input === "mixed"
            ? `Speakers are numbered by speech recognition${c.user_speaker ? `; ${c.user_speaker} = interviewer (${c.interviewer || "our side"})` : ""}.`
            : c.input === "speakers"
              ? `Speakers are named participants, each recorded separately (one voice per name)${c.user_speaker ? `; ${c.user_speaker} = our side` : ""}: ${[...new Set(c.media.map((m: { speaker: string }) => m.speaker))].join(", ")}.`
              : "Imported as text.";
      return `${callHeader(c)}\n${speakers}\n\n${text || (a.query ? "No matches." : "No transcript yet.")}`;
    },

    async search(auth, a) {
      if (typeof a.text !== "string" || !a.text.trim()) throw new ToolError("text is required");
      const rows: any[] = await call(auth, "GET", `/search${q({ q: a.text, campaign: a.campaign_id, project: a.project_id })}`);
      if (!rows.length) return "No matches.";
      return rows
        .map(
          (r) =>
            `## ${[r.interviewee, r.title].filter(Boolean).join(" · ") || "(unknown)"} · ${date(r.occurred_at)} · call_id ${r.call_id}\n` +
            r.hits.map((h: any) => `- [${fmtTime(h.start) || "--"}] ${h.speaker || "?"}: ${h.snippet}`).join("\n"),
        )
        .join("\n\n");
    },

    async add_note(auth, a) {
      if (typeof a.text !== "string" || !a.text.trim()) throw new ToolError("text is required");
      await call(auth, "POST", `/calls/${id(a.call_id, "call_id")}/notes`, { text: a.text });
      return "Note added. It will be used the next time this call is summarized.";
    },
  };

  const rpcResult = (rid: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id: rid, result });
  const rpcError = (rid: unknown, code: number, message: string, status = 200) =>
    Response.json({ jsonrpc: "2.0", id: rid ?? null, error: { code, message } }, { status });

  return async function handleMcp(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response("MCP endpoint: POST JSON-RPC here.", { status: 405, headers: { Allow: "POST" } });
    const auth = req.headers.get("authorization") ?? "";
    // Check the key or access token once up front. A 401 points OAuth clients at the protected-resource metadata
    // (RFC 9728), which is how Claude on the web finds where to sign in; an expired token makes it refresh.
    const me = await api(new Request("http://internal/me", { headers: { Authorization: auth } }));
    if (me.status === 401)
      return Response.json(
        { error: auth ? "invalid_token" : "missing API key or access token" },
        { status: 401, headers: { "WWW-Authenticate": challenge(auth ? "invalid_token" : undefined) } },
      );
    const key = await me.json();
    if (key.scope === "recorder") return Response.json({ error: "MCP needs an integration or admin key" }, { status: 403 });

    let msg: any;
    try {
      msg = await req.json();
    } catch {
      return rpcError(null, -32700, "parse error", 400);
    }
    if (Array.isArray(msg)) return rpcError(null, -32600, "batches are not supported", 400);
    const { id: rid, method, params } = msg ?? {};
    if (rid === undefined) return new Response(null, { status: 202 }); // notification

    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return rpcResult(rid, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "callnotes", version: "0.1.0" },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return rpcResult(rid, {});
      case "tools/list":
        return rpcResult(rid, { tools: TOOLS });
      case "tools/call": {
        const tool = tools[params?.name];
        if (!tool) return rpcError(rid, -32602, `unknown tool ${params?.name}`);
        try {
          const text = await tool(auth, params?.arguments ?? {});
          return rpcResult(rid, { content: [{ type: "text", text }] });
        } catch (e) {
          if (e instanceof ToolError) return rpcResult(rid, { content: [{ type: "text", text: e.message }], isError: true });
          console.error(e);
          return rpcResult(rid, { content: [{ type: "text", text: "internal error" }], isError: true });
        }
      }
      default:
        return rpcError(rid, -32601, `method not found: ${method}`);
    }
  };
}
