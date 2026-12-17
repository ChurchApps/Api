import { withChurchAccess } from "./shared/infrastructure/demo/churchAccess.js";
import { localDirectory } from "./shared/infrastructure/localSQLite.js";
import { hostedBible } from "./shared/infrastructure/hostedBible.js";
import { discoverIronwood, isIronwood } from "./shared/infrastructure/demo/ironwood.js";
import { demoDirectorySqliteEnabled } from "./shared/infrastructure/demo/ChurchStore.js";
import { productionDirectorySqliteEnabled } from "./shared/infrastructure/demo/productionChurchStorage.js";
import { withDemoDirectoryLanguage } from "./shared/infrastructure/demo/DemoDirectoryPool.js";
import "reflect-metadata";
import express from "express";
import fs from "fs";
import { Container } from "inversify";
import { InversifyExpressServer } from "inversify-express-utils";
import { Environment } from "./shared/helpers/Environment.js";
import { CustomAuthProvider } from "./shared/infrastructure/CustomAuthProvider.js";
import { RepoManager } from "./shared/infrastructure/RepoManager.js";
import cors from "cors";
import fileUpload from "express-fileupload";
import { configureModuleRoutes, moduleRoutingLogger } from "./routes.js";
import { isPublicDiskFilePath } from "./modules/content/helpers/PublicFileAccess.js";
import { statusFromError } from "./shared/helpers/httpError.js";
import { slowRequestLogger } from "./shared/helpers/SlowRequestLogger.js";
import type { Repos as MessagingRepos } from "./modules/messaging/repositories/index.js";

export const createApp = async () => {
  const environment = process.env.ENVIRONMENT || "dev";

  if (!Environment.currentEnvironment) {
    await Environment.init(environment);
  }

  const container = new Container();

  await loadModuleBindings(container);

  const server = new InversifyExpressServer(container, null, { rootPath: "" }, null, CustomAuthProvider);

  server.setConfig((app) => {
    app.disable("x-powered-by");
    app.use(slowRequestLogger);
    app.use((_req, _res, next) => withChurchAccess(next));
    if (localDirectory() || productionDirectorySqliteEnabled() || demoDirectorySqliteEnabled()) {
      app.use((req, _res, next) => withDemoDirectoryLanguage(req.get("accept-language"), next));
    }
    app.use((_req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      next();
    });
    app.use(cors());
    if (localDirectory()) app.use("/content/bibles", hostedBible);

    app.options("*", (_req, res) => {
      res.header("Access-Control-Allow-Origin", "*");
      res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
      res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, Accept, Origin, X-Batch-Id");
      res.sendStatus(200);
    });

    const isLambdaEnvironment = process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV;

    if (isLambdaEnvironment) {
      app.use((req, _res, next) => {
        const contentType = req.headers["content-type"] || "";
        const isWebhookEndpoint = req.path.includes("/donate/webhook/");

        (req as express.Request & { _body?: boolean })._body = true;

        if (Buffer.isBuffer(req.body)) {
          try {
            const bodyString = req.body.toString("utf8");
            if (!isWebhookEndpoint && contentType.includes("application/json")) {
              req.body = JSON.parse(bodyString);
            } else {
              req.body = bodyString;
            }
          } catch {
            req.body = {};
          }
        } else if (req.body && req.body.type === "Buffer" && Array.isArray(req.body.data)) {
          try {
            const bodyString = Buffer.from(req.body.data).toString("utf8");
            if (!isWebhookEndpoint && contentType.includes("application/json")) {
              req.body = JSON.parse(bodyString);
            } else {
              req.body = bodyString;
            }
          } catch {
            req.body = {};
          }
        } else if (typeof req.body === "string" && req.body.length > 0) {
          try {
            if (!isWebhookEndpoint && contentType.includes("application/json")) {
              req.body = JSON.parse(req.body);
            }
          } catch {
          }
        } else if (!req.body) {
          req.body = {};
        }

        next();
      });
    } else {
      app.use(
        "/giving/donate/webhook/*",
        express.raw({ type: "application/json" })
      );

      app.use(express.json({ limit: "50mb" }));
      app.use(express.urlencoded({ extended: true, limit: "50mb" }));
    }

    // Only the disk-store commons upload reads req.files; everywhere else multipart would just fill /tmp.
    app.use(
      "/commons/submissions/:id/upload",
      fileUpload({
        limits: { fileSize: 50 * 1024 * 1024, files: 1 },
        abortOnLimit: true,
        useTempFiles: true,
        tempFileDir: "/tmp/"
      }),
      removeTempFilesAfterResponse
    );

    if (Environment.fileStore !== "S3") {
      const servePublicContent = express.static("content");
      app.use("/content", (req, res, next) => {
        if (!isPublicDiskFilePath(req.path)) return next();
        return servePublicContent(req, res, next);
      });
    }

    app.use((req, _res, next) => {
      // A URL can enable an owner lookup, never grant access or override the verified principal.
      const path = req.path;
      if (/^\/(membership\/(domains|sites)|messaging\/devices)(?:\/|$)/i.test(path)
        || /^Bearer cak_/i.test(req.headers.authorization || "")
        || path.split("/").some(isIronwood) || isIronwood(req.query?.churchId) || isIronwood(req.body?.churchId)) {
        return discoverIronwood(next);
      }
      return next();
    });

    app.use(moduleRoutingLogger);

    configureModuleRoutes(app);

    app.get("/health", (_req, res) => {
      res.json({
        status: "healthy",
        timestamp: new Date().toISOString(),
        environment: Environment.currentEnvironment,
        ...(process.env.DISPOSABLE_SQLITE_FIXTURE && process.env.DISPOSABLE_SQLITE_FIXTURE === process.env.API_SQLITE_HOME ? { disposableSQLite: true } : {}),
        node: process.version,
        modules: ["attendance", "content", "doing", "giving", "membership", "messaging"]
      });
    });

    app.get("/", (_req, res) => {
      res.json({
        name: "Core API",
        version: "1.0.0",
        description: "Modular monolith for church management system",
        modules: {
          attendance: `${Environment.attendanceApi}/attendance`,
          content: `${Environment.contentApi}/content`,
          doing: `${Environment.doingApi}/doing`,
          giving: `${Environment.givingApi}/giving`,
          membership: `${Environment.membershipApi}/membership`,
          messaging: `${Environment.messagingApi}/messaging`
        }
      });
    });
  });

  server.setErrorConfig((app) => {
    app.use((error: Error & { code?: string | number }, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const statusCode = statusFromError(error);
      if (statusCode >= 500) {
        console.error("Unhandled error:", {
          status: statusCode,
          message: error?.message || String(error),
          path: req.path,
          code: error?.code,
          stack: error?.stack
        });
      }

      res.status(statusCode).json({
        error: {
          message: statusCode >= 500 ? "Internal Server Error" : error?.message || "Internal Server Error",
          status: statusCode,
          timestamp: new Date().toISOString(),
          path: req.path
        }
      });
    });

    app.use((req: express.Request, res: express.Response) => {
      res.status(404).json({
        error: {
          message: "Endpoint not found",
          status: 404,
          timestamp: new Date().toISOString(),
          path: req.path
        }
      });
    });
  });

  const app = server.build();

  // Wire MCP module for in-process dispatch and route inventory.
  try {
    const { setExpressApp, buildRouteInventory } = await import("./modules/mcp/index.js");
    setExpressApp(app);
    const routes = buildRouteInventory();
    console.log(`📡 MCP server ready at /mcp — ${routes.length} routes in inventory`);
  } catch (error) {
    console.warn("Failed to initialize MCP module:", (error as Error | undefined)?.message || error);
  }

  try {
    const { initializeMessagingModule } = await import("./modules/messaging/index.js");
    const { RepoManager } = await import("./shared/infrastructure/RepoManager.js");
    const messagingRepos = await RepoManager.getRepos<MessagingRepos>("messaging");
    initializeMessagingModule(messagingRepos);
  } catch (error) {
    console.warn("Failed to initialize messaging module:", (error as Error | undefined)?.message || error);
  }

  try {
    const { initializeDoingModule } = await import("./modules/doing/index.js");
    initializeDoingModule();
  } catch (error) {
    console.warn("Failed to initialize doing module:", (error as Error | undefined)?.message || error);
  }
  return app;
};

export function removeTempFilesAfterResponse(req: express.Request, res: express.Response, next: express.NextFunction) {
  res.on("close", () => {
    const files = req.files as Record<string, { tempFilePath?: string } | { tempFilePath?: string }[]> | undefined;
    if (!files) return;
    for (const entry of Object.values(files).flat()) {
      if (entry?.tempFilePath) fs.promises.unlink(entry.tempFilePath).catch(() => {});
    }
  });
  next();
}

async function loadModuleBindings(container: Container) {
  try {
    const startTime = Date.now();

    const moduleImports: Array<{ name: string; import: Promise<unknown> }> = [
      { name: "Shared", import: import("./shared/controllers/HealthController.js") },
      { name: "Membership", import: import("./modules/membership/controllers/index.js") },
      { name: "Attendance", import: import("./modules/attendance/controllers/index.js") },
      { name: "Content", import: import("./modules/content/controllers/index.js") },
      { name: "Doing", import: import("./modules/doing/controllers/index.js") },
      { name: "Giving", import: import("./modules/giving/controllers/index.js") },
      { name: "Messaging", import: import("./modules/messaging/controllers/index.js") },
      { name: "Reporting", import: import("./modules/reporting/controllers/index.js") },
      { name: "Commons", import: import("./modules/commons/controllers/index.js") },
      { name: "MCP", import: import("./modules/mcp/index.js") }
    ];

    const env = Environment.currentEnvironment || process.env.ENVIRONMENT || "dev";
    if (env === "dev" || env === "development" || env === "local") {
      moduleImports.push({ name: "Playground", import: import("./playground/controllers/index.js") });
      console.log("🎮 Playground enabled (development mode)");
    }

    const results = await Promise.allSettled(moduleImports.map((m) => m.import));

    results.forEach((result, index) => {
      const moduleName = moduleImports[index].name;
      if (result.status !== "fulfilled") {
        console.error(`Failed to load ${moduleName} controllers:`, result.reason);
      }
    });

    const failedModules = results.filter((r) => r.status === "rejected");
    if (failedModules.length > 0) console.warn(`${failedModules.length} module(s) failed to load; continuing...`);

    container.bind<RepoManager>("RepoManager").toConstantValue(RepoManager);

    const loadTime = Date.now() - startTime;
    if (loadTime > 2000) console.warn(`Module bindings loaded in ${loadTime}ms`);
  } catch (error) {
    console.error("Failed to load module bindings:", error);
    throw error;
  }
}

