// Local installer setup or a manual grant with verified account ID and email.
import { provision, resetPassword } from "./owner.mjs";
import { resolve } from "node:path";
import { readFileSync, statSync } from "node:fs";
import assert from "node:assert/strict";

const [id, email] = process.argv.slice(2);
assert(id === "--reset" || id === "--setup" || /^[A-Za-z0-9_-]{11}$/.test(id) && email?.includes("@"), "Expected user ID and email");
const file = resolve(process.env.API_SQLITE_HOME || ".storage", "shared.sqlite");
assert(statSync(file).isFile());
if (id === "--reset") {
  resetPassword(file, email, readFileSync(0, "utf8"));
  console.log("Password updated. Sign in again. MFA is unchanged.");
} else console.log(provision(file, id, email));
