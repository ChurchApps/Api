// Private app and worker for the local drill. No SSM, object store, or public listener.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { once } from "node:events";

export async function startLoopback(root: string, church: string) {
  assert.equal(process.env.ENVIRONMENT, "dev");
  assert(!process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.STORE_S3_BUCKET);
  process.env.STORE_DIR = root;
  process.env.SOCKET_PORT = "0";
  delete process.env.STORE_LAYOUT;
  const { default: worker } = await import("../../deploy/church-store/store.cjs");
  const { default: lifecycle } = await import("../../deploy/church-store/lifecycle.cjs");
  const { registerLocalWorker } = await import("../../src/shared/infrastructure/demo/ChurchStore.js");
  let frozen = false;
  registerLocalWorker(async (input) => {
    if (frozen && input.church === church) throw Error("Frozen fixture");
    return JSON.parse(JSON.stringify(await worker.execute(JSON.parse(JSON.stringify(input)))));
  });
  const { createApp } = await import("../../src/app.js");
  const app = await createApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    api: "http://127.0.0.1:" + address.port,
    async invoke(op: string, options: object) {
      assert(!frozen);
      if (op === "drillBackup" || op === "drillFreeze") {
        frozen = op === "drillFreeze";
        return { file: await lifecycle.snapshot(join(root, church + ".sqlite"), church, root, "drill") };
      }
      return worker.execute({ ...options, church, op: op === "drillCreate" ? "create" : op });
    },
    async close() {
      server.close();
      const { SocketHelper } = await import("../../src/modules/messaging/helpers/SocketHelper.js");
      SocketHelper.shutdown();
      const { KyselyPool } = await import("../../src/shared/infrastructure/KyselyPool.js");
      await KyselyPool.destroyAll();
    },
  };
}
