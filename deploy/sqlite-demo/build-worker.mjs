import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const entry = resolve(root, "deploy/sqlite-demo/worker.ts");
const mysqlPool = resolve(root, "src/shared/infrastructure/KyselyPool.ts");
const outfile = resolve(root, ".deploy/sqlite-demo/worker.cjs");
await mkdir(resolve(root, ".deploy/sqlite-demo"), { recursive: true });

const result = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  outfile,
  bundle: true,
  minify: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  packages: "bundle",
  metafile: true,
  logLevel: "info",
  plugins: [
    {
      name: "deterministic-lab-service-id",
      setup(build) {
        build.onResolve({ filter: /^@churchapps\/apihelper$/ }, () => ({ path: "apihelper-shim", namespace: "sqlite-demo" }));
        build.onResolve({ filter: /KyselyPool\.js$/ }, (args) => {
          if (resolve(args.resolveDir, args.path).replace(/\.js$/, ".ts") === mysqlPool) {
            return { path: "mysql-pool-shim", namespace: "sqlite-demo" };
          }
        });
        build.onLoad({ filter: /^apihelper-shim$/, namespace: "sqlite-demo" }, () => ({
          contents: "export class UniqueIdHelper { static shortId() { return \"LABSRV00001\"; } }",
          loader: "js",
        }));
        build.onLoad({ filter: /^mysql-pool-shim$/, namespace: "sqlite-demo" }, () => ({
          contents: 'export class KyselyPool { static getDb() { throw new Error("Unscoped database access is disabled"); } }',
          loader: "js",
        }));
      },
    },
  ],
});

const external = Object.values(result.metafile.outputs)
  .flatMap((output) => output.imports)
  .filter((item) => item.external && !item.path.startsWith("node:"));
if (external.length) throw new Error("Worker has non-builtin runtime imports: " + external.map((item) => item.path).join(", "));
console.log("Built self-contained Node 24 worker:", outfile);
