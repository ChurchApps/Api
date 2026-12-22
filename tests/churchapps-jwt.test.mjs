import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../tools/churchapps-jwt.mjs", import.meta.url));

// Stub only outbound API calls in the subprocess. Exercise the real loopback listener.
const stub = `
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  if (url === "https://api.churchapps.org/membership/oauth/register") {
    return Response.json({ client_id: "test-client" });
  }
  if (url === "https://api.churchapps.org/membership/oauth/token") {
    console.error(JSON.stringify(body));
    return Response.json({ access_token: "test.jwt.value", refresh_token: "private" });
  }
  throw new Error("Unexpected request");
};`;

test("CLI exchanges only a matching callback and keeps tokens out of storage", { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "churchapps-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const denied of [false, true]) {
    const child = spawn(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(stub), cli, "--no-browser",
      denied ? "--full-access" : "people:read"
    ], { env: { ...process.env, HOME: home, USERPROFILE: home } });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const status = new Promise(resolve => child.on("close", resolve));
    let stdout = "";
    child.stdout.on("data", data => { stdout += data; });
    let params, exchange;
    for await (const line of createInterface({ input: child.stderr })) {
      if (line.startsWith("{")) exchange = JSON.parse(line);
      if (!line.startsWith("https://")) continue;
      params = new URL(line).searchParams;
      assert.equal(params.get("scope"), denied ? "" : "people:read");
      assert.equal(params.get("code_challenge_method"), "S256");
      const redirect = params.get("redirect_uri");
      assert.equal((await fetch(redirect + "?code=fake&state=wrong")).status, 400);
      const result = denied ? "error=access_denied" : "code=expected";
      const response = await fetch(redirect + "?" + result + "&state=" + params.get("state"));
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.equal(await status, denied ? 1 : 0);
    assert.equal(stdout, denied ? "" : "test.jwt.value\n");
    if (denied) assert.equal(exchange, undefined);
    else {
      assert.equal(exchange.code, "expected");
      assert.equal(exchange.redirect_uri, params.get("redirect_uri"));
      assert.equal(createHash("sha256").update(exchange.code_verifier).digest("base64url"), params.get("code_challenge"));
    }
  }
  const dir = join(home, ".churchapps");
  assert.deepEqual(await readdir(dir), ["cli-client-id"]);
  assert.equal(await readFile(join(dir, "cli-client-id"), "utf8"), "test-client");
});
