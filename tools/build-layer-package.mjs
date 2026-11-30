// Writes layer/nodejs/package.json: the curated dependency list from
// tools/layer-package.json, but every version pinned from the root package.json
// so the layer can't drift behind the app's deps. Version source of truth = root.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const rootDeps = rootPkg.dependencies || {};
const layerPkg = JSON.parse(readFileSync(join(root, "tools/layer-package.json"), "utf8"));

// Without the root's resolutions the layer re-resolves pinned transitives (axios, zod) to
// whatever is newest, which both drifts from the tested app and trips the 7d supply-chain gate.
if (rootPkg.resolutions) layerPkg.resolutions = rootPkg.resolutions;

// A root dep pointing at a local checkout (portal:/link:/file:/workspace:) can't be installed in the layer;
// keep the registry range from layer-package.json for it.
const LOCAL_PROTOCOL = /^(portal|link|file|workspace):/;

const drifted = [];
const local = [];
layerPkg.dependencies = Object.fromEntries(
  Object.entries(layerPkg.dependencies).map(([name, version]) => {
    const rootVersion = rootDeps[name];
    if (rootVersion && LOCAL_PROTOCOL.test(rootVersion)) {
      local.push(`${name}: root uses ${rootVersion}; layer keeps ${version}`);
      return [name, version];
    }
    if (rootVersion && rootVersion !== version) drifted.push(`${name}: ${version} -> ${rootVersion}`);
    return [name, rootVersion || version];
  })
);
if (layerPkg.resolutions) {
  layerPkg.resolutions = Object.fromEntries(Object.entries(layerPkg.resolutions).filter(([, v]) => !LOCAL_PROTOCOL.test(String(v))));
}

// Runtime code imports root dependencies; one missing here is missing on Lambda.
const missing = Object.keys(rootDeps).filter((name) => !(name in layerPkg.dependencies));

const outDir = join(root, "layer/nodejs");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "package.json"), JSON.stringify(layerPkg, null, 2) + "\n");

console.log(drifted.length ? `[build-layer] synced from root:\n  ${drifted.join("\n  ")}` : "[build-layer] layer versions already in sync with root");
if (local.length) console.warn(`[build-layer] WARNING: local-path dependencies kept at their layer-package.json range (publish them before deploying):\n  ${local.join("\n  ")}`);
if (missing.length) console.warn(`[build-layer] WARNING: root dependencies missing from tools/layer-package.json (add them, or they won't be on Lambda unless bundled):\n  ${missing.join("\n  ")}`);
