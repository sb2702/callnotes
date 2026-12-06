import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "callnotes-test-"));
process.env.STORAGE = "local";
process.env.TRANSCRIBE_PROVIDER = "fake";
process.env.LLM_PROVIDER = "fake";
delete process.env.S3_BUCKET;
delete process.env.WEBHOOK_URL;
