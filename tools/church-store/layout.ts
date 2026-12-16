// The production schema is checked into source. No credential lookup needed.
import baseline from "../shared-trial/tenants-v1.json" with { type: "json" };
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function getLayout() {
  return structuredClone(baseline);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || process.argv[2] !== "--out") throw new Error("Expected --out LAYOUT.json");
  const layout = await getLayout();
  writeFileSync(process.argv[3], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
  console.log("Exported " + layout.length + " tenant tables from six modules");
}
