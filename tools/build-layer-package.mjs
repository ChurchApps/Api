// Lambda layer manifest. deploy/deploy.mjs packages dist/ without node_modules, so every runtime
// import has to come from the layer. The layer's dependencies are therefore exactly the root
// package.json "dependencies" (devDependencies are left out), generated here so the two can't drift.
//
//   node tools/build-layer-package.mjs           writes layer/nodejs/package.json
//   node tools/build-layer-package.mjs --verify  after `yarn install` in layer/nodejs: fails if the layer's
//                                                yarn.lock resolved any package the root yarn.lock doesn't pin
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, "layer/nodejs");
const fail = (msg) => {
  console.error(`[build-layer] ERROR: ${msg}`);
  process.exit(1);
};

if (process.argv.includes("--verify")) {
  // Every resolution in the layer lockfile must already be in the root lockfile: the layer ships the
  // versions the app was built and tested with, never a fresh resolve.
  const resolutions = (file) => new Set([...readFileSync(file, "utf8").matchAll(/^ {2}resolution: "(.+)"$/gm)].map((m) => m[1]));
  const rootLock = resolutions(join(root, "yarn.lock"));
  const extra = [...resolutions(join(outDir, "yarn.lock"))].filter((r) => !r.includes("@workspace:") && !rootLock.has(r));
  if (extra.length) fail(`layer resolved packages the root yarn.lock doesn't pin (run yarn install at the root first):\n  ${extra.join("\n  ")}`);
  console.log("[build-layer] layer yarn.lock is a subset of the root yarn.lock");
  process.exit(0);
}

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const dependencies = rootPkg.dependencies || {};

// A dependency pointing at a local checkout can't be installed in the layer.
const LOCAL_PROTOCOL = /^(portal|link|file|workspace):/;
const local = Object.entries(dependencies).filter(([, v]) => LOCAL_PROTOCOL.test(v));
if (local.length) fail(`local-path dependencies can't go in the layer (publish them first):\n  ${local.map(([n, v]) => `${n}: ${v}`).join("\n  ")}`);

const layerPkg = { name: "api-layer", version: "1.0.0", private: true, dependencies };
// Without the root's resolutions the layer would re-resolve pinned transitives (axios, zod) to newer versions.
if (rootPkg.resolutions) {
  layerPkg.resolutions = Object.fromEntries(Object.entries(rootPkg.resolutions).filter(([, v]) => !LOCAL_PROTOCOL.test(String(v))));
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "package.json"), JSON.stringify(layerPkg, null, 2) + "\n");
console.log(`[build-layer] layer/nodejs/package.json: ${Object.keys(dependencies).length} dependencies from root package.json`);
