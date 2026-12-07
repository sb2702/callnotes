const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
$('missing').hidden = !location.search.includes('missing');
$('version').textContent = chrome.runtime.getManifest().version;

async function checkMic() {
  const p = await navigator.permissions.query({ name: 'microphone' });
  $('mic').textContent = p.state === 'granted' ? 'Granted.' : `Microphone: ${p.state}`;
}
$('grant').onclick = async () => {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
  } catch (e) {
    $('mic').textContent = `Denied (${e.name}). Allow it via the site-settings icon and retry.`;
    return;
  }
  checkMic();
};

let servers = [];
const save = () => chrome.storage.local.set({ servers });
const newId = () => Math.random().toString(36).slice(2, 10);

async function getJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

/** Checks a key against a server and returns the server entry to store. */
async function describe(url, key, name) {
  const base = url.replace(/\/+$/, '');
  const [info, me] = await Promise.all([
    getJson(`${base}/info`).catch(() => ({})),
    getJson(`${base}/me`, { headers: { Authorization: `Bearer ${key}` } }),
  ]);
  return { id: newId(), name: name || info.org || new URL(base).hostname, url: base, key, user: me.name, scope: me.scope };
}

/** Turns an invite link (/join/<token>) or a connection link (#k=<key>) into a stored server. */
async function connect(link) {
  const u = new URL(link.trim());
  const base = u.origin;
  const join = /^\/join\/([\w-]+)/.exec(u.pathname);
  if (join) {
    const r = await getJson(`${base}/invites/${join[1]}/accept`, { method: 'POST' });
    return describe(r.url || base, r.key, r.org);
  }
  const k = /[#&]k=([\w-]+)/.exec(u.hash);
  if (k) return describe(base, k[1]);
  throw new Error('That link has no invite or key in it. Use the link from your invite email or the dashboard\'s Connect page.');
}

function addOrReplace(s) {
  const i = servers.findIndex((x) => x.url === s.url);
  if (i >= 0) servers[i] = { ...s, id: servers[i].id }; else servers.push(s);
  save();
  render();
}

$('connect').onsubmit = async (e) => {
  e.preventDefault();
  const st = $('cstatus');
  st.className = 'muted'; st.textContent = 'Connecting…';
  try {
    const s = await connect(e.target.link.value);
    addOrReplace(s);
    st.className = 'ok'; st.textContent = `Connected to ${s.name} as ${s.user}.`;
    e.target.reset();
  } catch (err) {
    st.className = 'err'; st.textContent = `Couldn't connect: ${err.message}`;
  }
};
$('manual').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    addOrReplace(await describe(f.url.value.trim(), f.key.value.trim(), f.name.value.trim()));
    f.reset();
  } catch (err) { alert(`Couldn't connect: ${err.message}`); }
};

function render() {
  $('servers').innerHTML = servers.length ? servers.map((s, i) => `
    <article class="server">
      <header><strong>${esc(s.name)}</strong><span>
        <button class="secondary outline" data-test="${i}">Test</button>
        <button class="secondary outline" data-remove="${i}">Remove</button></span></header>
      <div class="muted">${esc(s.url)} · ${esc(s.user || '')} ${s.scope ? `(${esc(s.scope)})` : ''} · <a href="${esc(s.url)}/app" target="_blank">dashboard</a></div>
      <div data-status="${i}"></div>
    </article>`).join('') : '<p class="muted">No servers yet: paste the link from your invite below.</p>';
  document.querySelectorAll('[data-remove]').forEach((b) => (b.onclick = () => {
    servers.splice(Number(b.dataset.remove), 1); save(); render();
  }));
  document.querySelectorAll('[data-test]').forEach((b) => (b.onclick = async () => {
    const s = servers[Number(b.dataset.test)];
    const st = document.querySelector(`[data-status="${b.dataset.test}"]`);
    try {
      const me = await getJson(`${s.url}/me`, { headers: { Authorization: `Bearer ${s.key}` } });
      st.className = 'ok'; st.textContent = `Connected as ${me.name} (${me.scope}).`;
    } catch (e) { st.className = 'err'; st.textContent = `Failed: ${e.message}`; }
  }));
}

for (const f of ['stereo', 'keepLocal']) {
  chrome.storage.local.get(f).then((v) => { $(f).checked = !!v[f]; });
  $(f).onchange = () => chrome.storage.local.set({ [f]: $(f).checked });
}
chrome.storage.local.get('servers').then((v) => { servers = v.servers || []; render(); });
checkMic();
