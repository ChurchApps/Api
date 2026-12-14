import assert from "node:assert/strict";
import identity from "./identity.cjs";
const { church, user, person, email } = identity;

export async function exercise(base, password, write) {
  assert(base === "https://api.churchapps.org" || /^http:\/\/127\.0\.0\.1:\d+$/.test(base));
  const request = async (path, jwt, data) => {
    const res = await fetch(base + path, {
      method: data ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(35000),
      headers: { "content-type": "application/json", ...(jwt ? { authorization: "Bearer " + jwt } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert(res.ok, path + " returned " + res.status);
    return res.json();
  };
  async function login() {
    const session = await request("/membership/users/login", null, { email, password, appName: "B1Admin" });
    assert(
      session.user?.id === user && !session.unavailableChurchIds?.length && session.userChurches?.length === 1,
      "Unexpected directory or unavailable file",
    );
    const owner = session.userChurches[0];
    assert(owner.church?.id === church && owner.person?.id === person && owner.jwt, "Pilot person mismatch");
    return owner.jwt;
  }
  const jwt = await login();
  console.log("Confirmed pilot identity via API login");
  assert(Array.isArray(await request("/membership/personfields", jwt)));
  const selected = await request("/membership/churches/select", jwt, { churchId: church });
  assert(selected.person?.id === person && selected.jwt);
  const name = "Pilot Sunday service";
  const services = await request("/attendance/services", selected.jwt);
  let service = services.find((row) => row.name === name);
  if (write && !service) [service] = await request("/attendance/services", selected.jwt, [{ name }]);
  assert(service?.id);
  const second = await login();
  assert((await request("/attendance/services", second)).some((row) => row.id === service.id && row.name === name));
  console.log("Confirmed person fields, selection, attendance service and matching person after fresh login");
  return service.id;
}
