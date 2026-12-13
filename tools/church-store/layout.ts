// Use exactly the same schema discovery as registration. This never provisions a file.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createKysely } from "../../src/shared/infrastructure/KyselyConnection.js";
import { ChurchStore, modules } from "../../src/shared/infrastructure/demo/ChurchStore.js";

export async function getLayout() {
  const databases = new Map(modules.map((name) => [name, createKysely<unknown>(name)]));
  try {
    let layout: unknown[] | undefined;
    const store = new ChurchStore(
      (name) => databases.get(name)!,
      async (request) => {
        layout = request.layout;
        return { ok: true, church: request.church };
      },
    );
    await store.provision("CHU00000001");
    if (!layout?.length) throw new Error("Missing schema");
    return layout;
  } finally {
    await Promise.all([...databases.values()].map((db) => db.destroy()));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || process.argv[2] !== "--out") throw new Error("Expected --out LAYOUT.json");
  const layout = await getLayout();
  writeFileSync(process.argv[3], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
  console.log("Exported " + layout.length + " tenant tables from six modules");
}
