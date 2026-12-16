const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");

test("production staging cannot run locally or on a pull request", () => {
  const script = join(__dirname, "prod/stage.sh");
  for (const env of [
    {},
    {
      GITHUB_ACTIONS: "true",
      GITHUB_REF: "refs/heads/untrusted",
      AWS_REGION: "us-east-2",
    },
  ]) {
    const result = spawnSync("/bin/bash", [script], {
      env: { ...env, PATH: "/nonexistent" },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.toString(), "");
  }
});

test("production staging has no IAM, API, database or inbound networking resources", () => {
  const template = readFileSync(join(__dirname, "prod/storage.yaml"), "utf8");
  const types = [...template.matchAll(/^    Type: (AWS::\S+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(
    types,
    [
      "EC2::RouteTable",
      "EC2::SecurityGroup",
      "EC2::Subnet",
      "EC2::SubnetRouteTableAssociation",
      "EC2::VPC",
      "EC2::VPCEndpoint",
      "S3::Bucket",
      "S3::BucketPolicy",
    ].map((t) => "AWS::" + t),
  );
  assert.doesNotMatch(template, /SecurityGroupIngress|MapPublicIpOnLaunch: true/);
  assert.match(template, /NoSharedApiAccess/);
  const script = readFileSync(join(__dirname, "prod/stage.sh"), "utf8");
  assert.doesNotMatch(
    script,
    /--iam-instance-profile|aws iam |aws lambda (update|invoke)|aws cloudformation (deploy|update)|--associate-public-ip-address/,
  );
});

test("staging worker receives exact, expiring conditional uploads for synthetic data only", () => {
  const prefix = "staging/" + "a".repeat(32);
  const urls = JSON.parse(
    execFileSync(
      process.execPath,
      [join(__dirname, "prod/presign.mjs"), "api-prod-church-storage-bucket-test", prefix],
      {
        env: { AWS_ACCESS_KEY_ID: "EXAMPLE", AWS_SECRET_ACCESS_KEY: "EXAMPLE" },
        encoding: "utf8",
      },
    ),
  );
  assert.deepEqual(Object.keys(urls), ["app.tgz", "source.sqlite", "receipt.json", "result"]);
  for (const [name, raw] of Object.entries(urls)) {
    const url = new URL(raw);
    assert.equal(url.pathname, "/" + prefix + "/" + name);
    assert.equal(url.searchParams.get("X-Amz-Expires"), "1800");
    if (name !== "app.tgz")
      assert.match(url.searchParams.get("X-Amz-SignedHeaders"), /if-none-match.*x-amz-server-side-encryption/);
  }
});

test("staging waits for EC2 startup before shutdown", () => {
  const script = readFileSync(join(__dirname, "prod/stage.sh"), "utf8");
  assert.match(
    script,
    /\[\[ \$AUDIT_ONLY == false \]\] \|\| [^\n]*exit 1;[\s\S]+create-stack[\s\S]+\[\[ \$AUDIT_ONLY == false \]\] \|\| [^\n]*exit 1;[\s\S]+run-instances/,
  );
  assert.match(script, /wait instance-exists[\s\S]+wait instance-running[\s\S]+wait instance-stopped/);
});

test("worker provisioning and offline rehearsal all use the checked-in tenant schema", () => {
  const project = join(__dirname, "../..");
  const file = "tools/shared-trial/tenants-v1.json";
  const layout = require("./lifecycle.cjs").configuredLayout(join(project, file));
  assert.equal(layout.length, 134);
  for (const script of ["stage.sh", "registrations/worker.sh", "pilot/worker.sh", "ironwood/worker.sh"]) {
    const source = readFileSync(join(__dirname, "prod", script), "utf8");
    assert.ok(source.includes('cp ' + file + ' "$dir/layout.json"'), script);
    assert.doesNotMatch(source, /connectionString|mirror\.json|synthetic-layout\.json/);
    if (script.endsWith("worker.sh")) {
      assert.ok(source.includes("node deploy/sqlite/worker-auth.mjs"), script);
      assert.ok(source.includes('cp "$base/relay.cjs"'), script);
    }
  }
});
