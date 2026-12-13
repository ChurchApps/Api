import type { Pool, PoolConnection } from "mysql2";
import { demoStorageEnabled } from "./ChurchStore.js";

// Web Lambdas can freeze with up to two open sessions per module. Retain
// reuse within a request, then close only connections returned to the pool.
// mysql2 hands queued borrowers the connection directly, without a release.
const idle = new Set<PoolConnection>();

export function demoWebPool() {
  return process.env.AWS_LAMBDA_FUNCTION_NAME === "api-demo-web" && demoStorageEnabled();
}

export function trackDemoSessions(pool: Pool) {
  if (!demoWebPool()) return;
  pool.on("connection", (connection) => {
    connection.once("end", () => idle.delete(connection));
    connection.once("error", () => idle.delete(connection));
  });
  pool.on("acquire", (connection) => idle.delete(connection));
  pool.on("release", (connection) => idle.add(connection));
}

export function drainDemoSessions() {
  for (const connection of idle) {
    idle.delete(connection);
    try {
      // gracefulEnd removes the connection from mysql2's free queue synchronously.
      connection.end();
    } catch {
      connection.destroy();
    }
  }
}
