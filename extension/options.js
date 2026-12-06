const $ = (id) => document.getElementById(id);
$('missing').hidden = !location.search.includes('missing');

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
const newId = () => Math.random().toString(36).slice(2, 10);

function render() {
  $('servers').innerHTML = '';
  servers.forEach((s, i) => {
    const div = document.createElement('div');
    div.className = 'server';
    div.innerHTML = `
      <label>Name</label><input data-f="name" placeholder="Katana">
      <label>Server URL</label><input data-f="url" placeholder="https://user-research.example.com">
      <label>Recorder key</label><input data-f="key" type="password" placeholder="cn_…">
      <button data-test>Test</button> <button data-remove>Remove</button> <span data-status></span>`;
    for (const inp of div.querySelectorAll('input')) {
      inp.value = s[inp.dataset.f] || '';
      inp.oninput = () => { s[inp.dataset.f] = inp.value.trim(); };
    }
    div.querySelector('[data-remove]').onclick = () => { servers.splice(i, 1); render(); };
    div.querySelector('[data-test]').onclick = async () => {
      const st = div.querySelector('[data-status]');
      try {
        const res = await fetch(`${s.url.replace(/\/+$/, '')}/me`, { headers: { Authorization: `Bearer ${s.key}` } });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        st.textContent = `Connected as ${body.name} (${body.scope} key).`;
        st.className = 'ok';
      } catch (e) {
        st.textContent = `Failed: ${e.message}`;
        st.className = 'err';
      }
    };
    $('servers').append(div);
  });
}
$('add').onclick = () => { servers.push({ id: newId(), name: '', url: '', key: '' }); render(); };
$('savesrv').onclick = async () => {
  const bad = servers.find((s) => !s.name || !/^https?:\/\//.test(s.url) || !s.key);
  if (bad) { $('srvstatus').textContent = 'Each server needs a name, an http(s) URL and a key.'; $('srvstatus').className = 'err'; return; }
  await chrome.storage.local.set({ servers });
  $('srvstatus').textContent = 'Saved.';
  $('srvstatus').className = 'ok';
};

for (const f of ['stereo', 'keepLocal']) {
  chrome.storage.local.get(f).then((v) => { $(f).checked = !!v[f]; });
  $(f).onchange = () => chrome.storage.local.set({ [f]: $(f).checked });
}
chrome.storage.local.get('servers').then((v) => { servers = v.servers || []; render(); });
checkMic();
