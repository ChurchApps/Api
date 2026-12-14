import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { inPilot } from "./productionPilot.js";

export const ironwoodId = "Hchi650pfrH";
const context = new AsyncLocalStorage<boolean>();

export function ironwoodRuntime() {
  return process.env.AWS_REGION === "us-east-2" && process.env.STAGE === "Prod" && process.env.ENVIRONMENT === "Prod"
    && /^api-Prod-(web|socket|timer15Min|timerMidnight|timerScheduledTasks|timerWebhooks|sesFeedback)$/.test(process.env.AWS_LAMBDA_FUNCTION_NAME || "")
    && !inPilot();
}

export function isIronwood(church: unknown) {
  return typeof church === "string" && church.trim().toLowerCase() === ironwoodId.toLowerCase();
}
export function inIronwoodScope() {
  return context.getStore() === true && ironwoodRuntime();
}

// Enables directory discovery only. The signed-in user's church or the
// authoritative owner of a resource must still select the actual connection.
export function discoverIronwood<T>(work: () => T) {
  return ironwoodRuntime() && !inIronwoodScope() ? context.run(true, work) : work();
}

export function ironwoodEnvelope(input: { church: string; op: string }) {
  if (!inIronwoodScope() || input.church !== ironwoodId || !["begin", "commit", "rollback", "query"].includes(input.op)) throw Error("Outside Ironwood storage");
  const key = createHmac("sha256", process.env.JWT_SECRET).update("api-Prod-ironwood-store/" + ironwoodId + "/v1").digest("hex");
  const body = JSON.stringify({ input, until: Date.now() + 25000 });
  return { body, mac: createHmac("sha256", key).update(body).digest("hex") };
}
