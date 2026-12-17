import assert from "node:assert/strict";
import { test } from "node:test";
import { staleArtifacts } from "../release-retention.mjs";
import { baseline, plan, verifyDemo, receipt } from "./worker-plan.mjs";

test("catch up skipped releases and ignore API-only changes", () => {
  const before = "a".repeat(40), after = "e".repeat(40);
  const directory = ["tools/shared-trial/schema.mjs"];
  const compare = file => plan(before, after, directory, (...args) => {
    assert.ok(args.includes(before) && args.includes(after));
    return args.includes(file) ? file : "";
  });
  for (const module of ["lifecycle", "automatic", "store", "s3-backup", "archive"]) {
    assert.deepEqual(compare("deploy/church-store/" + module + ".cjs"), { church: true, directory: false });
  }
  assert.deepEqual(compare(directory[0]), { church: false, directory: true });
  assert.deepEqual(compare("src/api.ts"), { church: false, directory: false });
  assert.throws(() => plan("BAD", after, directory));
  assert.throws(() => plan(before, after, directory, () => { throw Error("nonancestor"); }));
});

test("require demo success for this exact push from this repo", () => {
  const good = { head_branch: "main", head_sha: "a", event: "push", conclusion: "success", head_repository: { full_name: "ChurchApps/Api" } };
  verifyDemo([good], "a");
  assert.throws(() => verifyDemo([], "a"));
  for (const mismatch of [{ head_sha: "b" }, { conclusion: "failure" }, { event: "workflow_dispatch" }, { head_repository: null }])
    assert.throws(() => verifyDemo([{ ...good, ...mismatch }], "a"));
});

test("unpaginated empty, populated and ambiguous S3 receipt responses", () => {
  const item = { Key: "release", Size: 40, ETag: "token" };
  const one = { IsTruncated: false, KeyCount: 1, Contents: [item] };
  assert.equal(receipt({ IsTruncated: false, KeyCount: 0 }, "release"), undefined);
  assert.equal(receipt(one, "release"), "token");
  assert.throws(() => receipt({}, "release"));
  assert.throws(() => receipt({ ...one, IsTruncated: true }, "release"));
  assert.throws(() => receipt({ ...one, KeyCount: 0 }, "release"));
  assert.throws(() => receipt(one, "other"));
});

test("a changed installer exercises the live demo image without restarting a current production directory", () => {
  const change = (...args) => args.includes("deploy/directory-upgrade/install.sh") ? "changed" : "";
  const run = stage => plan("1".repeat(40),"2".repeat(40),["tools/shared-trial/schema.mjs"],change,stage);
  assert.deepEqual(run("demo"), { church: false, directory: true });
  assert.deepEqual(run("Prod"), { church: false, directory: false });
});

test("Lambda rollback cleanup leaves worker receipts intact across releases", () => {
  for (const stage of ["demo","Prod"]) {
    const prefix = "cfn/api/" + stage + "/";
    const hash = "f".repeat(64);
    const marker = prefix + "storage/worker-commit.txt";
    const keep = new Set([prefix + "api-" + hash + ".zip"]);
    const remove = [prefix + "dependencies-" + hash + ".zip", prefix + "templates/" + hash + ".json", prefix + "releases/old/release.json"];
    const keys = [...keep, ...remove, marker, prefix + "releases/new/release.json", prefix + "other", "unrelated/" + remove[0]];
    assert.deepEqual(staleArtifacts(keys, prefix, new Set(["new"]), keep), remove);
    assert.deepEqual(plan(baseline[stage], "f".repeat(40), ["tools/shared-trial/schema.mjs"], () => "", stage),
      { church: false, directory: false });
  }
});
