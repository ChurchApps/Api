import { existsSync } from "fs";
import { createApp } from "./app.js";
import { Environment } from "./shared/helpers/Environment.js";
import { KyselyPool } from "./shared/infrastructure/KyselyPool.js";
import { startRailwayCron } from "./shared/infrastructure/RailwayCron.js";
import { fileURLToPath } from "url";

// Load .env for local dev. In Lambda there is no .env file.
// Does not overwrite existing env vars — shell overrides still win.
if (process.env.ENVIRONMENT !== "selfhost" && existsSync(".env")) process.loadEnvFile();

export const startServer = async (host?: string) => {
  try {
    const app = await createApp();
    const port = Environment.port;

    const server = app.listen(port, host, () => {
      console.warn(`API server started on port ${port} (${Environment.currentEnvironment})`);
    });
    // Node drops idle connections after 5s, which resets a client or proxy that reuses one at that moment.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    // Single-port hosts (Railway, Docker): attach WS to the same HTTP listener and run cron in-process.
    if (process.env.RAILWAY_ENVIRONMENT || process.env.SELF_HOSTED) {
      const { SocketHelper } = await import("./modules/messaging/helpers/SocketHelper.js");
      SocketHelper.attachToServer(server);
      startRailwayCron();
    }

    // Graceful shutdown — single handler for all cleanup
    let shuttingDown = false;
    const gracefulShutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.warn(`Received ${signal}, shutting down gracefully...`);

      // Close WebSocket server
      try {
        const { SocketHelper } = await import("./modules/messaging/helpers/SocketHelper.js");
        SocketHelper.shutdown();
      } catch (error) {
        console.warn("Failed to shutdown WebSocket server:", (error as Error | undefined)?.message || error);
      }

      // Stop accepting new requests, let in-flight ones finish, then close database connections
      server.close(async () => {
        console.warn("Server closed");
        await KyselyPool.destroyAll();
        process.exit(0);
      });

      // Force exit if server.close hangs
      setTimeout(() => process.exit(1), 10000);
    };

    process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
    process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
};

// Only start server if this file is run directly (not imported)
const isMainModule = process.argv[1] === fileURLToPath(import.meta.url);
if (isMainModule) {
  startServer();
}
