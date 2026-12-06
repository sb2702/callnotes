# callnotes recorder (Chrome extension)

Records a call tab (Google Meet or any web page) and your microphone as two tracks, and uploads them to a callnotes
server while you talk. Nothing joins the call.

## Install
1. `chrome://extensions` → Developer mode → **Load unpacked** → this `extension/` folder.
2. Settings (the extension's Options page): **Grant microphone access**, then **Add a server**: a name, the server URL
   and a **recorder** key from its admin. **Test**, then **Save servers**. Add more servers (one per organization) as
   needed; each call goes only to the server you pick.

## Use
In the call tab, click the toolbar icon: pick the server and campaign, optionally who you're talking with and a note,
then **Record this tab**. Click the icon again to change the campaign or details during the call, or to stop.
Badge: `REC`/minutes while recording, `UP` finishing the upload, `SENT` done, `WAIT` the server can't be reached (the
recording stays on this computer and uploads when it can; the popup can also save it to Downloads instead).

Pick "This computer only" to save files to `Downloads/call-recordings/` without uploading.

## How it works
Audio is recorded in 10 s Opus chunks into IndexedDB and each chunk is uploaded right away
(`PUT /calls/:id/media/:track/chunks/:n`); a chunk is deleted locally only after the server confirms it. On stop the
extension calls `POST /calls/:id/complete` and the server transcribes and summarizes. If Chrome or the recorder crashes,
the next start finishes the upload from what was saved.

Test: `python3 extension/test/e2e.py` (Playwright, ffmpeg, bun; runs a local server with fake providers).

Wear headphones so the other side doesn't leak into your mic track. Getting consent to record is up to you.
