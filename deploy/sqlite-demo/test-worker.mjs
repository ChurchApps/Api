import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const script = resolve(root, "deploy/sqlite-demo/build-worker.mjs");
const artifact = resolve(root, ".deploy/sqlite-demo/worker.cjs");
execFileSync(process.execPath, [script], { cwd: root, stdio: "inherit" });

const temp = await mkdtemp(resolve(tmpdir(), "sqlite-demo-worker-"));
const dbPath = resolve(temp, "church.sqlite");
const tenantHeader = { "x-lab-church-id": "LAB00000001" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function start() {
  const child = spawn(process.execPath, [artifact], {
    cwd: temp,
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: "0",
      SQLITE_DB_PATH: dbPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
  const port = await new Promise((resolvePort, reject) => {
    const timeout = setTimeout(() => reject(new Error("Worker startup timeout: " + errors)), 10000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Worker exited during startup (${code}): ${errors}`));
    });
    const inspect = () => {
      const match = output.match(/LISTENING (\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolvePort(Number(match[1]));
    };
    child.stdout.on("data", inspect);
    inspect();
  });
  return {
    child,
    origin: `http://127.0.0.1:${port}`,
    errors: () => errors,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolveExit, reject) => {
        const timeout = setTimeout(() => reject(new Error("Worker shutdown timeout: " + errors)), 10000);
        child.once("exit", (code) => {
          clearTimeout(timeout);
          if (code === 0 || code === null) resolveExit();
          else reject(new Error(`Worker exit ${code}: ${errors}`));
        });
      });
    },
  };
}

async function request(worker, method, path, options = {}) {
  return fetch(worker.origin + path, { method, ...options });
}

let worker;
try {
  worker = await start();
  for (const [scenario, count] of Object.entries({ login: 3, selectChurch: 2, people: 1, checkin: 2, giving: 2, lesson: 8 })) {
    const run = async (step) => {
      const res = await request(worker, "GET", "/bench/" + scenario + "/" + step, { headers: tenantHeader });
      assert.equal(res.status, 200);
      return res.json();
    };
    const expected = await run("all");
    assert.equal(expected.length, count);
    for (let i = 0; i < count; i++) assert.deepEqual(await run(i), expected[i]);
  }
  assert.equal((await request(worker, "GET", "/bench/unknown/all", { headers: tenantHeader })).status, 404);
  assert.equal((await request(worker, "GET", "/bench/login/all")).status, 403);
  const denied = await request(worker, "GET", "/attendance/services");
  assert.equal(denied.status, 403, "missing tenant header must be rejected");
  assert.match(denied.headers.get("x-lab-boot") || "", uuid);
  const wrongTenant = await request(worker, "GET", "/attendance/services", {
    headers: { "x-lab-church-id": "CHU00000001" },
  });
  assert.equal(wrongTenant.status, 403, "a non-lab tenant must be rejected");
  const wrongTenantPut = await request(worker, "PUT", "/attendance/services", {
    headers: { "x-lab-church-id": "CHU00000001", "content-type": "application/json" },
    body: JSON.stringify({ name: "Must be rejected" }),
  });
  assert.equal(wrongTenantPut.status, 403, "PUT must reject a non-lab tenant");

  const empty = await request(worker, "GET", "/attendance/services", { headers: tenantHeader });
  assert.equal(empty.status, 200);
  const bootId = empty.headers.get("x-lab-boot");
  assert.match(bootId || "", uuid);
  assert.deepEqual(await empty.json(), { churchId: "LAB00000001", engine: "sqlite", services: [] });

  assert.equal((await request(worker, "GET", "/attendance/visits", { headers: tenantHeader })).status, 404);
  assert.equal((await request(worker, "POST", "/attendance/services", { headers: tenantHeader })).status, 404);
  assert.equal((await request(worker, "GET", "/attendance/services?x=1", { headers: tenantHeader })).status, 404);

  const badType = await request(worker, "PUT", "/attendance/services", {
    headers: tenantHeader,
    body: JSON.stringify({ name: "Ignored" }),
  });
  assert.equal(badType.status, 415);
  const invalidName = await request(worker, "PUT", "/attendance/services", {
    headers: { ...tenantHeader, "content-type": "application/json" },
    body: JSON.stringify({ name: "  " }),
  });
  assert.equal(invalidName.status, 400);

  const createdResponse = await request(worker, "PUT", "/attendance/services", {
    headers: { ...tenantHeader, "content-type": "application/json" },
    body: JSON.stringify({ name: "Demo Service" }),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  const createdEnvelope = {
    churchId: "LAB00000001",
    engine: "sqlite",
    services: [{ id: "LABSRV00001", campusId: null, name: "Demo Service" }],
  };
  assert.deepEqual(created, createdEnvelope);
  await worker.stop();

  worker = await start();
  const afterRestart = await request(worker, "GET", "/attendance/services", { headers: tenantHeader });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.headers.get("x-lab-boot"), bootId, "boot ID should remain stable until reboot");
  const persisted = await afterRestart.json();
  assert.equal(persisted.churchId, "LAB00000001");
  assert.equal(persisted.engine, "sqlite");
  assert.deepEqual(persisted.services, createdEnvelope.services);

  const updatedResponse = await request(worker, "PUT", "/attendance/services", {
    headers: { ...tenantHeader, "content-type": "application/json" },
    body: JSON.stringify({ name: "Updated Service" }),
  });
  assert.equal(updatedResponse.status, 200);
  assert.deepEqual(await updatedResponse.json(), {
    churchId: "LAB00000001",
    engine: "sqlite",
    services: [{ id: "LABSRV00001", campusId: null, name: "Updated Service" }],
  });
  console.log("PASS: worker tenant gate, endpoint allowlist, service create/update, SQLite restart durability and boot header");
} finally {
  await worker?.stop();
  await rm(temp, { recursive: true, force: true });
}
