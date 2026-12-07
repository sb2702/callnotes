// Consent page for apps connecting over OAuth (/authorize). Uses the key the dashboard keeps in localStorage; if this
// browser isn't signed in, the person pastes their key or invite link here, as on the dashboard, and then continues.
const $main = document.getElementById("main");
const KEY = "callnotes.key";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const params = Object.fromEntries(new URLSearchParams(location.search));
const render = (html) => { $main.removeAttribute("aria-busy"); $main.innerHTML = html; };

async function post(path, body) {
  const key = localStorage.getItem(KEY);
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function show() {
  const { data } = await post("/oauth/authorize/check", params);
  if (data.redirect) return location.replace(data.redirect); // an OAuth error for a verified client
  if (!data.ok) return render(`<article><h3>Can't connect this app</h3><p class="error">${esc(data.error || "Something went wrong.")}</p></article>`);
  const c = data.client;
  const app = c.verified_host ? `<strong>${esc(c.name)}</strong> <span class="muted">(${esc(c.verified_host)})</span>` : `<strong>${esc(c.name)}</strong> <span class="muted">(unverified name)</span>`;
  const back = c.loopback
    ? `<p class="error small">This app returns to a program on this computer (${esc(c.redirect_host)}). Only allow it if you just started connecting from such a program.</p>`
    : `<p class="small">After you choose, you go back to <strong>${esc(c.redirect_host)}</strong>. Only allow if you started connecting from there.</p>`;
  if (!data.me) return signIn(app, data.org, back);
  if (!data.me.can_connect)
    return render(`<article><h3>Connect ${app}</h3><p>You're signed in as ${esc(data.me.name)}, whose key can only record calls. Ask an admin for a member invite.</p></article>`);
  render(`<article>
    <h3>${app} wants to use ${esc(data.org)}'s research calls as ${esc(data.me.name)}</h3>
    <p>It will be able to read campaigns, calls, summaries and transcripts, and add notes to calls, with your access (${esc(data.me.scope)}).
    You can disconnect it any time on the <em>Connect</em> page.</p>
    ${back}
    <div class="row"><button id="allow" style="width:auto">Allow</button><button id="deny" class="secondary outline" style="width:auto">Cancel</button></div>
    <p class="small muted">Not ${esc(data.me.name)}? <a href="#" id="switch">Use another key</a></p>
  </article>`);
  const decide = async (allow) => {
    document.getElementById("allow").disabled = document.getElementById("deny").disabled = true;
    const r = await post("/oauth/authorize", { ...params, allow });
    if (r.data.redirect) return location.replace(r.data.redirect);
    render(`<article><p class="error">${esc(r.data.error || "Something went wrong.")}</p></article>`);
  };
  document.getElementById("allow").onclick = () => decide(true);
  document.getElementById("deny").onclick = () => decide(false);
  document.getElementById("switch").onclick = (e) => { e.preventDefault(); localStorage.removeItem(KEY); show(); };
}

function signIn(app, org, back) {
  render(`<article>
    <h3>Sign in to ${esc(org)} to connect ${app}</h3>
    <p>Paste your key, or the invite link you were sent.</p>
    <form id="f"><input name="v" placeholder="cn_… or https://…/join/…" required autocomplete="off"><button>Continue</button></form>
    <p id="err" class="error"></p>${back}</article>`);
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    const v = e.target.v.value.trim();
    const err = document.getElementById("err");
    const invite = /\/join\/([\w-]+)/.exec(v);
    if (invite) {
      const r = await fetch(`/invites/${invite[1]}/accept`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return (err.textContent = d.error || "That invite link didn't work.");
      localStorage.setItem(KEY, d.key);
    } else {
      const r = await fetch("/me", { headers: { Authorization: `Bearer ${v}` } });
      if (!r.ok) return (err.textContent = "That key didn't work.");
      localStorage.setItem(KEY, v);
    }
    show();
  };
}

show().catch((e) => render(`<article><p class="error">${esc(e.message)}</p></article>`));
