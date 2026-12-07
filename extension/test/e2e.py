"""End-to-end test: the extension in Chromium records a local 440 Hz "call" tab + a 1000 Hz fake mic and uploads to a
local callnotes server (fake transcriber and summarizer).
Usage: python3 extension/test/e2e.py   (needs bun, playwright, ffmpeg; uses --headless=new)
"""
import urllib.error
import functools, glob, hashlib, http.server, json, os, re, socket, subprocess, sys, tempfile, threading, time, urllib.request
from playwright.sync_api import sync_playwright

EXT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(os.path.dirname(EXT), 'server')
CHROME = os.environ.get('CHROME') or sorted(glob.glob(os.path.expanduser('~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome')))[-1]
ext_id = ''.join(chr(ord('a') + int(c, 16)) for c in hashlib.sha256(EXT.encode()).hexdigest()[:32])

tmp = tempfile.mkdtemp(prefix='callnotes-ext-')
mic_wav = os.path.join(tmp, 'mic.wav')
subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=1000:d=30', '-ar', '48000', mic_wav], check=True)


# ---------- fake call page ----------
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=os.path.dirname(os.path.abspath(__file__))))
threading.Thread(target=srv.serve_forever, daemon=True).start()
PAGE = f'http://127.0.0.1:{srv.server_port}/page.html'

# ---------- callnotes server ----------
s = socket.socket(); s.bind(('127.0.0.1', 0)); PORT = s.getsockname()[1]; s.close()
URL = f'http://127.0.0.1:{PORT}'
SENV = {**os.environ, 'DATA_DIR': os.path.join(tmp, 'server'), 'STORAGE': 'local', 'TRANSCRIBE_PROVIDER': 'fake',
        'LLM_PROVIDER': 'fake', 'PORT': str(PORT), 'WORKER_POLL_MS': '500', 'S3_BUCKET': '',
        'ORG_NAME': 'Acme', 'PUBLIC_URL': URL}
server_proc = None


def server_start():
    global server_proc
    server_proc = subprocess.Popen(['bun', 'src/index.ts'], cwd=SERVER, env=SENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        try:
            urllib.request.urlopen(URL + '/health'); return
        except Exception:
            time.sleep(0.2)
    raise SystemExit('server did not start')


def server_stop():
    server_proc.terminate(); server_proc.wait()


def cli(*args):
    out = subprocess.run(['bun', 'src/cli.ts', *args], cwd=SERVER, env=SENV, capture_output=True, text=True, check=True).stdout
    return out.strip().splitlines()[-1]


def api(key, method, path, body=None, raw=False):
    req = urllib.request.Request(URL + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req) as r:
        return r.read() if raw else json.load(r)


def wait_for(fn, what, timeout=60):
    for _ in range(timeout * 2):
        v = fn()
        if v: return v
        time.sleep(0.5)
    raise SystemExit(f'timed out waiting for {what}')


# ---------- audio checks ----------
def band_db(path, f):
    out = subprocess.run(['ffmpeg', '-i', path, '-af', f'bandpass=f={f}:width_type=q:w=8,volumedetect', '-f', 'null', '-'],
                         capture_output=True, text=True).stderr
    return float(re.search(r'mean_volume: (-?[\d.]+|-inf)', out).group(1).replace('-inf', '-200'))


def decoded_secs(path):
    out = subprocess.run(['ffmpeg', '-i', path, '-f', 'null', '-'], capture_output=True, text=True).stderr
    h, m, sec = re.findall(r'time=(\d+):(\d+):([\d.]+)', out)[-1]
    return int(h) * 3600 + int(m) * 60 + float(sec)


def check_server_call(call_id, dur, tol=4):
    c = wait_for(lambda: (lambda c: c if c['status'] in ('done', 'failed') else None)(api(INT, 'GET', f'/calls/{call_id}')),
                 f'call {call_id} done')
    assert c['status'] == 'done', c
    for track, hi, lo in (('them', 440, 1000), ('me', 1000, 440)):
        path = os.path.join(tmp, f'{call_id}_{track}.webm')
        open(path, 'wb').write(api(INT, 'GET', f'/calls/{call_id}/media/{track}', raw=True))
        secs, a, b = decoded_secs(path), band_db(path, hi), band_db(path, lo)
        print(f'  {track}: {secs:.1f}s, {hi} Hz {a:.0f} dB vs {lo} Hz {b:.0f} dB')
        assert a > b + 15, f'{track} has the wrong tone'
        assert abs(secs - dur) < tol, f'{track} duration {secs} != ~{dur}'
    return c


def toggle_start(sw, page, opts):
    page.bring_to_front()
    r = sw.evaluate("([u, o]) => chrome.tabs.query({active: true, lastFocusedWindow: true}).then(([t]) => startRecording({...t, url: u}, o))",
                    [page.url, opts])
    assert r.get('ok'), r
    return r['base']


def ext_status(sw):
    return sw.evaluate("chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']}).then(c => c.length ? "
                       "chrome.runtime.sendMessage({target: 'offscreen', cmd: 'status'}) : null)")


def badge(sw):
    return sw.evaluate("chrome.action.getBadgeText({})")


server_start()
ADMIN = next(l for l in subprocess.run(['bun', 'src/cli.ts', 'admin', 'init'], cwd=SERVER, env=SENV, capture_output=True, text=True, check=True).stdout.splitlines() if l.startswith('cn_'))
INVITE = cli('invite', 'Sam', 'member')
INT = cli('keys', 'create', 'test', 'integration')
P = api(INT, 'POST', '/projects', {'name': 'WebCodecs Cloud'})['id']
C1 = api(INT, 'POST', '/campaigns', {'project_id': P, 'name': 'Customer discovery', 'goals': 'g'})['id']
C2 = api(INT, 'POST', '/campaigns', {'project_id': P, 'name': 'Second campaign', 'goals': 'g2'})['id']

os.makedirs(os.path.join(tmp, 'profile', 'Default'))
with open(os.path.join(tmp, 'profile', 'Default', 'Preferences'), 'w') as f:
    json.dump({'download': {'default_directory': os.path.join(tmp, 'Downloads'), 'prompt_for_download': False}}, f)

try:
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            os.path.join(tmp, 'profile'), executable_path=CHROME, headless=False, accept_downloads=True,
            args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}',
                  f'--allowlisted-extension-id={ext_id}',  # lets the harness start a capture without a real click
                  '--use-fake-device-for-media-stream', f'--use-file-for-fake-audio-capture={mic_wav}',
                  '--autoplay-policy=no-user-gesture-required', '--disable-audio-output'])
        sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
        assert ext_id in sw.url
        ctx.grant_permissions(['microphone'])
        # 1) Settings: paste the invite link once; the extension gets its own key.
        opt = ctx.new_page(); opt.set_viewport_size({'width': 900, 'height': 900})
        opt.goto(f'chrome-extension://{ext_id}/options.html')
        opt.fill('input[name=link]', INVITE)
        opt.click('#connect button')
        opt.wait_for_selector('#cstatus.ok')
        print('1) settings:', opt.text_content('#cstatus'))
        opt.screenshot(path=os.path.join(tmp, 'options.png'), full_page=True)
        opt.close()
        servers = sw.evaluate("chrome.storage.local.get('servers').then(v => v.servers)")
        assert servers[0]['name'] == 'Acme' and servers[0]['user'] == 'Sam' and servers[0]['scope'] == 'member', servers
        SID = servers[0]['id']; REC = servers[0]['key']
        r = urllib.request.Request(URL + '/invites/' + INVITE.split('/join/')[1] + '/accept', method='POST')
        try:
            urllib.request.urlopen(r); raise SystemExit('invite should be single-use')
        except urllib.error.HTTPError as e:
            assert e.code == 404

        # 2) Popup lists the server's active campaigns.
        pop = ctx.new_page(); pop.goto(f'chrome-extension://{ext_id}/popup.html')
        pop.set_viewport_size({'width': 340, 'height': 520})
        pop.wait_for_selector('#campaign option:nth-child(3)', state='attached')
        print('2) popup campaigns:', [o.text_content() for o in pop.query_selector_all('#campaign option')], '| who:', pop.text_content('#who'))
        pop.screenshot(path=os.path.join(tmp, 'popup.png'))
        pop.close()

        # 3) Upload while recording, change campaign mid-call, stop, server processes it.
        page = ctx.new_page(); page.goto(PAGE)
        ctx.new_cdp_session(page).send('Browser.setDownloadBehavior', {'behavior': 'default'})
        base = toggle_start(sw, page, {'serverId': SID, 'campaignId': C1, 'interviewee': 'Ada'})
        for t in range(6):
            time.sleep(5)
            st = ext_status(sw)
            up = next(u for u in st['uploads'] if u['base'] == base)
            mid = api(REC, 'GET', f"/calls/{up['callId']}/media/them/chunks")['received'] if up['callId'] else None
        print('   sent so far:', up['sent'], '| pending:', up['pending'])
        print('3) during call: badge', badge(sw), '| chunks on server:', mid)
        assert len(mid) >= 2, 'chunks should upload during the call'
        r = sw.evaluate("b => chrome.runtime.sendMessage({target: 'offscreen', cmd: 'update', base: b, changes: {campaign_id: '%s', interviewee: 'Ada Lovelace'}})" % C2, base)
        assert r.get('ok'), r
        time.sleep(8)
        sw.evaluate("stopRecording()")
        wait_for(lambda: badge(sw) == 'SENT', 'SENT badge')
        c = check_server_call(up['callId'], 38)
        assert c['campaign_id'] == C2 and c['interviewee'] == 'Ada Lovelace', c
        print('3) ok: uploaded live, campaign changed mid-call, no local files:', not os.path.exists(os.path.join(tmp, 'Downloads')))
        assert not os.path.exists(os.path.join(tmp, 'Downloads'))

        # 4) Server down for part of the call: chunks wait locally, then upload when it's back.
        page2 = ctx.new_page(); page2.goto(PAGE + '?2')
        base2 = toggle_start(sw, page2, {'serverId': SID, 'campaignId': C1})
        time.sleep(6)
        server_stop()
        time.sleep(20)
        sw.evaluate("stopRecording()")
        wait_for(lambda: badge(sw) == 'WAIT', 'WAIT badge')
        st = ext_status(sw)
        up2 = next(u for u in st['uploads'] if u['base'] == base2)
        print('4) server down: badge WAIT, pending chunks', up2['pending'], '| error:', up2['error'])
        assert up2['pending'] > 0
        server_start()
        sw.evaluate("chrome.runtime.sendMessage({target: 'offscreen', cmd: 'retry'})")
        wait_for(lambda: badge(sw) == 'SENT', 'SENT badge after restart', 90)
        check_server_call(up2['callId'], 26)
        print('4) ok: nothing lost while the server was down')

        # 5) Recorder crashes mid-call: the next start of the recorder uploads what was saved and finishes the call.
        page3 = ctx.new_page(); page3.goto(PAGE + '?3')
        base3 = toggle_start(sw, page3, {'serverId': SID, 'campaignId': C1})
        time.sleep(25)
        call3 = next(u for u in ext_status(sw)['uploads'] if u['base'] == base3)['callId']
        sw.evaluate("chrome.offscreen.closeDocument()")
        sw.evaluate("stopRecording()")  # recorder is gone: this reopens it, which resumes the upload
        wait_for(lambda: badge(sw) == 'SENT', 'SENT badge after crash')
        check_server_call(call3, 20)  # only complete 10 s chunks survive a crash
        print('5) ok: crash recovered')

        # 6) No server chosen: files are saved to Downloads as before.
        page4 = ctx.new_page(); page4.goto(PAGE + '?4')
        toggle_start(sw, page4, {'serverId': None})
        time.sleep(12)
        sw.evaluate("stopRecording()")
        ds = wait_for(lambda: (lambda d: d if len(d) >= 2 else None)(sw.evaluate("chrome.downloads.search({state: 'complete'})")), 'downloads')
        files = sorted(d['filename'] for d in ds)
        print('6) local only:', [os.path.basename(f) for f in files])
        assert any('_them' in f for f in files) and any('_me' in f for f in files)
        assert abs(decoded_secs(files[0]) - 12) < 4

        # 7) The extension's storage is empty again.
        st = ext_status(sw)
        assert st['uploads'] == [] and st['recording'] is None, st
        left = sw.evaluate("chrome.runtime.sendMessage({target: 'offscreen', cmd: 'status'})")
        print('7) ok: no uploads left')
        ctx.close()
finally:
    server_stop()
print('ALL TESTS PASSED; files in', tmp)
