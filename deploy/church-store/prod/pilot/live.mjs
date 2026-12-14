import { readFileSync } from "node:fs";
import { exercise } from "./exercise.mjs";
import { checkSnapshot } from "./snapshot.mjs";
const [dir, bucket, action] = process.argv.slice(2);
const serviceId = await exercise(
  "https://api.churchapps.org",
  readFileSync(dir + "/password", "utf8").trim(),
  action === "activate",
);
await checkSnapshot(bucket, dir, serviceId, action === "activate");
