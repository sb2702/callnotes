// Offscreen document: captures tab + mic, records 10 s Opus chunks into IndexedDB, and either uploads them to a
// callnotes server as they're recorded or assembles local files on stop.
// A chunk is deleted locally only after the server has confirmed it, so crashes and network drops lose nothing.
const CHUNK_MS = 10000;
const BITRATE = 40000;
const PUMP_MS = 5000;
const toBg = (msg) => chrome.runtime.sendMessage({ target: 'bg', ...msg }).catch(() => null);

// IndexedDB. "chunks": key [filename, seq] → Blob. "uploads": key base → upload state for one call.
const db = new Promise((ok, fail) => {
  const req = indexedDB.open('call-recorder', 2);
  req.onupgradeneeded = () => {
    const d = req.result;
    if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks');
    if (!d.objectStoreNames.contains('uploads')) d.createObjectStore('uploads', { keyPath: 'base' });
  };
  req.onsuccess = () => ok(req.result);
  req.onerror = () => fail(req.error);
});
async function idb(store, mode, fn) {
  const t = (await db).transaction(store, mode);
  const req = fn(t.objectStore(store));
  return new Promise((ok, fail) => {
    t.oncomplete = () => ok(req?.result);
    t.onerror = () => fail(t.error);
  });
}
const fileRange = (file) => IDBKeyRange.bound([file, 0], [file, Infinity]);
const getUpload = (base) => idb('uploads', 'readonly', (s) => s.get(base));
const putUpload = (u) => idb('uploads', 'readwrite', (s) => s.put(u));
// Read-modify-write in one transaction, so the uploader and stop/update never overwrite each other's fields.
async function patchUpload(base, fn) {
  const t = (await db).transaction('uploads', 'readwrite');
  const st = t.objectStore('uploads');
  let out = null;
  st.get(base).onsuccess = (e) => {
    const cur = e.target.result;
    if (cur) { out = { ...cur, ...fn(cur) }; st.put(out); }
  };
  return new Promise((ok, fail) => { t.oncomplete = () => ok(out); t.onerror = () => fail(t.error); });
}

let rec = null;

async function start({ streamId, base, stereo, upload, keepLocal }) {
  if (rec) return { error: 'already recording' };
  const perm = await navigator.permissions.query({ name: 'microphone' });
  if (perm.state !== 'granted') return { error: 'mic' };
  let mic;
  try {
    mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    return { error: e.name === 'NotAllowedError' ? 'mic' : `mic: ${e.message}` };
  }
  const tab = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
  }).catch((e) => { mic.getTracks().forEach((t) => t.stop()); throw new Error(`tab capture: ${e.message}`); });
  const ctx = new AudioContext();
  const tabSrc = ctx.createMediaStreamSource(tab);
  tabSrc.connect(ctx.destination); // tab capture mutes the tab; play it back so the call stays audible

  let streams = { them: tab, me: mic };
  if (stereo && !upload) { // optional single local file: left = them, right = me
    const merge = ctx.createChannelMerger(2);
    const out = ctx.createMediaStreamDestination();
    tabSrc.connect(merge, 0, 0);
    ctx.createMediaStreamSource(mic).connect(merge, 0, 1);
    merge.connect(out);
    streams = { both: out.stream };
  }

  if (upload) {
    await putUpload({
      base, ...upload, keepLocal: !!keepLocal, callId: null, stopped: false, done: false,
      sent: 0, error: '', retryAt: 0, failures: 0, pendingPatch: null, startedAt: Date.now(),
    });
  }

  const s = { base, upload: !!upload, keepLocal: !!keepLocal, ctx, sources: [tab, mic], chain: Promise.resolve(), t0: Date.now() };
  s.recorders = Object.entries(streams).map(([name, stream]) => {
    const file = `${base}_${name}.webm`;
    let seq = 0;
    const r = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: BITRATE });
    r.ondataavailable = (e) => {
      if (!e.data.size) return;
      const key = [file, seq++];
      s.chain = s.chain.then(() => idb('chunks', 'readwrite', (st) => st.put(e.data, key))).catch(console.error);
      if (upload) s.chain.then(pump); // send it now rather than at the next timer tick
    };
    r.start(CHUNK_MS);
    return r;
  });
  s.timer = setInterval(() => toBg({ cmd: 'tick', secs: (Date.now() - s.t0) / 1000 }), CHUNK_MS);
  tab.getAudioTracks()[0].addEventListener('ended', stop); // tab closed
  rec = s;
  if (upload) pump(); // create the call on the server right away
  return { ok: true };
}

async function stop() {
  if (!rec) return;
  const s = rec;
  rec = null;
  clearInterval(s.timer);
  await Promise.all(s.recorders.map((r) => new Promise((ok) => {
    if (r.state === 'inactive') return ok();
    r.addEventListener('stop', ok);
    r.stop();
  })));
  s.sources.forEach((st) => st.getTracks().forEach((t) => t.stop()));
  s.ctx.close();
  await s.chain;
  if (!s.upload) {
    await saveLocal();
    return toBg({ cmd: 'saved' });
  }
  if (s.keepLocal) await saveFiles(trackFiles(s.base), false);
  await patchUpload(s.base, () => ({ stopped: true, retryAt: 0 }));
  toBg({ cmd: 'uploading' });
  pump();
}

// ---------- local files ----------

const trackFiles = (base) => ['them', 'me'].map((t) => `${base}_${t}.webm`);

async function saveFiles(files, deleteAfter) {
  for (const file of files) {
    const blobs = await idb('chunks', 'readonly', (st) => st.getAll(fileRange(file)));
    if (!blobs.length) continue;
    const url = URL.createObjectURL(new Blob(blobs, { type: 'audio/webm' }));
    const id = await toBg({ cmd: 'download', url, filename: file });
    if (id != null && deleteAfter) await idb('chunks', 'readwrite', (st) => st.delete(fileRange(file)));
    setTimeout(() => URL.revokeObjectURL(url), 5 * 60000);
  }
}

// Download every stored file that isn't waiting to be uploaded (local-only calls, or leftovers from a crash).
async function saveLocal() {
  if (rec) return 0; // never touch chunks while a recording is running
  const keys = await idb('chunks', 'readonly', (st) => st.getAllKeys());
  const uploads = await idb('uploads', 'readonly', (st) => st.getAll());
  const owned = new Set(uploads.flatMap((u) => trackFiles(u.base)));
  const files = [...new Set(keys.map((k) => k[0]))].filter((f) => !owned.has(f));
  await saveFiles(files, true);
  return files.length;
}

// ---------- upload ----------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(u, method, path, body, contentType = 'application/json') {
  const res = await fetch(u.url.replace(/\/+$/, '') + path, {
    method,
    headers: { Authorization: `Bearer ${u.key}`, ...(body !== undefined ? { 'Content-Type': contentType } : {}) },
    body: body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status, data.error || `HTTP ${res.status}`);
  return data;
}

let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    const uploads = await idb('uploads', 'readonly', (st) => st.getAll());
    for (const u of uploads) if (!u.done && u.retryAt <= Date.now()) await pumpOne(u);
  } catch (e) {
    console.error('pump', e);
  } finally {
    pumping = false;
  }
}

async function pumpOne(u) {
  const base = u.base;
  try {
    if (!u.callId) {
      const sentMeta = { campaign_id: u.campaignId || null, interviewee: u.interviewee || '', notes: u.notes || '' };
      const call = await api(u, 'POST', '/calls', {
        input: 'tracks', source: 'extension', ...sentMeta, title: u.title || '',
        occurred_at: new Date(u.startedAt).toISOString(),
      });
      // If the user changed something while the call was being created, send it as a patch.
      u = await patchUpload(base, (cur) => {
        const now = { campaign_id: cur.campaignId || null, interviewee: cur.interviewee || '', notes: cur.notes || '' };
        const diff = Object.fromEntries(Object.entries(now).filter(([k, v]) => v !== sentMeta[k]));
        return { callId: call.id, pendingPatch: Object.keys(diff).length ? diff : cur.pendingPatch };
      });
    }
    if (u.pendingPatch) {
      const sent = JSON.stringify(u.pendingPatch);
      await api(u, 'PATCH', `/calls/${u.callId}`, u.pendingPatch);
      // Clear it unless it changed while we were sending.
      u = await patchUpload(base, (cur) => ({ pendingPatch: JSON.stringify(cur.pendingPatch) === sent ? null : cur.pendingPatch }));
    }
    for (const track of ['them', 'me']) {
      const file = `${base}_${track}.webm`;
      const keys = await idb('chunks', 'readonly', (st) => st.getAllKeys(fileRange(file)));
      for (const key of keys) {
        const blob = await idb('chunks', 'readonly', (st) => st.get(key));
        await api(u, 'PUT', `/calls/${u.callId}/media/${track}/chunks/${key[1]}`, blob, 'audio/webm');
        await idb('chunks', 'readwrite', (st) => st.delete(key));
        await patchUpload(base, (cur) => ({ sent: cur.sent + 1 }));
      }
    }
    const fresh = await getUpload(base);
    if (fresh.stopped && (await pendingChunks(base)) === 0 && !fresh.pendingPatch) {
      try {
        await api(fresh, 'POST', `/calls/${fresh.callId}/complete`);
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409 && /not uploading/.test(e.message))) throw e; // already completed
      }
      await idb('uploads', 'readwrite', (st) => st.delete(base));
      toBg({ cmd: 'uploaded', server: fresh.serverName, callId: fresh.callId });
      return;
    }
    await patchUpload(base, () => ({ error: '', failures: 0 }));
  } catch (e) {
    const cur = await patchUpload(base, (c) => ({
      failures: c.failures + 1,
      error: e.message || String(e),
      retryAt: Date.now() + Math.min(60000, 2000 * 2 ** Math.min(c.failures + 1, 5)),
    }));
    if (cur?.stopped) toBg({ cmd: 'upload-waiting', error: cur.error });
  }
}

async function pendingChunks(base) {
  let n = 0;
  for (const f of trackFiles(base)) n += (await idb('chunks', 'readonly', (st) => st.getAllKeys(fileRange(f)))).length;
  return n;
}

async function status() {
  const uploads = await idb('uploads', 'readonly', (st) => st.getAll());
  const list = [];
  for (const u of uploads) {
    list.push({
      base: u.base, server: u.serverName, serverId: u.serverId, callId: u.callId, campaignId: u.campaignId,
      interviewee: u.interviewee, notes: u.notes, stopped: u.stopped, sent: u.sent,
      pending: await pendingChunks(u.base), error: u.error,
    });
  }
  return { recording: rec ? { base: rec.base, secs: (Date.now() - rec.t0) / 1000, upload: rec.upload } : null, uploads: list };
}

// Change campaign / interviewee / notes during or after the call.
async function update({ base, changes }) {
  const u = await patchUpload(base, (cur) => ({
    ...('campaign_id' in changes ? { campaignId: changes.campaign_id } : {}),
    ...('interviewee' in changes ? { interviewee: changes.interviewee } : {}),
    ...('notes' in changes ? { notes: changes.notes } : {}),
    // Before the call exists on the server these go into the create request; after, into a PATCH.
    pendingPatch: cur.callId ? { ...(cur.pendingPatch || {}), ...changes } : cur.pendingPatch,
    retryAt: 0,
  }));
  if (!u) return { error: 'no such upload' };
  await pump();
  return { ok: true };
}

// Give up on an upload: save what's still here to Downloads and forget it.
async function abandon({ base }) {
  await saveFiles(trackFiles(base), true);
  await idb('uploads', 'readwrite', (st) => st.delete(base));
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== 'offscreen') return;
  const handlers = { start, status, update, abandon, retry: async () => {
    const all = await idb('uploads', 'readonly', (st) => st.getAll());
    for (const u of all) await patchUpload(u.base, () => ({ retryAt: 0 }));
    await pump();
    return { ok: true };
  } };
  if (msg.cmd === 'stop') { stop(); return; }
  const h = handlers[msg.cmd];
  if (!h) return;
  h(msg).then(reply, (e) => reply({ error: e.message || e.name }));
  return true;
});

// On load (browser start, after a crash): any recording that was running is over. Finish its upload with what was
// saved, download leftover local-only recordings, and resume uploads.
(async () => {
  const all = await idb('uploads', 'readonly', (st) => st.getAll());
  for (const u of all) if (!u.stopped) await patchUpload(u.base, () => ({ stopped: true, retryAt: 0 }));
  if (await saveLocal()) toBg({ cmd: 'saved' });
  if (all.length) toBg({ cmd: 'uploading' });
  await pump();
  setInterval(pump, PUMP_MS);
})();
