import { createHmac } from "node:crypto";
import { ironwoodRuntime, isIronwood } from "./ironwood.js";
import { reservedPilot } from "./productionPilot.js";

export function productionChurchStorageEnabled() {
  return process.env.CHURCH_STORE_REGISTRATIONS === "1" && ironwoodRuntime();
}

export function productionChurchEnvelope(input: { church: string; op: string; layout?: unknown[] }) {
  if (!productionChurchStorageEnabled() || typeof input.church !== "string" || !/^(?:[1-9][0-9]{0,2}|[A-Za-z0-9_-]{8}(?:[A-Za-z0-9_-]{3})?)$/.test(input.church)
    || (input.op === "create" && input.church.length !== 11) || isIronwood(input.church) || reservedPilot(input.church) || input.layout !== undefined
    || !["create", "begin", "commit", "rollback", "query"].includes(input.op)) {
    throw Error("Outside production church storage");
  }
  const key = createHmac("sha256", process.env.JWT_SECRET).update("api-Prod-church-store/v1").digest("hex");
  const body = JSON.stringify({ input, until: Date.now() + 25000 });
  return { body, mac: createHmac("sha256", key).update(body).digest("hex") };
}
