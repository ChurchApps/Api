import type { DirectoryTransport } from "./demo/DemoDirectoryPool.js";

type OwnerClaim = (id: string, key: string) => boolean;
let ownerClaim: OwnerClaim | undefined;
let transport: DirectoryTransport;

// Only the single-process SQLite launcher installs this transport. Never select
// a local backend in Lambda based on an environment variable alone.
export function installLocalDirectory(execute: DirectoryTransport, claim?: OwnerClaim) {
  if (transport || process.env.ENVIRONMENT !== "selfhost" || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV) {
    throw new Error("Local storage requires a dedicated self-host process");
  }
  transport = execute;
  ownerClaim = claim;
}

export function localDirectory() {
  return transport;
}

export function claimLocalOwner(id: string, cookie: string) {
  const key = /(?:^|;\s*)b1setup=([a-f0-9]{64})(?:;|$)/.exec(cookie)?.[1];
  return !!key && !!ownerClaim?.(id, key);
}
