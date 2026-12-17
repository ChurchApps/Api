import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";

test("B1 clients can use a new SQLite fixture and a new registration without external databases", { timeout: 90000 }, async t => {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = String(listener.address().port);
  await new Promise(resolve => listener.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const env = { PATH: process.env.PATH, NODE_ENV: "test", AWS_EC2_METADATA_DISABLED: "true" };
  const child = spawn(process.execPath, ["--import", "tsx", "tools/shared-trial/fixture-server.mjs", port], {
    env, stdio: ["ignore", "ignore", "inherit"]
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
  let ready = false;
  for (let i = 0; i < 300; i++) {
    assert.equal(child.exitCode, null, "Fixture process exited early");
    const health = await fetch(origin + "/health").catch(() => null);
    if (health?.ok) { ready = true; break; }
    await sleep(100);
  }
  assert(ready, "Fixture server did not become healthy");
  for (const path of ["/content/pages/public/NoSuchID815", "/content/pages/NoSuchID815/tree?url=/"]) {
    const missing = await fetch(origin + path);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), {});
  }
  const map = await fetch(origin + "/membership/domains/hostmap");
  assert.equal(map.status, 200);
  assert.equal(await map.text(), "events.example.invalid grace-events.b1.church\ngrace.example.invalid grace.b1.church");
  const response = await fetch(origin + "/membership/users/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "demo@b1.church", password: "password", appName: "B1Admin" })
  });
  assert.equal(response.status, 200);
  const { userChurches } = await response.json();
  assert.deepEqual(userChurches.map(link => link.church.name), ["Accra Community Church", "Grace Community Church"]);
  assert.equal(userChurches[1].person.id, "PER00000082");
  const selected = userChurches.find(link => link.jwt);
  assert(selected);
  const church = selected.church.id;
  for (const path of [
    "/membership/people/recent", "/membership/people/list", "/membership/people/PER00000082",
    "/membership/people/timeline?personIds=PER00000082", "/membership/people/basic?ids=PER00000082",
    "/giving/gateways", "/doing/tasks", "/doing/tasks/cards/my",
    "/doing/plans", "/doing/plans/presenter", "/doing/plans/types/NoSuchID815", "/doing/plans/NoSuchID815",
    "/content/eventBookings/pending", "/membership/groups/my", "/membership/groups/my/standard"
  ]) {
    for (const headers of [{}, { authorization: "Bearer invalid", "x-church-id": church }]) {
      const denied = await fetch(origin + path, { headers });
      assert.equal(denied.status, 401, path);
    }
    const allowed = await fetch(origin + path, { headers: { authorization: "Bearer " + selected.jwt } });
    assert.equal(allowed.status, 200, path);
  }
  for (const path of [
    "/giving/gateways/configured/" + church, "/giving/gateways/churchId/" + church,
    "/doing/plans/public/signup/" + church, "/doing/plans/public/current/NoSuchID815",
    "/membership/groups/public/" + church + "/list"
  ]) {
    assert.equal((await fetch(origin + path)).status, 200, path);
  }
  const absentGateway = origin + "/giving/gateways/NoSuchID815";
  assert.equal((await fetch(absentGateway)).status, 401);
  const missing = await fetch(absentGateway, { headers: { authorization: "Bearer " + selected.jwt } });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), {});
  execFileSync(process.execPath, ["tools/church-store/apps.mjs", origin], { env, timeout: 45000, stdio: "inherit" });
});
