import { attach } from "./storage.mjs";
import { installLocalDirectory } from "../../dist/shared/infrastructure/localSQLite.js";
import { registerLocalWorker } from "../../dist/shared/infrastructure/demo/ChurchStore.js";

attach(installLocalDirectory, registerLocalWorker);
const { startServer } = await import("../../dist/index.js");
await startServer();
