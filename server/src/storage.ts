// Media storage: any S3-compatible bucket (AWS S3, DigitalOcean Spaces, Cloudflare R2, GCS interop) or local disk.
import { S3Client } from "bun";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "./config";

export interface Storage {
  put(key: string, data: Uint8Array | ArrayBuffer | Blob, contentType?: string): Promise<void>;
  get(key: string): Promise<Uint8Array<ArrayBuffer>>;
  del(key: string): Promise<void>;
}

const code = (e: unknown) => String((e as { code?: unknown })?.code ?? "");

/** The object isn't there: a delete of it has nothing left to do. */
export const isMissing = (e: unknown) => ["NoSuchKey", "ENOENT"].includes(code(e));

// Dropped connections and server-side hiccups; never NoSuchKey, AccessDenied or other answers that won't change.
const TRANSIENT = ["ConnectionClosed", "ConnectionRefused", "ConnectionReset", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "Timeout", "RequestTimeout", "InternalError", "ServiceUnavailable", "SlowDown"];

/** Runs fn, retrying transient storage errors after each delay (ms). */
export async function withRetry<T>(fn: () => Promise<T>, delays = [200, 1000, 3000]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= delays.length || !TRANSIENT.includes(code(e))) throw e;
      await Bun.sleep(delays[i]);
    }
  }
}

class S3Storage implements Storage {
  private client: S3Client;
  constructor() {
    const s = config.s3;
    this.client = new S3Client({
      bucket: s.bucket,
      endpoint: s.endpoint || undefined,
      region: s.region,
      accessKeyId: s.accessKeyId,
      secretAccessKey: s.secretAccessKey,
    });
  }
  private k = (key: string) => config.s3.prefix + key;
  async put(key: string, data: Uint8Array | ArrayBuffer | Blob, contentType?: string) {
    await withRetry(() => this.client.write(this.k(key), data, { type: contentType }));
  }
  async get(key: string) {
    return new Uint8Array(await withRetry(() => this.client.file(this.k(key)).arrayBuffer()));
  }
  async del(key: string) {
    await withRetry(() => this.client.delete(this.k(key)));
  }
}

class LocalStorage implements Storage {
  constructor(private root = join(config.dataDir, "media")) {}
  private p = (key: string) => join(this.root, key);
  async put(key: string, data: Uint8Array | ArrayBuffer | Blob) {
    mkdirSync(dirname(this.p(key)), { recursive: true });
    await Bun.write(this.p(key), data);
  }
  async get(key: string) {
    return new Uint8Array(await Bun.file(this.p(key)).arrayBuffer());
  }
  async del(key: string) {
    rmSync(this.p(key), { force: true });
  }
}

export function makeStorage(): Storage {
  return config.storage === "s3" ? new S3Storage() : new LocalStorage();
}
