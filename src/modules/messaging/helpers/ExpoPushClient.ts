import { gzipSync } from "zlib";

export interface ExpoPushMessage {
  to: string;
  sound?: "default";
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
}

export type ExpoPushTicket = { status: "ok"; id: string } | { status: "error"; message: string; details?: { error?: string; expoPushToken?: string } };

const SEND_URL = "https://exp.host/--/api/v2/push/send";
const CHUNK_SIZE = 100;
const MAX_CONCURRENT_REQUESTS = 6;
const RATE_LIMIT_RETRIES = 2;

// Expo's push service: https://docs.expo.dev/push-notifications/sending-notifications/
export class ExpoPushClient {
  private static active = 0;
  private static waiting: (() => void)[] = [];

  static isPushToken(token: unknown): boolean {
    return typeof token === "string" && (/^(ExponentPushToken|ExpoPushToken)\[.*\]$/s.test(token) || /^[a-z\d]{8}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{12}$/i.test(token));
  }

  static chunk(messages: ExpoPushMessage[]): ExpoPushMessage[][] {
    const chunks: ExpoPushMessage[][] = [];
    for (let i = 0; i < messages.length; i += CHUNK_SIZE) chunks.push(messages.slice(i, i + CHUNK_SIZE));
    return chunks;
  }

  // One ticket per message, in the same order. Takes at most one chunk.
  static async send(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    // A finished request hands its slot straight to the next one waiting.
    if (this.active >= MAX_CONCURRENT_REQUESTS) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await this.request(messages);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private static async request(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    const json = JSON.stringify(messages);
    const compress = json.length > 1024;
    const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json", ...(compress ? { "Content-Encoding": "gzip" } : {}) };
    const body = compress ? new Uint8Array(gzipSync(json)) : json;

    for (let attempt = 0; ; attempt++) {
      const response = await fetch(SEND_URL, { method: "POST", headers, body });
      if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
        continue;
      }
      if (response.status !== 200) throw new Error(`Expo responded with status code ${response.status}: ${await response.text()}`);
      const result = await response.json() as { data?: ExpoPushTicket[]; errors?: { message?: string }[] };
      if (result.errors?.length) throw new Error(result.errors[0].message);
      if (!Array.isArray(result.data) || result.data.length !== messages.length) throw new Error(`Expected ${messages.length} tickets from Expo but got ${result.data?.length}`);
      return result.data;
    }
  }
}
