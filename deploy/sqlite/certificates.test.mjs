import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import { auditCertificates } from "./certificates.mjs";
import { runtimeRole } from "./signing.mjs";

// Use a public Node trust-store fixture and a synthetic clock, never an application key.
const cert = new X509Certificate(rootCertificates[0]);
const pem = cert.toString();
const day = 86_400_000;
const end = cert.validToDate.getTime();
const valid = JSON.stringify({ client: pem, server: pem, key: "private-fixture" });
const at = days => end - days * day;

function fixture(paths = "legacy", get = () => valid) {
  const calls = [], lines = [];
  const aws = (...args) => {
    calls.push(args);
    if (args[0] === "cloudformation") return { Stacks: [{
      StackStatus: "UPDATE_COMPLETE", Outputs: [{ OutputKey: "Role", OutputValue: runtimeRole }],
      Parameters: [{ ParameterKey: "SigningPaths", ParameterValue: paths }]
    }] };
    return get(args[3]);
  };
  const audit = (stage, now = at(90), demoPrivacy = false) =>
    auditCertificates(stage, { aws, now, log: line => lines.push(line), demoPrivacy });
  return { audit, calls, lines };
}

test("demo checks both configured pairs, without invoking any Lambda or reading application values", () => {
  const { audit, calls, lines } = fixture();
  audit("demo");
  assert.equal(lines.length, 4);
  assert.ok(lines.every(s => s.includes("90 full days remaining") && !s.includes("::")));
  assert.deepEqual(calls, ["api-demo-church-store", "api-demo-directory"].map(name =>
    ["lambda", "get-function-configuration", "--function-name", name, "--query", "Environment.Variables.WORKER_TLS"]));
});

test("production covers all legacy pins and staged or active signing slots with only configuration reads", () => {
  for (const [paths, count] of [["legacy", 8], ["legacy-a", 12], ["a-b", 8], ["a", 4], ["b", 4]]) {
    const { audit, calls, lines } = fixture(paths);
    audit("Prod");
    assert.deepEqual(calls.shift(), ["cloudformation", "describe-stacks", "--stack-name", "api-Prod-runtime-access"]);
    assert.equal(new Set(calls.map(args => args[3])).size, count);
    assert.equal(lines.length, count * 2);
    for (const args of calls) {
      const name = args[3];
      assert.deepEqual(args, ["lambda", "get-function-configuration", "--function-name", name, "--query",
        name.endsWith("-directory") ? "Environment.Variables.WORKER_TLS" : "Environment.Variables.TLS"]);
      if (!paths.includes("legacy")) assert.match(name, /^api-Prod-signed-[ab]-/);
    }
    if (paths.includes("legacy")) {
      for (const v of ["1", "2", "3", "4", "lifecycle"]) assert.ok(calls.some(args => args[3] === "api-Prod-church-store:" + v));
    }
  }
  assert.throws(() => fixture("unknown").audit("Prod"));
  assert.throws(() => fixture().audit("Prod", at(90), true));
});

test("expiry warnings and failures honor exact thresholds including the stricter demo worker guard", () => {
  const { audit, lines } = fixture("a");
  audit("Prod", at(45));
  assert.equal(lines.filter(s => s.startsWith("::warning::")).length, 8);
  audit("demo", at(30) - 1, true);
  assert.throws(() => audit("demo", at(30), true));
  assert.throws(() => audit("demo", end));
  assert.throws(() => audit("demo", cert.validFromDate.getTime() - 1));
  assert.ok(lines.some(s => s.includes("client certificate expired")));
  assert.ok(lines.some(s => s.includes("server certificate is not yet valid")));
});

test("malformed, missing and unavailable TLS fail without disclosing credentials or suppressing other checks", () => {
  const { audit, lines } = fixture("b", name => {
    if (name.endsWith("directory")) throw Error("private-fixture");
    if (name.endsWith("pilot")) return "{private-fixture";
    if (name.endsWith("ironwood-store")) return null;
    return JSON.stringify({ client: "private-fixture", server: pem });
  });
  assert.throws(() => audit("Prod"), /^Error: Review relay mTLS certificate failures$/);
  assert.ok(lines.some(s => s.includes("server certificate expires")));
  assert.ok(lines.every(s => !/private-fixture|CERTIFICATE|BEGIN|CN=/.test(s)));
  assert.equal(lines.filter(s => s.startsWith("::error::")).length, 5);
});
