import { AsyncLocalStorage } from "node:async_hooks";
import { storageEnvelope } from "./storageSigning.js";

export const pilotChurch = "2ZSd14aDYE4";
export const pilotUser = "_oo5XFrDlRA";
const context = new AsyncLocalStorage<boolean>();

export function productionChurchRuntime() {
  return process.env.AWS_REGION === "us-east-2" && process.env.STAGE === "Prod" && process.env.ENVIRONMENT === "Prod"
    && /^api-Prod-(web|socket|timer15Min|timerMidnight|timerScheduledTasks|timerWebhooks|sesFeedback)$/.test(process.env.AWS_LAMBDA_FUNCTION_NAME || "");
}

function productionWeb() {
  return productionChurchRuntime() && process.env.AWS_LAMBDA_FUNCTION_NAME === "api-Prod-web";
}

export function inPilot() {
  return context.getStore() === true && productionWeb();
}

export function reservedPilot(church: string) {
  return typeof church === "string" && church.trim().toLowerCase() === pilotChurch.toLowerCase() && productionChurchRuntime();
}

// Only pass identities returned by the authenticator. Never route on request body or headers.
export function withPilotIdentity<T>(user: string, action: () => T): T {
  return user === pilotUser && productionWeb() ? context.run(true, action) : action();
}

export function pilotEnvelope(input: { church: string; op: string }) {
  if (!inPilot() || input.church !== pilotChurch || !["begin", "commit", "rollback", "query"].includes(input.op)) throw Error("Outside production pilot");
  return storageEnvelope("church-pilot", input);
}
