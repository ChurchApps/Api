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
  const grace = userChurches.find(link => link.church.id === "CHU00000001");
  assert(grace?.jwt);
  const headers = { authorization: "Bearer " + grace.jwt, "content-type": "application/json" };
  const engagement = origin + "/attendance/attendancerecords/engagement";
  const range = "?start=2024-03-01&end=2024-05-01";
  assert.equal((await fetch(engagement + range)).status, 403);
  assert.equal((await fetch(engagement + "?start=invalid", { headers })).status, 400);
  const metrics = await (await fetch(engagement + range, { headers })).json();
  assert(metrics.people.some(p => p.id === "PER00000001" && p.days > 0));
  assert(metrics.groups.length > 0 && metrics.weeks.length === 9);
  assert(!JSON.stringify(metrics).includes("securityCode"));
  const other = await fetch(engagement + range, { headers: { authorization: "Bearer " + userChurches[0].jwt } });
  assert.deepEqual((await other.json()).people, []);
  const restricted = async () => {
    const response = await fetch(origin + "/membership/users/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "volunteer@b1.church", password: "password", appName: "B1Admin" })
    });
    const link = (await response.json()).userChurches.find(c => c.church.id === grace.church.id);
    return fetch(engagement + range, { headers: { authorization: "Bearer " + link.jwt } });
  };
  assert.equal((await restricted()).status, 403);
  const save = async (path, row) => {
    const response = await fetch(origin + "/membership/" + path, {method:"POST", headers, body:JSON.stringify([row])});
    assert(response.ok, path);
    return (await response.json())[0];
  };
  const { id: roleId } = await save("roles", {name: "Engagement test"});
  await save("rolepermissions", {roleId, apiName: "AttendanceApi", contentType:"Attendance", action:"View"});
  await save("rolemembers", {roleId, userId:"USR00000010"});
  assert.equal((await restricted()).status, 403);
  await save("rolepermissions", {roleId, apiName: "MembershipApi", contentType:"People", action:"View"});
  const limited = await (await restricted()).json();
  assert.equal(limited.hasServing, false);
  assert(limited.people.length && limited.people.every(p => p.volunteer === null));
  assert.deepEqual(limited.ministries, []);
  await fetch(origin + "/membership/roles/" + roleId, {method:"DELETE", headers});
  // One existing volunteer schedule plus a new, leader-first schedule.
  // Delimiter-like scope IDs remain literal and can never address the other schedule.
  const reminders = origin + "/messaging/reminders/scope/";
  const post = (recipientMode, message) => ({
    method: "POST", headers, body: JSON.stringify({ recipientMode, message, channels: ["in_app"], offsets: [2880] })
  });
  for (const [scope, modes] of [
    ["PLT00000001", ["assignments", "leaderGaps"]],
    ["plan:leaderGaps:PLT00000001", ["leaderGaps", "assignments"]]
  ]) {
    const url = reminders + "plan/" + encodeURIComponent(scope);
    const ids = new Set();
    for (const mode of modes) {
      const response = await fetch(url, post(mode, "initial"));
      assert.equal(response.status, 200, mode);
      const { id } = await response.json();
      assert(id);
      ids.add(id);
      const edited = await fetch(url, post(mode, mode + scope));
      assert.equal(edited.status, 200, mode);
      assert.equal((await edited.json()).id, id);
    }
    assert.equal(ids.size, 2);
    const list = await (await fetch(url, { headers })).json();
    assert.equal(list.length, 2);
    for (const row of list) {
      assert.equal(row.entityType, "plan");
      assert.equal(row.scopeId, scope);
      assert.equal(row.message, row.recipientMode + scope);
      assert(ids.has(row.id));
    }
  }
  const privateType = reminders + "plan%3AleaderGaps/PLT00000001";
  assert.equal((await fetch(privateType, { headers })).status, 400);
  assert.equal((await fetch(privateType, post("leaderGaps", "rejected"))).status, 400);
  execFileSync(process.execPath, ["tools/church-store/apps.mjs", origin], { env, timeout: 45000, stdio: "inherit" });
});
