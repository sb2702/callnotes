// Service worker: starts/stops recordings (from the popup), keeps the badge up to date, downloads local files.
const pad = (n) => String(n).padStart(2, '0');
const badge = (text, color) => {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
};
const title = (t) => chrome.action.setTitle({ title: t });
const getRec = async () => (await chrome.storage.session.get('rec')).rec;
const toOffscreen = (msg) => chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => null);

async function hasOffscreen() {
  return (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0;
}
async function ensureOffscreen() {
  if (!(await hasOffscreen()))
    await chrome.offscreen.createDocument({
      url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'Record tab and microphone audio',
    });
}

/**
 * Starts recording `tab`. opts: { serverId (null = save locally), campaignId, interviewee, notes, streamId? }.
 * The popup passes a streamId it got during the click; without one (tests), it's requested here.
 */
async function startRecording(tab, opts = {}) {
  if (await getRec()) return { error: 'Already recording.' };
  // Only normal web pages can be captured (not chrome://, the new-tab page, or the Web Store).
  if (!/^https?:/.test(tab.url || tab.pendingUrl || '')) {
    return { error: 'Open the call tab (e.g. meet.google.com) and start from there.' };
  }
  try {
    let host = 'tab';
    try { host = new URL(tab.url || tab.pendingUrl).hostname || 'tab'; } catch {}
    const d = new Date();
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
    const base = `call-recordings/${stamp}_${host}`;
    const streamId = opts.streamId || await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    await ensureOffscreen();
    const { servers = [], stereo, keepLocal } = await chrome.storage.local.get(['servers', 'stereo', 'keepLocal']);
    const server = servers.find((s) => s.id === opts.serverId);
    const upload = server && {
      serverId: server.id, serverName: server.name, url: server.url, key: server.key,
      campaignId: opts.campaignId || null, interviewee: opts.interviewee || '', notes: opts.notes || '',
      title: `${host} ${stamp.replace('_', ' ')}`,
    };
    const res = await toOffscreen({ cmd: 'start', streamId, base, stereo: !!stereo, upload, keepLocal: !!keepLocal });
    if (res?.error === 'mic') {
      chrome.tabs.create({ url: 'options.html?missing=1' });
      return { error: 'Microphone access is needed: allow it in the page that just opened, then try again.' };
    }
    if (!res?.ok) throw new Error(res?.error || 'no response from recorder');
    await chrome.storage.session.set({ rec: { tabId: tab.id, base, server: server?.name || null, t0: Date.now() } });
    await chrome.storage.local.set({ last: { serverId: server?.id ?? null, campaignId: opts.campaignId || null } });
    badge('REC', '#d00000');
    title(`Recording${server ? ` to ${server.name}` : ''}. Open to stop.`);
    return { ok: true, base };
  } catch (e) {
    console.error('start failed', e);
    badge('ERR', '#888');
    title(`Could not record: ${e.message}`);
    return { error: e.message };
  }
}

async function stopRecording() {
  if (!(await getRec())) return { ok: true };
  if (await hasOffscreen()) toOffscreen({ cmd: 'stop' });
  else { // recorder died: a fresh offscreen doc finishes what was saved
    await chrome.storage.session.remove('rec');
    await ensureOffscreen();
  }
  return { ok: true };
}

async function status() {
  const rec = await getRec();
  const off = (await hasOffscreen()) ? await toOffscreen({ cmd: 'status' }) : null;
  return { rec, recording: off?.recording || null, uploads: off?.uploads || [] };
}

self.startRecording = startRecording; // used by the test harness
self.stopRecording = stopRecording;

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target === 'bg-popup') {
    const run = {
      start: () => startRecording(msg.tab, msg.opts),
      stop: stopRecording,
      status,
      update: async () => { await ensureOffscreen(); return toOffscreen({ cmd: 'update', base: msg.base, changes: msg.changes }); },
      abandon: async () => { await ensureOffscreen(); return toOffscreen({ cmd: 'abandon', base: msg.base }); },
      retry: async () => { await ensureOffscreen(); return toOffscreen({ cmd: 'retry' }); },
    }[msg.cmd];
    if (!run) return;
    run().then(reply, (e) => reply({ error: e.message }));
    return true;
  }
  if (msg.target !== 'bg') return;
  if (msg.cmd === 'tick') {
    const m = Math.floor(msg.secs / 60);
    badge(m ? `${m}m` : 'REC', '#d00000');
  } else if (msg.cmd === 'download') {
    chrome.downloads.download({ url: msg.url, filename: msg.filename, conflictAction: 'uniquify' })
      .then(reply, (e) => { console.error('download failed', e); reply(null); });
    return true;
  } else if (msg.cmd === 'saved') {
    chrome.storage.session.remove('rec');
    badge('SAVE', '#008000');
    title('Saved to Downloads/call-recordings.');
    setTimeout(() => badge(''), 10000);
  } else if (msg.cmd === 'uploading') {
    chrome.storage.session.remove('rec');
    badge('UP', '#1a73e8');
    title('Uploading the rest of the call…');
  } else if (msg.cmd === 'upload-waiting') {
    badge('WAIT', '#e37400');
    title(`Upload waiting to retry: ${msg.error}. Recording is safe on this computer.`);
  } else if (msg.cmd === 'uploaded') {
    badge('SENT', '#008000');
    title(`Uploaded to ${msg.server}. It will be transcribed and summarized there.`);
    setTimeout(() => badge(''), 10000);
  }
});

// Stop when the recorded tab closes or reloads/navigates (the offscreen doc also stops if the track ends).
chrome.tabs.onRemoved.addListener(async (id) => {
  if ((await getRec())?.tabId === id) toOffscreen({ cmd: 'stop' });
});
chrome.tabs.onUpdated.addListener(async (id, info) => { // full page load = left the call (SPA changes don't fire this)
  if (info.status === 'loading' && (await getRec())?.tabId === id) toOffscreen({ cmd: 'stop' });
});
// After a browser crash/restart or extension reload, the offscreen doc finishes uploads and saves leftovers.
chrome.runtime.onStartup.addListener(ensureOffscreen);
chrome.runtime.onInstalled.addListener(ensureOffscreen);
