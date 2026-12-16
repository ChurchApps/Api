import { createHmac } from "node:crypto";

// Shared by the deployed API, the rotation workflow and maintenance clients.
// The names, KDF labels and destinations never come from a caller.
const labels = {
  directory: "api-Prod-directory/v1",
  "church-store": "api-Prod-church-store/v1",
  "ironwood-store": "api-Prod-ironwood-store/Hchi650pfrH/v1",
  "church-pilot": "api-Prod-church-pilot/2ZSd14aDYE4/v1"
};
type Relay = keyof typeof labels;

export function signingSlot(env: NodeJS.ProcessEnv = process.env) {
  const slot = env.SQLITE_SIGNING_SLOT;
  const root = env.SQLITE_SIGNING_KEY;
  if ((slot === undefined || slot === "legacy") && root === undefined) return "legacy";
  if ((slot === "a" || slot === "b") && /^[0-9a-f]{64}$/.test(root || "") && root !== env.JWT_SECRET) return slot;
  throw Error("Invalid SQLite signing configuration");
}

export function storageRelay(kind: Relay, legacyVersion = "", env: NodeJS.ProcessEnv = process.env) {
  const slot = signingSlot(env);
  return slot === "legacy" ? "api-Prod-" + kind + legacyVersion : "api-Prod-signed-" + slot + "-" + kind;
}

export function storageAuth(kind: Relay, env: NodeJS.ProcessEnv = process.env) {
  const root = signingSlot(env) === "legacy" ? env.JWT_SECRET : env.SQLITE_SIGNING_KEY;
  if (!root) throw Error("Missing signing secret for the production directory or church store");
  return createHmac("sha256", root).update(labels[kind]).digest("hex");
}

export function storageEnvelope(kind: Relay, input: object, env: NodeJS.ProcessEnv = process.env) {
  const body = JSON.stringify({ input, until: Date.now() + 25000 });
  return { body, mac: createHmac("sha256", storageAuth(kind, env)).update(body).digest("hex") };
}
