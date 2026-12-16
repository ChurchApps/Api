// Opt-in demo only. Sign-ins change the synthetic user's activity and access logs.
import assert from "node:assert/strict";

assert(process.argv.length === 3 && process.argv[2] === "--demo", "Use --demo for the live demo comparison");
const origin = "https://api.demo.churchapps.org";
const id = "CHU00000001";
const paths = [
  "/membership/churches/lookup/?id=" + id,
  "/membership/personfields",
  "/attendance/services",
  "/membership/churches/current",
  "/membership/users/login",
];
const locales = ["en-US", "sv", "es", "fr", "zh-Hans", "tr", "ar", "de"];
let jwt;

async function run(route, index) {
  const response = await fetch(origin + paths[route], {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "accept-language": locales[index % locales.length],
      "content-type": "application/json",
      ...(route > 0 && route < 4 ? { authorization: "Bearer " + jwt } : {}),
    },
    ...(route === 4
      ? { method: "POST", body: JSON.stringify({ email: "demo@b1.church", password: "password", appName: "B1Admin" }) }
      : {}),
  });
  if (response.status !== 200) throw Error("HTTP " + response.status);
  const body = await response.json();
  if (route === 4) {
    const link = body.userChurches?.find((c) => c.church.id === id);
    assert(link?.jwt && link.person?.id);
    jwt ??= link.jwt;
  } else if (route === 0 || route === 3) assert(body.id === id);
  else assert(Array.isArray(body));
}

function summary(times) {
  times.sort((a, b) => a - b);
  return {
    count: times.length,
    medianMs: times[Math.ceil(times.length * 0.5) - 1],
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    maxMs: times.at(-1),
  };
}

const health = await fetch(origin + "/health", { redirect: "error", signal: AbortSignal.timeout(10000) });
assert(health.ok && (await health.json()).environment === "demo");
for (const k of [4, 0, 1, 2, 3]) await run(k, k);
for (const concurrency of [1, 4, 8]) {
  const started = performance.now();
  const samples = paths.map(() => []);
  const errors = {};
  let next = 0;
  async function client() {
    while (next < 80) {
      const i = next++;
      const route = i % 20 === 19 ? 4 : i % 4;
      const start = performance.now();
      try {
        await run(route, i);
        samples[route].push(Math.round(performance.now() - start));
      } catch (error) {
        const key =
          paths[route].split("?")[0] + " " + (/^HTTP [0-9]{3}$/.test(error.message) ? error.message : error.name);
        errors[key] = (errors[key] ?? 0) + 1;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, client));
  console.log(
    JSON.stringify({
      concurrency,
      seconds: (performance.now() - started) / 1000,
      errors,
      all: summary(samples.flat()),
      routes: Object.fromEntries(paths.map((path, i) => [path.split("?")[0], summary(samples[i])])),
    }),
  );
  if (Object.keys(errors).length) process.exitCode = 1;
}
