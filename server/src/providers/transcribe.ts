// Speech-to-text adapters. Each returns timestamped segments; `speaker` is the provider's diarization label
// (normalized to "1", "2", …) or "" when diarization is off.
import { config } from "../config";

export interface Segment {
  start: number | null;
  end: number | null;
  speaker: string;
  text: string;
}

export interface TranscribeResult {
  segments: Segment[];
  language: string;
}

export interface Transcriber {
  name: string;
  transcribe(audio: Uint8Array<ArrayBuffer>, contentType: string, opts: { diarize: boolean }): Promise<TranscribeResult>;
}

interface Word {
  text: string;
  start: number;
  end: number;
  speaker: string;
}

/** Groups words into segments: a new segment on a speaker change, a pause over 1.5 s, or ~40 s of speech. */
export function wordsToSegments(words: Word[]): Segment[] {
  const out: Segment[] = [];
  let cur: Segment | null = null;
  for (const w of words) {
    const gap = cur?.end != null ? w.start - cur.end : 0;
    const long = cur?.start != null && w.end - cur.start > 40;
    if (!cur || w.speaker !== cur.speaker || gap > 1.5 || long) {
      if (cur) out.push(cur);
      cur = { start: w.start, end: w.end, speaker: w.speaker, text: w.text.trim() };
    } else {
      cur.end = w.end;
      cur.text += (/^[.,!?;:]/.test(w.text) ? "" : " ") + w.text.trim();
    }
  }
  if (cur) out.push(cur);
  return out.filter((s) => s.text.length > 0);
}

/** Maps provider speaker ids ("speaker_0", 3, …) to "1", "2", … in order of first appearance. */
function speakerNamer() {
  const seen = new Map<string, string>();
  return (raw: unknown) => {
    if (raw === undefined || raw === null || raw === "") return "";
    const k = String(raw);
    if (!seen.has(k)) seen.set(k, String(seen.size + 1));
    return seen.get(k)!;
  };
}

async function check(res: Response, provider: string) {
  if (!res.ok) throw new Error(`${provider} ${res.status}: ${(await res.text()).slice(0, 500)}`);
}

// ElevenLabs Scribe: https://elevenlabs.io/docs/api-reference/speech-to-text/convert
const elevenlabs: Transcriber = {
  name: "elevenlabs",
  async transcribe(audio, contentType, { diarize }) {
    const form = new FormData();
    form.append("model_id", config.elevenlabsModel);
    form.append("file", new Blob([audio], { type: contentType || "application/octet-stream" }), "audio");
    form.append("diarize", String(diarize));
    form.append("timestamps_granularity", "word");
    form.append("tag_audio_events", "false");
    const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
      method: "POST",
      headers: { "xi-api-key": config.elevenlabsKey },
      body: form,
    });
    await check(res, "elevenlabs");
    const body = (await res.json()) as {
      language_code?: string;
      words?: { text: string; start: number; end: number; type?: string; speaker_id?: string }[];
    };
    const name = speakerNamer();
    const words = (body.words ?? [])
      .filter((w) => (w.type ?? "word") === "word")
      .map((w) => ({ text: w.text, start: w.start, end: w.end, speaker: diarize ? name(w.speaker_id) : "" }));
    return { segments: wordsToSegments(words), language: body.language_code ?? "" };
  },
};

// Deepgram pre-recorded: https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded
const deepgram: Transcriber = {
  name: "deepgram",
  async transcribe(audio, contentType, { diarize }) {
    const q = new URLSearchParams({
      model: config.deepgramModel,
      smart_format: "true",
      punctuate: "true",
      utterances: "true",
      detect_language: "true",
      diarize: String(diarize),
    });
    const res = await fetch(`https://api.deepgram.com/v1/listen?${q}`, {
      method: "POST",
      headers: {
        Authorization: `Token ${config.deepgramKey}`,
        "Content-Type": contentType || "application/octet-stream",
      },
      body: audio,
    });
    await check(res, "deepgram");
    const body = (await res.json()) as {
      results?: {
        channels?: { detected_language?: string }[];
        utterances?: { start: number; end: number; transcript: string; speaker?: number }[];
      };
    };
    const name = speakerNamer();
    const segments = (body.results?.utterances ?? []).map((u) => ({
      start: u.start,
      end: u.end,
      speaker: diarize ? name(u.speaker) : "",
      text: u.transcript.trim(),
    }));
    return { segments, language: body.results?.channels?.[0]?.detected_language ?? "" };
  },
};

// For tests: one segment per call, saying how many bytes it got.
const fake: Transcriber = {
  name: "fake",
  async transcribe(audio, _contentType, { diarize }) {
    const text = new TextDecoder().decode(audio.slice(0, 200)).replace(/[^\x20-\x7e]/g, "").trim() || "(audio)";
    return {
      segments: [
        { start: 0, end: 5, speaker: diarize ? "1" : "", text: `fake transcript: ${text}` },
        { start: 6, end: 9, speaker: diarize ? "2" : "", text: "we render video on GPUs and it hurts" },
      ],
      language: "en",
    };
  },
};

export function makeTranscriber(name = config.transcribeProvider): Transcriber {
  const t = { elevenlabs, deepgram, fake }[name];
  if (!t) throw new Error(`unknown TRANSCRIBE_PROVIDER ${name}`);
  return t;
}
