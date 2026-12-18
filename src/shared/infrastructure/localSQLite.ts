import type { DirectoryTransport } from "./demo/DemoDirectoryPool.js";

type OwnerClaim = (id: string, key: string) => boolean;
let ownerClaim: OwnerClaim | undefined;
let revision: ((id: string) => string | undefined) | undefined;
let transport: DirectoryTransport;

// Only the single-process SQLite launcher installs this transport. Never select
// a local backend in Lambda based on an environment variable alone.
export function installLocalDirectory(execute: DirectoryTransport, claim?: OwnerClaim, current?: typeof revision) {
  if (transport || process.env.ENVIRONMENT !== "selfhost" || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV) {
    throw new Error("Local storage requires a dedicated self-host process");
  }
  transport = execute;
  ownerClaim = claim;
  revision = current;
}

export function localDirectory() {
  return transport;
}

export function claimLocalOwner(id: string, cookie: string) {
  const key = /(?:^|;\s*)b1setup=([a-f0-9]{64})(?:;|$)/.exec(cookie)?.[1];
  return !!key && !!ownerClaim?.(id, key);
}

export function sessionClaims(id: string) {
  return revision ? { localRevision: revision(id) } : {};
}

export function currentSession(details: { id?: string; localRevision?: string }) {
  return !revision || !details?.id || details.localRevision === revision(details.id);
}
