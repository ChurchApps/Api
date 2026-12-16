import type { DirectoryTransport } from "./demo/DemoDirectoryPool.js";

let transport: DirectoryTransport;

// Only the single-process SQLite launcher installs this transport. Never select
// a local backend in Lambda based on an environment variable alone.
export function installLocalDirectory(execute: DirectoryTransport) {
  if (transport || process.env.ENVIRONMENT !== "selfhost" || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV) {
    throw new Error("Local storage requires a dedicated self-host process");
  }
  transport = execute;
}

export function localDirectory() {
  return transport;
}
