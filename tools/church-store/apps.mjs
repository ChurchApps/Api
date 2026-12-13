// API contracts exercised by the clients. No deployment credentials or member
// data in output. Mutations are reserved for the synthetic registration check.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const contracts = {
  B1Admin:
    "membership/personfields membership/customizations/active membership/roles/church/ID membership/memberpermissions/member/PER membership/apiKeys membership/webhooks membership/domains membership/sites doing/plans/presenter",
  B1Checkin: "!attendance/servicetimes/public/ID attendance/services attendance/servicetimes membership/people/PER",
  B1Transfer:
    "membership/campuses attendance/services attendance/servicetimes membership/people membership/households membership/groups attendance/groupserviceTimes membership/forms membership/formsubmissions membership/personfields membership/lists membership/answers membership/groupmembers giving/funds giving/donationbatches giving/donations giving/funddonations attendance/sessions attendance/visits attendance/visitsessions",
  FreePlayAdmin:
    "doing/screens doing/playlists doing/screenGroups doing/scheduleEntries doing/planTypes doing/screens/timeZone membership/groups/tag/ministry messaging/devices/ID",
  LessonsApp:
    "membership/groups/tag/standard membership/groups/tag/team !membership/settings/public/ID membership/people/PER",
  B1App:
    "!content/settings/public/ID !content/posts/public/ID?tag=art !membership/campuses/public/ID !membership/groups/public/ID/list !doing/plans/public/signup/ID !content/events/public/registerable/ID !content/sermons/public/ID !content/playlists/public/ID !giving/campaigns/churchId/ID messaging/notifications/my giving/donations/my giving/fundDonations/my !content/links/church/ID?category=b1Tab",
};

export async function checkApps(request, link) {
  const { jwt, church, person } = link;
  assert(jwt && church.id && person.id, "Incomplete registered identity");
  for (const [app, paths] of Object.entries(contracts)) {
    const routes = paths.split(" ");
    let next = 0;
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        while (next < routes.length) {
          const path = routes[next++];
          const data = await request(
            "/" + path.replace(/^!/, "").replace("ID", church.id).replace("PER", person.id),
            path.startsWith("!") ? null : jwt,
          );
          assert(data !== undefined && !data?.error, app + " invalid response for " + path);
          if (path === "membership/people/PER") assert(data?.id === person.id, "Person mismatch");
          if (path === "membership/roles/church/ID") assert(data.length > 0, "Missing owner roles");
          for (const row of Array.isArray(data) ? data : [data]) {
            if (row?.churchId) assert(row.churchId === church.id, app + " unexpected church in " + path);
          }
        }
      }),
    );
    console.log(app, routes.length, "API checks passed");
  }
  const { user } = await request("/membership/users/login", null, {
    email: "demo@b1.church",
    password: "password",
    appName: "WorshipCommons",
  });
  assert(user.jwt);
  for (const path of ["/commons/songs", "/commons/songs/mine", "/commons/admin/status"]) {
    const body = await request(path, path === "/commons/songs" ? null : user.jwt);
    assert(body && !body.error, "Invalid shared catalog response");
  }
  console.log("WorshipCommons shared catalog and user access passed");
}

export async function exerciseOwnership(request, link) {
  const { jwt, church } = link;
  const deviceId = "demo" + randomUUID().replaceAll("-", "").slice(0, 16);
  const device = await request("/messaging/devices/enrollAnon", null, { deviceId, appName: "FreePlay" });
  assert(device.pairingCode && device.secret);
  const pair = await request("/messaging/devices/pair/" + device.pairingCode + "?contentType=b1church", jwt);
  assert(pair.success && !pair.device.secret);
  const status = await request("/messaging/devices/status/" + deviceId);
  assert(status.paired && status.churchId === church.id && !status.secret);
  const devices = await request("/messaging/devices/" + church.id, jwt);
  assert(
    devices.some((d) => d.id === device.id && !d.secret),
    "Missing paired screen",
  );
  console.log("FreePlay enrollment, FreePlayAdmin pairing and anonymous status passed");
  const [site] = await request("/membership/sites", jwt, [{ name: "Example", subDomain: deviceId }]);
  assert(site.id && site.subDomain === deviceId);
  const hook = await request("/membership/webhooks", jwt, {
    name: "Inactive",
    url: "https://example.com/",
    events: ["person.created"],
    active: false,
  });
  assert(hook.id && !hook.active);
  const key = await request("/membership/apiKeys", jwt, { name: "Disposable", scopes: ["people:read"] });
  assert(key.key && key.id, "Missing API key");
  try {
    const people = await request("/membership/people", key.key);
    assert(
      people.some((p) => p.id === link.person.id),
      "Missing person via scoped key",
    );
  } finally {
    await request("/membership/apiKeys/" + key.id, jwt, undefined, "DELETE");
  }
  assert(!(await request("/membership/apiKeys", jwt)).some((k) => k.id === key.id));
  console.log("Site, inactive webhook, scoped key use and deletion passed");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const origin = new URL(process.argv[2]);
  assert(["127.0.0.1", "localhost"].includes(origin.hostname));
  const request = async (path, token, body, method) => {
    const result = await fetch(new URL(path, origin), {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      method: method || (body ? "POST" : "GET"),
      headers: { "content-type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body),
    });
    if (!result.ok) throw Error("HTTP " + result.status + " " + path.split("?")[0]);
    const text = await result.text();
    return text ? JSON.parse(text) : null;
  };
  const login = async () =>
    request("/membership/users/login", null, { email: "demo@b1.church", password: "password", appName: "B1Admin" });
  const { userChurches } = await login();
  const initial = userChurches.find((u) => u.church.id === "CHU00000001");
  assert(initial?.jwt, "No demo fixture login");
  await checkApps(request, initial);
  const church = await request("/membership/churches/add", initial.jwt, {
    name: "Local ownership " + randomUUID().slice(0, 8),
    address1: "1 Demo Way",
    city: "Example",
    state: "TX",
    zip: "75001",
    country: "US",
    appName: "B1Admin",
  });
  const selected = await request("/membership/churches/select", initial.jwt, { churchId: church.id });
  const again = (await login()).userChurches.find((u) => u.church.id === church.id);
  assert(again?.jwt && again.person?.id && again.person.id === selected.person?.id);
  await exerciseOwnership(request, again);
  await checkApps(request, again);
}
