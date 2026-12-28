const MAX_RETRIES = 2;
const TIMEOUT_MS = 10 * 60 * 1000;

interface ChatRequest {
  model: string;
  messages: { role: "system" | "user"; content: string }[];
  temperature?: number;
  max_tokens?: number;
}

// Chat completions from OpenAI. Rate limits, server errors and dropped connections are tried again twice.
export class OpenAiClient {
  constructor(private apiKey: string) {}

  async complete(request: ChatRequest): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      let failure: Error & { status?: number };
      let retryAfter = NaN;
      try {
        const response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (response.ok) {
          const data = await response.json() as { choices?: { message?: { content?: string } }[] };
          return data.choices?.[0]?.message?.content || "";
        }
        failure = Object.assign(new Error(`OpenAI request failed: ${response.status} ${await response.text()}`), { status: response.status });
        retryAfter = Number(response.headers.get("retry-after") || NaN);
      } catch (error) {
        failure = error as Error;
      }
      const canRetry = !failure.status || [408, 409, 429].includes(failure.status) || failure.status >= 500;
      if (!canRetry || attempt >= MAX_RETRIES) throw failure;
      const seconds = retryAfter > 0 && retryAfter <= 60 ? retryAfter : 0.5 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
}
