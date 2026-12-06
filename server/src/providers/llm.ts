// Summary model adapter. Returns the structured summary (JSON matching SUMMARY_SCHEMA).
import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config";

const str = { type: "string" } as const;
const strList = { type: "array", items: str } as const;

export const SUMMARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "one_line",
    "summary_markdown",
    "interviewee",
    "pains",
    "workarounds",
    "requests",
    "quotes",
    "willingness_to_pay",
    "follow_ups",
    "success_test",
    "suggested_campaign_id",
    "user_speaker",
  ],
  properties: {
    one_line: { type: "string", description: "One sentence: who this was and the main takeaway." },
    summary_markdown: {
      type: "string",
      description: "The summary, in markdown, following the campaign's template if there is one.",
    },
    interviewee: {
      type: "object",
      additionalProperties: false,
      required: ["name", "company", "role"],
      properties: { name: str, company: str, role: str },
      description: "Empty strings for anything the call doesn't say.",
    },
    pains: { ...strList, description: "Problems the interviewee described, in their terms." },
    workarounds: { ...strList, description: "What they do today instead (tools, scripts, people)." },
    requests: { ...strList, description: "Things they asked for or said they'd want." },
    quotes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "speaker", "at_seconds"],
        properties: {
          text: { type: "string", description: "Verbatim from the transcript." },
          speaker: str,
          at_seconds: { type: "number", description: "Start time from the transcript; -1 if unknown." },
        },
      },
    },
    willingness_to_pay: { type: "string", description: "What they said about budget or price; empty if nothing." },
    follow_ups: { ...strList, description: "Promised next steps, intros, things to send." },
    success_test: {
      type: "object",
      additionalProperties: false,
      required: ["verdict", "reason"],
      properties: {
        verdict: { type: "string", enum: ["fits", "does_not_fit", "unclear", "not_applicable"] },
        reason: str,
      },
    },
    suggested_campaign_id: {
      type: "string",
      description: "Only when the call has no campaign: the id of the best-matching active campaign, or empty.",
    },
    user_speaker: {
      type: "string",
      description:
        "Only for diarized transcripts with numbered speakers: the label of the interviewer (our side). Empty otherwise.",
    },
  },
} as const;

export interface Summary {
  one_line: string;
  summary_markdown: string;
  interviewee: { name: string; company: string; role: string };
  pains: string[];
  workarounds: string[];
  requests: string[];
  quotes: { text: string; speaker: string; at_seconds: number }[];
  willingness_to_pay: string;
  follow_ups: string[];
  success_test: { verdict: "fits" | "does_not_fit" | "unclear" | "not_applicable"; reason: string };
  suggested_campaign_id: string;
  user_speaker: string;
}

export interface Summarizer {
  model: string;
  summarize(system: string, prompt: string): Promise<Summary>;
}

class AnthropicSummarizer implements Summarizer {
  model = config.llmModel;
  private client = new Anthropic(); // ANTHROPIC_API_KEY from the environment
  async summarize(system: string, prompt: string): Promise<Summary> {
    const stream = this.client.beta.messages.stream({
      model: this.model,
      max_tokens: 32000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: {
        effort: config.llmEffort,
        format: { type: "json_schema", schema: SUMMARY_SCHEMA as unknown as Record<string, unknown> },
      },
      system,
      messages: [{ role: "user", content: prompt }],
    });
    const msg = await stream.finalMessage();
    if (msg.stop_reason === "refusal") {
      throw new Error(`model declined (${msg.stop_details?.category ?? "no category"})`);
    }
    if (msg.stop_reason === "max_tokens") throw new Error("summary hit max_tokens");
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    this.model = msg.model;
    return JSON.parse(text) as Summary;
  }
}

// For tests: echoes what it was given so tests can check the prompt.
class FakeSummarizer implements Summarizer {
  model = "fake";
  async summarize(system: string, prompt: string): Promise<Summary> {
    const suggested = /^- id: (cmp_\S+)/m.exec(prompt)?.[1] ?? "";
    return {
      one_line: "Fake summary.",
      summary_markdown: `## System\n${system}\n\n## Prompt\n${prompt}`,
      interviewee: { name: "Ada", company: "Acme", role: "CTO" },
      pains: ["GPU rendering is fragile"],
      workarounds: ["Remotion Lambda"],
      requests: [],
      quotes: [{ text: "it hurts", speaker: "them", at_seconds: 6 }],
      willingness_to_pay: "",
      follow_ups: [],
      success_test: { verdict: "fits", reason: "server-side GPU rendering" },
      suggested_campaign_id: suggested,
      user_speaker: /\] 1: /.test(prompt) ? "1" : "",
    };
  }
}

export function makeSummarizer(name = config.llmProvider): Summarizer {
  if (name === "anthropic") return new AnthropicSummarizer();
  if (name === "fake") return new FakeSummarizer();
  throw new Error(`unknown LLM_PROVIDER ${name}`);
}
