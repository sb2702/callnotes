// callnotes dashboard: campaigns, calls, team, and setup for the extension and MCP. Plain JS, no build step.
// The key lives in this browser's localStorage; every request sends it as a Bearer token.
const $main = document.getElementById("main");
const KEY = "callnotes.key";
let me = null;
let info = { org: "callnotes" };

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const md = (s) => marked.parse(String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
const day = (iso) => String(iso ?? "").slice(0, 10);
const mmss = (s) => (s == null || s < 0 ? "" : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`);
const badge = (v, label) => (v ? `<span class="badge ${esc(v)}">${esc(label ?? v.replace(/_/g, " "))}</span>` : "");
const who = (c) => [c.interviewee, c.company].filter(Boolean).join(", ") || (c.input === "speakers" && c.title) || "Unknown";
const isAdmin = () => me?.scope === "admin";
const canEdit = (c) => me && (me.scope === "admin" || me.scope === "integration" || c.created_by_key === me.id);

async function api(path, { method = "GET", body, raw = false } = {}) {
  const key = localStorage.getItem(KEY);
  const res = await fetch(path, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !path.startsWith("/invites/")) { signOut(); throw new Error("Signed out"); }
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function copyBlock(text, label = "Copy") {
  const id = "c" + Math.random().toString(36).slice(2);
  setTimeout(() => {
    const b = document.getElementById(id);
    if (b) b.onclick = async () => { await navigator.clipboard.writeText(text); b.textContent = "Copied"; setTimeout(() => (b.textContent = label), 1500); };
  });
  return `<pre class="copy"><code>${esc(text)}</code><button id="${id}" class="secondary">${label}</button></pre>`;
}

function go(path) { history.pushState(null, "", path); route(); }
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link]");
  if (a && !e.metaKey && !e.ctrlKey) { e.preventDefault(); go(a.getAttribute("href")); }
});
window.addEventListener("popstate", route);
document.getElementById("signout").onclick = (e) => { e.preventDefault(); signOut(); };

function signOut() { localStorage.removeItem(KEY); me = null; go("/app"); }

function render(html) { $main.removeAttribute("aria-busy"); $main.innerHTML = html; }
function fail(e) { render(`<article><p class="error">${esc(e.message)}</p></article>`); }

// ---------- routing ----------
async function route() {
  $main.setAttribute("aria-busy", "true");
  const path = location.pathname;
  try {
    info = await api("/info");
    document.getElementById("org").textContent = info.org;
    document.title = `${info.org} · callnotes`;
    // A connection link (/app/connect#k=...) signs this browser in too.
    const hk = /[#&]k=([\w-]+)/.exec(location.hash);
    if (hk) { localStorage.setItem(KEY, hk[1]); history.replaceState(null, "", path); }
    const join = /^\/join\/([\w-]+)/.exec(path);
    if (join) return joinPage(join[1]);
    if (!localStorage.getItem(KEY)) return loginPage();
    me = me || (await api("/me"));
    document.getElementById("nav").hidden = false;
    document.getElementById("nav-team").hidden = !isAdmin();
    let m;
    if (path === "/" || path === "/app" || path === "/app/") return campaignsPage();
    if ((m = /^\/app\/campaigns\/([\w-]+)$/.exec(path))) return campaignPage(m[1]);
    if (path === "/app/calls") return callsPage();
    if ((m = /^\/app\/calls\/([\w-]+)$/.exec(path))) return callPage(m[1]);
    if (path === "/app/team") return teamPage();
    if (path === "/app/connect") return connectPage();
    render("<p>Not found.</p>");
  } catch (e) { fail(e); }
}

// ---------- sign in / join ----------
function loginPage() {
  document.getElementById("nav").hidden = true;
  render(`<article style="max-width:32rem;margin:3rem auto">
    <h2>${esc(info.org)} research calls</h2>
    <p>Open the invite link you were sent, or paste a key.</p>
    <form id="f"><input name="key" placeholder="cn_…" required autocomplete="off"><button>Sign in</button></form>
    <p id="err" class="error"></p></article>`);
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    localStorage.setItem(KEY, e.target.key.value.trim());
    try { me = await api("/me"); go("/app"); } catch (err) { localStorage.removeItem(KEY); document.getElementById("err").textContent = err.message; }
  };
}

async function joinPage(token) {
  document.getElementById("nav").hidden = true;
  let inv;
  try { inv = await api(`/invites/${token}/peek`, { method: "POST" }); }
  catch (e) { return render(`<article style="max-width:34rem;margin:3rem auto"><h2>Invite</h2><p class="error">${esc(e.message)}</p><p>Ask whoever sent it for a new link.</p></article>`); }
  render(`<article style="max-width:34rem;margin:3rem auto">
    <h2>Join ${esc(inv.org)}'s research calls</h2>
    <p>This invite sets up <strong>${esc(inv.name)}</strong> as ${inv.scope === "admin" ? "an admin" : `a ${esc(inv.scope)}`}.
    It works once and expires ${esc(day(inv.expires_at))}.</p>
    <button id="accept">Accept and set up</button></article>`);
  document.getElementById("accept").onclick = async () => {
    try {
      const r = await api(`/invites/${token}/accept`, { method: "POST" });
      localStorage.setItem(KEY, r.key);
      me = await api("/me");
      history.replaceState(null, "", "/app/connect");
      document.getElementById("nav").hidden = false;
      connectPage(true);
    } catch (e) { fail(e); }
  };
}

// ---------- connect: extension + MCP ----------
function connectPage(fresh = false) {
  const key = localStorage.getItem(KEY);
  const origin = location.origin;
  const link = `${origin}/app/connect#k=${key}`;
  const slug = (info.org || "callnotes").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const mcp = `claude mcp add --transport http -s local callnotes-${slug} ${origin}/mcp --header "Authorization: Bearer ${key}"`;
  render(`
    ${fresh ? `<article><strong>You're in, ${esc(me.name)}.</strong> Set up the tools you need below; you can come back to this page any time from <em>Connect</em>.</article>` : ""}
    <h2>Connect</h2>
    <article>
      <header><strong>Chrome extension</strong> · records calls and uploads them here</header>
      <ol>
        <li><a href="/extension.zip">Download the extension</a> (version ${esc(info.extension_version)}) and unzip it.</li>
        <li>In Chrome open <code>chrome://extensions</code>, turn on <em>Developer mode</em>, click <em>Load unpacked</em> and pick the unzipped folder.</li>
        <li>In the extension's settings, click <em>Add server</em> and paste this connection link:</li>
      </ol>
      ${copyBlock(link)}
      <p class="small muted">The link contains your personal key: don't share it. Already set up? Nothing to do; the extension tells you when there's an update.</p>
    </article>
    <article>
      <header><strong>Claude Code (MCP)</strong> · lets Claude read calls, summaries and transcripts</header>
      ${me.scope === "recorder" ? `<p>Your key can only record. Ask an admin for a member invite to use MCP.</p>` : `
      <p>Run this in the project folder whose Claude sessions should see ${esc(info.org)}'s calls:</p>
      ${copyBlock(mcp)}
      <p class="small muted">Other MCP clients: Streamable HTTP at <code>${esc(origin)}/mcp</code> with the header <code>Authorization: Bearer &lt;your key&gt;</code>.</p>`}
    </article>
    ${me.scope === "recorder" ? "" : `<article>
      <header><strong>Claude on the web</strong> (and the Claude desktop and mobile apps) · a connector that signs in as you</header>
      <ol>
        <li>In Claude open <em>Settings → Connectors → Add custom connector</em>, name it ${esc(info.org)}, and paste this URL:</li>
      </ol>
      ${copyBlock(`${origin}/mcp`)}
      <ol start="2"><li>Click <em>Connect</em>; this site asks you to allow Claude, then sends you back.</li></ol>
      <p class="small muted">Other apps that sign in with OAuth use the same URL.</p>
    </article>
    <article><header><strong>Connected apps</strong></header><div id="grants" class="small muted">Loading…</div></article>`}
    <details><summary class="muted">Your key</summary>${copyBlock(key)}<p class="small muted">${esc(me.name)} · ${esc(me.scope)}</p></details>`);
  if (me.scope !== "recorder") grantsTable("grants", "/oauth/grants", false);
}

/** Apps connected over OAuth, with Revoke. On the Team page (all = true) an admin sees everyone's. */
async function grantsTable(id, path, all) {
  const box = document.getElementById(id);
  const grants = await api(path).catch(() => []);
  if (!box) return;
  if (!grants.length) { box.textContent = "No apps connected."; return; }
  box.classList.remove("muted");
  box.innerHTML = `<table><tbody>${grants.map((g) => `<tr><td><strong>${esc(g.client_name)}</strong> <span class="muted">${esc(g.client_host)}</span></td>
    ${all ? `<td>${esc(g.person)}</td>` : ""}<td class="muted">connected ${esc(day(g.created_at))} · used ${esc(day(g.last_used_at) || "never")}</td>
    <td><a href="#" data-revoke-grant="${esc(g.id)}" class="secondary">Revoke</a></td></tr>`).join("")}</tbody></table>`;
  box.querySelectorAll("[data-revoke-grant]").forEach((el) => (el.onclick = async (e) => {
    e.preventDefault();
    if (!confirm("Disconnect this app? It stops working until someone connects it again.")) return;
    await api(`/oauth/grants/${el.dataset.revokeGrant}`, { method: "DELETE" });
    grantsTable(id, path, all);
  }));
}

// ---------- campaigns ----------
async function campaignsPage() {
  const [projects, campaigns] = await Promise.all([api("/projects"), api("/campaigns")]);
  const byProject = projects.map((p) => ({ p, cs: campaigns.filter((c) => c.project_id === p.id) }));
  render(`
    <div class="row spread"><h2>Campaigns</h2><button id="new" class="outline">New campaign</button></div>
    ${byProject.length ? "" : "<p>No projects yet. Create a campaign to start.</p>"}
    ${byProject.map(({ p, cs }) => `
      <section>
        <div class="row spread"><h3>${esc(p.name)}</h3><a href="#" data-project="${esc(p.id)}" class="small secondary">Edit project context</a></div>
        <div class="cards">${cs.map((c) => `
          <article data-href="/app/campaigns/${esc(c.id)}">
            <div class="row spread"><strong>${esc(c.name)}</strong>${badge(c.status)}</div>
            <p class="muted small clamp">${esc(c.goals || "No goals written yet.")}</p>
            <footer class="small">${c.call_count} call${c.call_count === 1 ? "" : "s"}</footer>
          </article>`).join("") || '<p class="muted">No campaigns.</p>'}
        </div>
      </section>`).join("")}
    <dialog id="dlg"></dialog>`);
  $main.querySelectorAll("[data-href]").forEach((el) => (el.onclick = () => go(el.dataset.href)));
  $main.querySelectorAll("[data-project]").forEach((el) => (el.onclick = (e) => { e.preventDefault(); projectDialog(projects.find((p) => p.id === el.dataset.project)); }));
  document.getElementById("new").onclick = () => newCampaignDialog(projects);
}

function projectDialog(p) {
  const dlg = document.getElementById("dlg");
  dlg.innerHTML = `<article style="min-width:min(40rem,90vw)"><h3>${esc(p.name)}</h3>
    <form id="pf"><label>Name<input name="name" value="${esc(p.name)}"></label>
    <label>Context <span class="muted small">(what it is, who it's for, what you know: every summary reads this)</span>
    <textarea name="context" rows="12">${esc(p.context)}</textarea></label>
    <div class="row"><button>Save</button><button type="button" class="secondary" id="cancel">Cancel</button></div></form></article>`;
  dlg.showModal();
  document.getElementById("cancel").onclick = () => dlg.close();
  document.getElementById("pf").onsubmit = async (e) => {
    e.preventDefault();
    await api(`/projects/${p.id}`, { method: "PATCH", body: { name: e.target.name.value, context: e.target.context.value } });
    dlg.close(); route();
  };
}

function newCampaignDialog(projects) {
  const dlg = document.getElementById("dlg");
  dlg.innerHTML = `<article style="min-width:min(40rem,90vw)"><h3>New campaign</h3>
    <form id="cf">
      <label>Project<select name="project"><option value="">New project…</option>${projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></label>
      <div id="np"><label>Project name<input name="pname"></label>
      <label>Project context<textarea name="pcontext" rows="4" placeholder="What it is, who it's for, what you know so far"></textarea></label></div>
      <label>Campaign name<input name="name" required placeholder="Customer discovery"></label>
      <label>Research goals<textarea name="goals" rows="5" placeholder="- What do we want to learn?\n- ..."></textarea></label>
      <label>Success test <span class="muted small">(optional)</span><input name="success_test" placeholder="Continue if at least 4 of 10 teams ..."></label>
      <div class="row"><button>Create</button><button type="button" class="secondary" id="cancel">Cancel</button></div>
    </form></article>`;
  dlg.showModal();
  const f = document.getElementById("cf");
  const sync = () => (document.getElementById("np").hidden = !!f.project.value);
  f.project.onchange = sync;
  if (projects.length) { f.project.value = projects[0].id; sync(); }
  document.getElementById("cancel").onclick = () => dlg.close();
  f.onsubmit = async (e) => {
    e.preventDefault();
    let pid = f.project.value;
    if (!pid) pid = (await api("/projects", { method: "POST", body: { name: f.pname.value, context: f.pcontext.value } })).id;
    const c = await api("/campaigns", { method: "POST", body: { project_id: pid, name: f.name.value, goals: f.goals.value, success_test: f.success_test.value } });
    dlg.close(); go(`/app/campaigns/${c.id}`);
  };
}

async function campaignPage(id) {
  const [c, calls] = await Promise.all([api(`/campaigns/${id}`), api(`/calls?campaign=${id}`)]);
  const verdicts = {};
  for (const x of calls) if (x.verdict) verdicts[x.verdict] = (verdicts[x.verdict] || 0) + 1;
  render(`
    <p class="small"><a href="/app" data-link>Campaigns</a> / ${esc(c.project_name)}</p>
    <div class="row spread"><h2>${esc(c.name)}</h2>${badge(c.status)}</div>
    <div class="grid-2">
      <div>
        <h4>${calls.length} call${calls.length === 1 ? "" : "s"} ${Object.entries(verdicts).map(([k, v]) => badge(k, `${k.replace(/_/g, " ")}: ${v}`)).join(" ")}</h4>
        ${callTable(calls)}
      </div>
      <div><article>
        <form id="cf">
          <label>Research goals<textarea name="goals" rows="8">${esc(c.goals)}</textarea></label>
          <label>Success test<textarea name="success_test" rows="2">${esc(c.success_test)}</textarea></label>
          <details><summary class="small">Summary template</summary><textarea name="template" rows="5" placeholder="Optional: headings or questions every summary should answer">${esc(c.template)}</textarea></details>
          <label><input type="checkbox" role="switch" name="active" ${c.status === "active" ? "checked" : ""}> Active (shown in the extension)</label>
          <div class="row"><button>Save</button><span id="saved" class="small muted"></span></div>
          <p class="small muted">Changing goals affects new summaries. Re-summarize a call from its page to apply them.</p>
        </form>
      </article></div>
    </div>`);
  bindCallRows();
  document.getElementById("cf").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    await api(`/campaigns/${id}`, { method: "PATCH", body: { goals: f.goals.value, success_test: f.success_test.value, template: f.template.value, status: f.active.checked ? "active" : "closed" } });
    document.getElementById("saved").textContent = "Saved.";
  };
}

// ---------- calls ----------
function callTable(calls, showCampaign = false, campaigns = []) {
  if (!calls.length) return '<p class="muted">No calls yet.</p>';
  const cname = (id) => campaigns.find((c) => c.id === id)?.name ?? "";
  return `<table class="striped"><thead><tr><th>Date</th><th>Who</th>${showCampaign ? "<th>Campaign</th>" : ""}<th>Summary</th><th></th></tr></thead><tbody>
    ${calls.map((c) => `<tr class="click" data-href="/app/calls/${esc(c.id)}">
      <td class="small">${esc(day(c.occurred_at))}</td><td><strong>${esc(who(c))}</strong></td>
      ${showCampaign ? `<td class="small">${c.campaign_id ? esc(cname(c.campaign_id)) : '<span class="muted">untagged</span>'}</td>` : ""}
      <td class="small">${esc(c.one_line || c.error || "")}</td>
      <td>${c.status === "done" ? badge(c.verdict) : badge(c.status)}</td></tr>`).join("")}
  </tbody></table>`;
}
const bindCallRows = () => $main.querySelectorAll("tr[data-href]").forEach((el) => (el.onclick = () => go(el.dataset.href)));

async function callsPage() {
  const q = new URLSearchParams(location.search);
  const [calls, campaigns] = await Promise.all([api(`/calls?${q.get("untagged") ? "untagged=true" : ""}`), api("/campaigns")]);
  render(`
    <div class="row spread"><h2>Calls</h2>
      <form id="sf" class="row" role="search"><input type="search" name="q" placeholder="Search transcripts" value="${esc(q.get("q") || "")}"><button>Search</button></form></div>
    <div id="results"></div>
    <p class="small"><a href="${q.get("untagged") ? "/app/calls" : "/app/calls?untagged=1"}" data-link>${q.get("untagged") ? "Show all calls" : "Show untagged calls only"}</a></p>
    ${callTable(calls, true, campaigns)}`);
  bindCallRows();
  document.getElementById("sf").onsubmit = async (e) => {
    e.preventDefault();
    const text = e.target.q.value.trim();
    const box = document.getElementById("results");
    if (!text) return (box.innerHTML = "");
    const hits = await api(`/search?q=${encodeURIComponent(text)}`);
    box.innerHTML = `<article><header>${hits.length} call${hits.length === 1 ? "" : "s"} mention “${esc(text)}”</header>${hits.map((h) => `
      <p><a href="/app/calls/${esc(h.call_id)}" data-link><strong>${esc(h.interviewee || h.title || "Unknown")}</strong></a> <span class="muted small">${esc(day(h.occurred_at))}</span><br>
      ${h.hits.slice(0, 3).map((x) => `<span class="small">[${mmss(x.start)}] ${esc(x.speaker)}: ${esc(x.snippet).replace(/«/g, "<mark>").replace(/»/g, "</mark>")}</span>`).join("<br>")}</p>`).join("")}</article>`;
  };
}

async function callPage(id) {
  const [c, campaigns, tr] = await Promise.all([api(`/calls/${id}`), api("/campaigns"), api(`/calls/${id}/transcript`).catch(() => ({ segments: [] }))]);
  const s = c.summary?.data;
  const editable = canEdit(c);
  const list = (title, items) => (items?.length ? `<h4>${title}</h4><ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : "");
  render(`
    <p class="small"><a href="/app/calls" data-link>Calls</a>${c.campaign ? ` / <a href="/app/campaigns/${esc(c.campaign.id)}" data-link>${esc(c.campaign.name)}</a>` : ""}</p>
    <div class="row spread"><h2>${esc(who(c))}</h2><div>${badge(c.status)} ${s ? badge(s.success_test.verdict) : ""}</div></div>
    <p class="muted small">${esc(day(c.occurred_at))}${c.duration_s ? ` · ${Math.round(c.duration_s / 60)} min` : ""} · interviewer ${esc(c.interviewer || "?")} · ${esc(c.source)}${c.title ? ` · ${esc(c.title)}` : ""}</p>
    ${c.error ? `<p class="error">${esc(c.error)}</p>` : ""}
    ${!c.campaign_id && c.suggested_campaign_id ? `<article>Suggested campaign: <strong>${esc(campaigns.find((x) => x.id === c.suggested_campaign_id)?.name ?? "")}</strong> ${editable ? `<button class="outline" id="accept-sug" style="width:auto">Use it</button>` : ""}</article>` : ""}
    <div class="grid-2">
      <div>
        ${s ? `
          <article class="summary">
            <p><strong>${esc(s.one_line)}</strong></p>
            <p class="small"><strong>Success test:</strong> ${esc(s.success_test.verdict.replace(/_/g, " "))}. ${esc(s.success_test.reason)}</p>
            ${md(s.summary_markdown)}
            ${list("Pains", s.pains)}${list("Workarounds", s.workarounds)}${list("Requests", s.requests)}
            ${s.willingness_to_pay ? `<h4>Willingness to pay</h4><p>${esc(s.willingness_to_pay)}</p>` : ""}
            ${s.quotes?.length ? `<h4>Quotes</h4>${s.quotes.map((q) => `<div class="quote">“${esc(q.text)}” <span class="muted small">${esc(q.speaker)}${q.at_seconds >= 0 ? ` · <a href="#" data-seek="${q.at_seconds}" data-speaker="${esc(q.speaker)}">${mmss(q.at_seconds)}</a>` : ""}</span></div>`).join("")}` : ""}
            ${list("Follow-ups", s.follow_ups)}
            <footer class="small muted">Summary v${c.summary.version} · ${esc(c.summary.model)} · ${esc(day(c.summary.created_at))}</footer>
          </article>` : `<article><p class="muted">No summary yet (${esc(c.status)}).</p></article>`}
      </div>
      <div>
        <article>
          <label>Campaign<select id="camp" ${editable ? "" : "disabled"}><option value="">No campaign</option>${campaigns.map((x) => `<option value="${esc(x.id)}" ${x.id === c.campaign_id ? "selected" : ""}>${esc(x.project_name)} · ${esc(x.name)}</option>`).join("")}</select></label>
          ${editable ? `<div class="row"><label style="flex:1">Interviewee<input id="iv" value="${esc(c.interviewee)}"></label><label style="flex:1">Company<input id="co" value="${esc(c.company)}"></label></div>
          <div class="row"><button id="savecall" class="outline" style="width:auto">Save</button>
          <button id="rerun" class="secondary outline" style="width:auto">Re-summarize</button>
          <button id="del" class="secondary outline" style="width:auto">Delete</button></div>` : ""}
          <p class="small muted" id="msg"></p>
        </article>
        ${c.media.filter((m) => m.complete).length ? `<article><header>Audio</header>${c.media.filter((m) => m.complete).map((m) => `
          <label class="small">${m.speaker ? esc(m.speaker) : m.track === "them" ? "Their side" : m.track === "me" ? "Our side" : "Recording"}</label>
          <audio controls preload="none" data-track="${esc(m.track)}" style="width:100%"></audio>`).join("")}</article>` : ""}
        ${c.external_media?.length ? `<article><header>External files</header>${c.external_media.map((m) => `
          <p class="small"><strong>${esc(m.kind)}</strong>${m.speaker ? ` · ${esc(m.speaker)}` : ""} · at ${m.offset_s < 0 ? "-" + mmss(-m.offset_s) : mmss(m.offset_s)}${m.duration_s != null ? ` · ${mmss(m.duration_s)} long` : ""}</p>`).join("")}
          <p class="small muted">Offsets are from the start of the call, like transcript times.</p></article>` : ""}
        <article><header class="row spread"><span>Transcript</span><input id="tf" type="search" placeholder="Filter" style="max-width:12rem;margin:0"></header>
          <div class="transcript" id="tr">${tr.segments.map((g) => `<p data-start="${g.start ?? ""}" data-speaker="${esc(g.speaker)}"><span class="t">${mmss(g.start)}</span><span class="s">${esc(g.speaker || "?")}</span>${esc(g.text)}</p>`).join("") || '<span class="muted">No transcript.</span>'}</div></article>
        <article><header>Notes</header>
          ${(c.call_notes || []).map((n) => `<p class="small"><strong>${esc(n.author)}</strong> <span class="muted">${esc(day(n.created_at))}</span><br>${esc(n.text)}</p>`).join("") || '<p class="small muted">No notes.</p>'}
          ${c.notes ? `<p class="small"><strong>Recorder's note</strong><br>${esc(c.notes)}</p>` : ""}
          <form id="nf"><textarea name="text" rows="2" placeholder="Add a note (used in the next summary)"></textarea><button class="outline">Add note</button></form>
        </article>
      </div>
    </div>`);

  // Audio needs the key, so it's fetched as a blob the first time someone plays it.
  const players = [...$main.querySelectorAll("audio[data-track]")];
  for (const a of players) {
    a.addEventListener("play", async () => {
      if (a.src) return;
      const res = await api(`/calls/${id}/media/${a.dataset.track}`, { raw: true });
      a.src = URL.createObjectURL(await res.blob());
      a.play();
    }, { once: false });
  }
  // With one track per named speaker, play that person's track, which starts at its offset into the call. A person
  // recorded in several files has several tracks: take the last one that started at or before the line.
  const trackFor = (t, speaker) => {
    const mine = c.media.filter((x) => x.complete && x.speaker === speaker).sort((a, b) => a.offset_s - b.offset_s);
    return mine.filter((x) => x.offset_s <= Number(t)).pop() || mine[0];
  };
  const seek = async (t, speaker) => {
    const m = c.input === "speakers" && trackFor(t, speaker);
    const a = (m && players.find((p) => p.dataset.track === m.track)) || players.find((p) => p.dataset.track !== "me") || players[0];
    if (!a) return;
    if (!a.src) { const res = await api(`/calls/${id}/media/${a.dataset.track}`, { raw: true }); a.src = URL.createObjectURL(await res.blob()); }
    a.currentTime = Math.max(0, Number(t) - (m ? m.offset_s : 0)); a.play();
  };
  $main.querySelectorAll("[data-seek]").forEach((el) => (el.onclick = (e) => { e.preventDefault(); seek(el.dataset.seek, el.dataset.speaker); }));
  $main.querySelectorAll("#tr p[data-start]").forEach((el) => (el.onclick = () => el.dataset.start !== "" && seek(el.dataset.start, el.dataset.speaker)));
  document.getElementById("tf").oninput = (e) => {
    const q = e.target.value.toLowerCase();
    $main.querySelectorAll("#tr p").forEach((p) => (p.hidden = q && !p.textContent.toLowerCase().includes(q)));
  };
  const msg = (t) => (document.getElementById("msg").textContent = t);
  const patch = async (body) => { await api(`/calls/${id}`, { method: "PATCH", body }); };
  if (editable) {
    document.getElementById("camp").onchange = async (e) => { await patch({ campaign_id: e.target.value || null }); msg("Campaign changed; re-summarizing against its goals."); };
    document.getElementById("savecall").onclick = async () => { await patch({ interviewee: document.getElementById("iv").value, company: document.getElementById("co").value }); msg("Saved."); };
    document.getElementById("rerun").onclick = async () => { await api(`/calls/${id}/rerun`, { method: "POST", body: { step: "summarize" } }); msg("Re-summarizing: refresh in a minute."); };
    document.getElementById("del").onclick = async () => {
      if (!confirm("Delete this call, its audio and transcript?")) return;
      await api(`/calls/${id}`, { method: "DELETE" }); go("/app/calls");
    };
    const sug = document.getElementById("accept-sug");
    if (sug) sug.onclick = async () => { await patch({ campaign_id: c.suggested_campaign_id }); route(); };
  }
  document.getElementById("nf").onsubmit = async (e) => {
    e.preventDefault();
    if (!e.target.text.value.trim()) return;
    await api(`/calls/${id}/notes`, { method: "POST", body: { text: e.target.text.value } });
    route();
  };
}

// ---------- team (admins) ----------
async function teamPage() {
  if (!isAdmin()) return render("<p>Only admins manage the team.</p>");
  const [keys, invites] = await Promise.all([api("/keys"), api("/invites")]);
  const pending = invites.filter((i) => !i.accepted_at && i.expires_at > new Date().toISOString());
  render(`
    <h2>Team</h2>
    <article>
      <header><strong>Invite someone</strong></header>
      <form id="inv" class="row">
        <input name="name" placeholder="Name" required style="flex:2">
        <select name="scope" style="flex:1">
          <option value="member">Member: records calls, reads everything, uses Claude</option>
          <option value="admin">Admin: also manages the team</option>
          <option value="integration">Integration: an app or service (no person)</option>
        </select>
        <button style="width:auto">Create invite link</button>
      </form>
      <div id="newinv"></div>
    </article>
    ${pending.length ? `<h4>Open invites</h4><table><tbody>${pending.map((i) => `<tr><td>${esc(i.name)}</td><td>${badge(i.scope)}</td><td class="small muted">expires ${esc(day(i.expires_at))}</td>
      <td><a href="#" data-del-inv="${esc(i.id)}" class="small secondary">Cancel</a></td></tr>`).join("")}</tbody></table>` : ""}
    <h4>People and apps</h4>
    <table class="striped"><thead><tr><th>Name</th><th>Role</th><th>Added</th><th>Last used</th><th></th></tr></thead><tbody>
      ${keys.map((k) => `<tr><td>${esc(k.name)}${k.id === me.id ? ' <span class="muted small">(you)</span>' : ""}</td><td>${badge(k.scope)}</td>
        <td class="small">${esc(day(k.created_at))}</td><td class="small">${esc(day(k.last_used_at) || "never")}</td>
        <td>${k.revoked_at ? '<span class="muted small">revoked</span>' : k.id === me.id ? "" : `<a href="#" data-revoke="${esc(k.id)}" class="small secondary">Revoke</a>`}</td></tr>`).join("")}
    </tbody></table>
    <h4>Connected apps</h4><p class="small muted">Apps people connected by signing in (such as Claude on the web). Revoking a person also disconnects their apps.</p>
    <div id="allgrants" class="small muted">Loading…</div>`);
  grantsTable("allgrants", "/oauth/grants?all=true", true);
  document.getElementById("inv").onsubmit = async (e) => {
    e.preventDefault();
    const r = await api("/invites", { method: "POST", body: { name: e.target.name.value, scope: e.target.scope.value } });
    document.getElementById("newinv").innerHTML = `<p>Send this to ${esc(r.name)}. It works once, until ${esc(day(r.expires_at))}:</p>${copyBlock(r.url)}`;
    e.target.reset();
  };
  $main.querySelectorAll("[data-revoke]").forEach((el) => (el.onclick = async (e) => {
    e.preventDefault();
    if (!confirm("Revoke this key? Its extension, Claude setup and connected apps stop working; its calls stay.")) return;
    await api(`/keys/${el.dataset.revoke}`, { method: "DELETE" }); route();
  }));
  $main.querySelectorAll("[data-del-inv]").forEach((el) => (el.onclick = async (e) => {
    e.preventDefault(); await api(`/invites/${el.dataset.delInv}`, { method: "DELETE" }); route();
  }));
}

route();
