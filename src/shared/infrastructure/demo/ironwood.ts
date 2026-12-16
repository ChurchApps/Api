import { AsyncLocalStorage } from "node:async_hooks";
import { storageEnvelope } from "./storageSigning.js";
import { inPilot, productionChurchRuntime } from "./productionPilot.js";

export const ironwoodId = "Hchi650pfrH";
const context = new AsyncLocalStorage<boolean>();

export function ironwoodRuntime() {
  return productionChurchRuntime() && !inPilot();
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
  return storageEnvelope("ironwood-store", input);
}
