// All configuration comes from the environment (.env in deployment).

const env = (name: string, fallback = ""): string => process.env[name] ?? fallback;

export const config = {
  port: Number(env("PORT", "8080")),
  dataDir: env("DATA_DIR", "./data"),
  dbPath: env("DB_PATH", "") || `${env("DATA_DIR", "./data")}/callnotes.db`,

  // Storage: "s3" (any S3-compatible store) or "local" (files under DATA_DIR/media)
  storage: env("STORAGE", process.env.S3_BUCKET ? "s3" : "local") as "s3" | "local",
  s3: {
    bucket: env("S3_BUCKET"),
    endpoint: env("S3_ENDPOINT"), // empty = AWS
    region: env("S3_REGION", "us-east-1"),
    accessKeyId: env("S3_ACCESS_KEY_ID"),
    secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
    prefix: env("S3_PREFIX", "media/"),
  },

  // Transcription: "elevenlabs" | "deepgram" | "fake" (tests)
  transcribeProvider: env("TRANSCRIBE_PROVIDER", "elevenlabs"),
  elevenlabsKey: env("ELEVENLABS_API_KEY"),
  elevenlabsModel: env("ELEVENLABS_MODEL", "scribe_v1"),
  deepgramKey: env("DEEPGRAM_API_KEY"),
  deepgramModel: env("DEEPGRAM_MODEL", "nova-3"),

  // Summaries: "anthropic" | "fake" (tests)
  llmProvider: env("LLM_PROVIDER", "anthropic"),
  llmModel: env("LLM_MODEL", "claude-opus-5-5"),
  llmEffort: env("LLM_EFFORT", "high") as "low" | "medium" | "high" | "xhigh" | "max",

  // Shown in the extension and dashboard. PUBLIC_URL defaults to https://DOMAIN.
  orgName: env("ORG_NAME", "callnotes"),
  publicUrl: (env("PUBLIC_URL") || (process.env.DOMAIN ? `https://${process.env.DOMAIN}` : `http://localhost:${env("PORT", "8080")}`)).replace(/\/+$/, ""),
  webDir: env("WEB_DIR", new URL("../../web", import.meta.url).pathname),
  extensionDir: env("EXTENSION_DIR", new URL("../../extension", import.meta.url).pathname),

  webhookUrl: env("WEBHOOK_URL"),
  maxUploadBytes: Number(env("MAX_UPLOAD_MB", "512")) * 1024 * 1024,
  workerPollMs: Number(env("WORKER_POLL_MS", "2000")),
};
