import { createHmac } from "node:crypto";
import { ironwoodRuntime, isIronwood } from "./ironwood.js";
import { productionChurchRuntime, reservedPilot } from "./productionPilot.js";

export function productionDirectorySqliteEnabled() {
  const flag = process.env.PROD_DIRECTORY_SQLITE;
  if (flag === undefined) return false;
  const dataHandler = productionChurchRuntime();
  const name = process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (flag !== "1" || process.env.DEMO_DIRECTORY_SQLITE !== undefined ||
    process.env.STAGE !== "Prod" || process.env.ENVIRONMENT !== "Prod" || process.env.AWS_REGION !== "us-east-2" ||
    (!dataHandler && name !== "api-Prod-mcpAuthorizer" && name !== "api-Prod-migrate")) {
    throw new Error("SQLite directory requires a deployed production API function");
  }
  if (dataHandler && process.env.CHURCH_STORE_REGISTRATIONS !== "1") {
    throw new Error("Production SQLite directory requires production church storage");
  }
  if (Object.keys(process.env).some((key) => key.endsWith("_CONNECTION_STRING"))) {
    throw new Error("Production SQLite directory must not have MySQL credentials");
  }
  return true;
}

export function productionChurchStorageEnabled() {
  return process.env.CHURCH_STORE_REGISTRATIONS === "1" && ironwoodRuntime();
}

export function productionChurchEnvelope(input: { church: string; op: string; layout?: unknown[] }) {
  if (!productionChurchStorageEnabled() || typeof input.church !== "string" || !/^(?:[1-9][0-9]{0,2}|[A-Za-z0-9_-]{8}(?:[A-Za-z0-9_-]{3})?)$/.test(input.church)
    || (input.op === "create" && input.church.length !== 11) || isIronwood(input.church) || reservedPilot(input.church) || input.layout !== undefined
    || !["create", "begin", "commit", "rollback", "query", "archive", "reactivate"].includes(input.op)) {
    throw Error("Outside production church storage");
  }
  const key = createHmac("sha256", process.env.JWT_SECRET).update("api-Prod-church-store/v1").digest("hex");
  const body = JSON.stringify({ input, until: Date.now() + 25000 });
  return { body, mac: createHmac("sha256", key).update(body).digest("hex") };
}
