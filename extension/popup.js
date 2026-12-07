const $ = (id) => document.getElementById(id);
const toBg = (cmd, extra = {}) => chrome.runtime.sendMessage({ target: 'bg-popup', cmd, ...extra });
const msg = (text, err = false) => { $('msg').textContent = text; $('msg').className = err ? 'msg err' : 'msg'; };
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

let servers = [];
let state = null;

async function campaigns(server) {
  const res = await fetch(`${server.url.replace(/\/+$/, '')}/campaigns?status=active`, {
    headers: { Authorization: `Bearer ${server.key}` },
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  return res.json();
}

async function fillCampaigns(select, server, selected) {
  select.innerHTML = '<option value="">Loading…</option>';
  try {
    const list = await campaigns(server);
    select.innerHTML = '<option value="">No campaign (suggest one later)</option>' +
      list.map((c) => `<option value="${c.id}">${esc(c.project_name)} · ${esc(c.name)}</option>`).join('');
    if (selected && list.some((c) => c.id === selected)) select.value = selected;
  } catch (e) {
    select.innerHTML = '<option value="">No campaign</option>';
    msg(`Couldn't load campaigns from ${server.name}: ${e.message}. You can still record; set the campaign later.`, true);
  }
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

async function showIdle(last) {
  $('idle').hidden = false;
  $('live').hidden = true;
  $('server').innerHTML = servers.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('') +
    '<option value="">This computer only (download files)</option>';
  $('server').value = last?.serverId && servers.some((s) => s.id === last.serverId) ? last.serverId : servers[0]?.id ?? '';
  const onServer = () => {
    const s = servers.find((x) => x.id === $('server').value);
    $('remote').hidden = !s;
    if (s) fillCampaigns($('campaign'), s, last?.campaignId);
  };
  $('server').onchange = onServer;
  onServer();
  if (!servers.length) msg('Add your team\'s server in Settings (paste the link from your invite) to upload calls. Without one, recordings are saved to Downloads.');
}

function showLive() {
  $('idle').hidden = true;
  $('live').hidden = false;
  const up = state.uploads.find((u) => u.base === state.rec.base);
  const tick = () => {
    $('elapsed').textContent = fmt((Date.now() - state.rec.t0) / 1000);
    $('liveinfo').textContent = state.rec.server ? `Uploading to ${state.rec.server}` +
      (up ? ` · ${up.sent} chunks sent${up.pending ? `, ${up.pending} waiting` : ''}` : '') : 'Saving to this computer';
  };
  tick();
  setInterval(tick, 1000);
  $('liveremote').hidden = !up;
  if (up) {
    const server = servers.find((s) => s.id === up.serverId);
    if (server) fillCampaigns($('lcampaign'), server, up.campaignId);
    $('linterviewee').value = up.interviewee || '';
    $('lnotes').value = up.notes || '';
    $('save').onclick = async () => {
      const r = await toBg('update', { base: up.base, changes: {
        campaign_id: $('lcampaign').value || null, interviewee: $('linterviewee').value, notes: $('lnotes').value,
      } });
      msg(r?.ok ? 'Saved.' : `Couldn't save: ${r?.error}`, !r?.ok);
    };
    if (up.error) msg(`Upload retrying: ${up.error}. Nothing is lost; chunks stay on this computer until sent.`, true);
  }
}

function showUploads() {
  const waiting = state.uploads.filter((u) => u.stopped);
  if (!waiting.length) return;
  $('uploads').innerHTML = waiting.map((u) => `<div class="card">
    <strong>Finishing upload</strong> to ${esc(u.server)}: ${u.pending} chunks left
    ${u.error ? `<div class="err">${esc(u.error)}</div>` : ''}
    <div class="row" style="margin-top:0.4rem"><button class="secondary outline" data-retry>Retry now</button>
    <button class="secondary outline" data-abandon="${esc(u.base)}">Save to Downloads</button></div></div>`).join('');
  $('uploads').querySelectorAll('[data-retry]').forEach((b) => b.onclick = async () => { await toBg('retry'); location.reload(); });
  $('uploads').querySelectorAll('[data-abandon]').forEach((b) => b.onclick = async () => {
    await toBg('abandon', { base: b.dataset.abandon }); location.reload();
  });
}

$('record').onclick = async () => {
  $('record').disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!/^https?:/.test(tab?.url || '')) throw new Error('Open the call tab (e.g. meet.google.com) and start from there.');
    // Get the stream id here, during the click, while Chrome counts the extension as invoked on this tab.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const res = await toBg('start', { tab: { id: tab.id, url: tab.url }, opts: {
      streamId, serverId: $('server').value || null, campaignId: $('campaign').value || null,
      interviewee: $('interviewee').value, notes: $('notes').value,
    } });
    if (!res?.ok) throw new Error(res?.error || 'Could not start.');
    window.close();
  } catch (e) {
    msg(e.message, true);
    $('record').disabled = false;
  }
};
$('stop').onclick = async () => { await toBg('stop'); window.close(); };

// Newer extension on a server? Its /info says which version it serves.
const newer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
async function checkUpdate() {
  const mine = chrome.runtime.getManifest().version;
  for (const s of servers) {
    try {
      const info = await (await fetch(`${s.url.replace(/\/+$/, '')}/info`)).json();
      if (info.extension_version && newer(info.extension_version, mine)) {
        $('update').hidden = false;
        $('update').innerHTML = `<strong>Update available</strong> (${esc(info.extension_version)}, you have ${esc(mine)}).
          <a href="${esc(s.url.replace(/\/+$/, ''))}/extension.zip" target="_blank">Download</a>, unzip over your current folder,
          then click reload on callnotes in <code>chrome://extensions</code>.`;
        return;
      }
    } catch {}
  }
}

function showWho() {
  const s = servers.find((x) => x.id === ($('server').value || state?.uploads?.[0]?.serverId)) || servers[0];
  if (!s) return;
  $('who').textContent = s.user ? `${s.user} · ${s.name}` : s.name;
  $('dash').hidden = false;
  $('dash').href = `${s.url.replace(/\/+$/, '')}/app`;
}

(async () => {
  const stored = await chrome.storage.local.get(['servers', 'last']);
  servers = stored.servers || [];
  state = await toBg('status');
  if (state?.rec) showLive(); else await showIdle(stored.last);
  showUploads();
  showWho();
  $('server').addEventListener('change', showWho);
  checkUpdate();
})();
