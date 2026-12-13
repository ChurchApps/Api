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
  const workflow = readFileSync(join(__dirname, "../../.github/workflows/stage-prod-storage.yml"), "utf8");
  assert.match(workflow, /^on:\n  workflow_dispatch:\n    inputs:/m);
  assert.match(workflow, /refs\/heads\/main/);
  assert.doesNotMatch(workflow, /deploy\.mjs|registry\.mjs|STAGING_AWS|allow_changes/);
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

test("synthetic layout is built on loopback before AWS credentials without live parameters", () => {
  const workflow = readFileSync(join(__dirname, "../../.github/workflows/stage-prod-storage.yml"), "utf8");
  const source = readFileSync(join(__dirname, "prod/metadata.ts"), "utf8");
  assert.match(workflow, /127\.0\.0\.1:13306:3306/);
  assert.match(workflow, /127\.0\.0\.1:13306\/\${module\}_sqvalprodprep/);
  assert.match(workflow, /initdb\.ts --schema-only[\s\S]+metadata\.ts[\s\S]+configure-aws-credentials/);
  assert.doesNotMatch(source, /get-parameter|get-function-configuration|execFile/);
  assert.match(source, /127\.0\.0\.1:13306/);
});

test("staging defaults to audit and waits for EC2 startup before shutdown", () => {
  const workflow = readFileSync(join(__dirname, "../../.github/workflows/stage-prod-storage.yml"), "utf8");
  const script = readFileSync(join(__dirname, "prod/stage.sh"), "utf8");
  assert.match(workflow, /audit_only:[\s\S]+default: true/);
  assert.match(workflow, /AUDIT_ONLY: \$\{\{ inputs.audit_only .*\}\}/);
  assert.match(
    script,
    /\[\[ \$AUDIT_ONLY == false \]\] \|\| [^\n]*exit 1;[\s\S]+create-stack[\s\S]+\[\[ \$AUDIT_ONLY == false \]\] \|\| [^\n]*exit 1;[\s\S]+run-instances/,
  );
  assert.match(script, /wait instance-exists[\s\S]+wait instance-running[\s\S]+wait instance-stopped/);
});

test("the temporary metadata reader accepts only its bound input and detects schema drift", () => {
  const run = `
    const assert = require("node:assert/strict");
    const {compare,handler}=require("./deploy/church-store/prod/compare.cjs");
    const c={name:"id",pk:1,required:1,kind:"char",def:null};
    const spec=[{name:"people",columns:[c],indexes:[]}];
    const table=[{...c,tbl:"people",engine:"InnoDB"}];
    assert.deepEqual(compare("membership",spec,table,[]),[]);
    for (const field of ["pk","required","kind","def","engine","generatedValue"]) {
      const value=["pk","required"].includes(field)?0:"changed";
      assert.equal(compare("membership",spec,[{...table[0],[field]:value}],[]).length,1);
    }
    assert.equal(compare("membership",spec,table,[{tbl:"people",cols:"id",isUnique:1}]).length,1);
    assert.equal(compare("membership",spec,[],[]).length,1);
    process.env.EXPIRES=String(Date.now()+10000);
    process.env.CHALLENGE="wrong";
    handler("{}").then(r=>assert.equal(r.phase,"challenge"));
  `;
  execFileSync(process.execPath, ["--import", "tsx", "-e", run], { cwd: join(__dirname, "../..") });
  const source = readFileSync(join(__dirname, "prod/compare.cjs"), "utf8");
  assert.match(source, /START TRANSACTION READ ONLY/);
  assert.doesNotMatch(source, /\b(?:update|delete|insert|alter|drop|truncate)\s+/i);
  assert.match(source, /verifyIdentity: true/);
});

test("canary projection never silently omits an unknown tenant table or a missing active table", () => {
  const { project } = require("./prod/projection.cjs");
  const active = { module: "membership", name: "notes" };
  const old = { module: "doing", name: "notes" };
  assert.deepEqual(project([old, active], [active]), [active]);
  assert.throws(() => project([old], [active]));
  assert.throws(() => project([active, { module: "giving", name: "unknownBackup" }], [active]));
});
test("an IAM caller without a fresh runner signature cannot use the canary", () => {
  const { generateKeyPairSync, sign } = require("node:crypto");
  const { authorize } = require("./prod/relay.cjs");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const now = Date.now();
  const env = {
    VERIFY_KEY: Buffer.from(publicKey.export({ type: "spki", format: "pem" })).toString("base64"),
    WORKER_IP: "10.95.0.15",
    EXPIRES: now + 50000,
  };
  function message(input) {
    const body = JSON.stringify({ until: now + 5000, worker: env.WORKER_IP, input });
    return { body, signature: sign(null, Buffer.from(body), privateKey).toString("base64") };
  }
  const valid = message({ op: "health" });
  assert.equal(authorize(valid, env, now).input.op, "health");
  assert.throws(() => authorize({ ...valid, body: valid.body + " " }, env, now));
  assert.throws(() => authorize(valid, env, now + 6000));
  assert.throws(() => authorize(valid, { ...env, WORKER_IP: "10.95.0.16" }, now));
  assert.throws(() => authorize(message({ op: "query", church: "CHU00000001" }), env, now));
});
