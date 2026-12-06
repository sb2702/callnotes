import { makeApp, maxBody } from "./api";
import { hasAnyAdmin } from "./auth";
import { config } from "./config";
import { openDb } from "./db";
import { startWorker, type Ctx } from "./pipeline";
import { makeSummarizer } from "./providers/llm";
import { makeTranscriber } from "./providers/transcribe";
import { makeStorage } from "./storage";

const ctx: Ctx = {
  db: openDb(),
  storage: makeStorage(),
  transcriber: makeTranscriber(),
  summarizer: makeSummarizer(),
};

const server = Bun.serve({
  port: config.port,
  maxRequestBodySize: maxBody,
  idleTimeout: 255,
  fetch: makeApp(ctx),
});
startWorker(ctx);

console.log(
  `callnotes on :${server.port} · storage ${config.storage} · transcribe ${ctx.transcriber.name} · summarize ${config.llmProvider}/${config.llmModel}`,
);
if (!hasAnyAdmin(ctx.db)) console.log("No admin key yet: run `bun src/cli.ts admin init`.");
