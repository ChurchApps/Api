import type { LambdaClient } from "@aws-sdk/client-lambda";
import { createRequire } from "node:module";

function failure(error: unknown) {
  const e = error as { code?: string; name?: string };
  // The SDK can wrap a reset as TimeoutError while preserving the socket code.
  if (e?.code === "ECONNRESET") return "reset";
  if (e?.code === "ETIMEDOUT" || e?.name === "TimeoutError") return "timeout";
  if (e?.code === "ABORT_ERR" || e?.name === "AbortError") return "abort";
  return "other";
}

// Separate the directory and church pools. A frozen Lambda can wake with
// stale keep-alive sockets. Retire only idle clients, before sending anything.
export function relayClient(scope: "directory" | "church") {
  let sdk: typeof import("@aws-sdk/client-lambda");
  let client: LambdaClient;
  let pending = 0;
  let lastFinished = 0;
  return async (FunctionName: string, Payload: Uint8Array) => {
    sdk ??= createRequire(import.meta.url)("@aws-sdk/client-lambda");
    if (client && !pending && Date.now() - lastFinished >= 30000) {
      client.destroy();
      client = undefined;
    }
    const state = client ? "reused" : "fresh";
    client ??= new sdk.LambdaClient({ region: "us-east-2", maxAttempts: 1 });
    pending++;
    try {
      // A failed invocation may have committed. Never replay it.
      return await client.send(new sdk.InvokeCommand({ FunctionName, Payload }), { abortSignal: AbortSignal.timeout(12000) });
    } catch (error) {
      console.error(`SQLite relay SDK ${scope} ${failure(error)} ${state}`);
      throw error;
    } finally {
      pending--;
      lastFinished = Date.now();
    }
  };
}
