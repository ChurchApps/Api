// A successful worker rollout has its own receipt. Application-only, plan and
// rollback runs cannot mark an uninstalled migration as deployed.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { privateFiles, requireSafe as guard, signingAws as aws } from "./signing.mjs";

// Last verified installations before Lambda pruning was restricted to its
// own artifacts. A missing receipt must still catch every later worker change.
export const baseline = {
  demo: "d508153b9349a9fdd0dcb9f0a11c250f13cfddf8", // run 49925538300
  Prod: "50e6ff8f910a3d498ba151e6bb549c5fa13920c7", // run 49929013325
};
const church = ["store", "lifecycle", "archive", "s3-backup", "automatic", "ironwood", "control"]
  .map(name => "deploy/church-store/" + name + ".cjs");
const revision = /^[a-f0-9]{40}$/;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
export function plan(previous, current, directory, run = git, stage = "Prod") {
  guard(revision.test(previous) && revision.test(current), "Unknown worker receipt");
  run("merge-base", "--is-ancestor", previous, current);
  const changed = paths => Boolean(run("diff", "--name-only", previous, current, "--", ...paths));
  guard(Array.isArray(directory) && directory.includes("tools/shared-trial/schema.mjs") &&
    directory.every(path => /^[A-Za-z0-9_./-]+$/.test(path) && !path.includes("..")), "Unexpected directory manifest");
  // Exercise changes to private upgrade tooling on demo even if the version
  // in Git was already newer than a previous demo image. Production only
  // receives actual directory package changes.
  const installation = stage === "demo"
    ? ["install.sh", "update.sh", "preflight.mjs", "sources.json"].map(file => "deploy/directory-upgrade/" + file)
    : [];
  return { church: changed(church), directory: changed([...directory, ...installation]) };
}

export function verifyDemo(runs, sha) {
  guard(runs.some(run => run.head_sha === sha && run.head_branch === "main" && run.event === "push"
    && run.conclusion === "success" && run.head_repository?.full_name === "ChurchApps/Api"),
  "A successful Deploy Demo run on this exact main commit is required before production worker updates");
}

// Ask for one raw page. The CLI paginator omits KeyCount and IsTruncated
// when it combines pages, including when a deployment has no prior receipt.
export function receipt(listing, key) {
  const items = listing.Contents ?? [];
  guard(listing.IsTruncated === false && Array.isArray(items) && items.length <= 1 &&
    listing.KeyCount === items.length, "Unknown worker receipt inventory");
  if (!items.length) return;
  guard(items[0].Key === key && items[0].Size === 40 && !!items[0].ETag, "Unknown worker receipt object");
  return items[0].ETag;
}

function main(action) {
  const { STAGE: stage, GITHUB_SHA: current, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_ACTIONS, GITHUB_OUTPUT } = process.env;
  guard(["demo", "Prod"].includes(stage) && ["plan", "record", "verify"].includes(action) && GITHUB_ACTIONS === "true"
    && GITHUB_REPOSITORY === "ChurchApps/Api" && GITHUB_REF === "refs/heads/main" && git("rev-parse", "HEAD") === current
    && aws("sts", "get-caller-identity").Account === "428019619026", "Invalid worker delivery scope");
  const bucket = aws("cloudformation", "describe-stack-resource", "--stack-name", "api-" + stage,
    "--logical-resource-id", "ServerlessDeploymentBucket").StackResourceDetail.PhysicalResourceId;
  const key = "cfn/api/" + stage + "/storage/worker-commit.txt";
  const dest = ["--bucket", bucket, "--key", key];
  const listing = aws("s3api", "list-objects-v2", "--bucket", bucket, "--prefix", key, "--no-paginate", "--max-keys", "2");
  const etag = receipt(listing, key);
  const previous = !etag ? baseline[stage] : privateFiles(file => {
    const path = file("receipt");
    aws("s3api", "get-object", ...dest, "--if-match", etag, path);
    return readFileSync(path, "utf8");
  });
  if (action === "verify") {
    guard(etag && revision.test(previous), "Missing worker receipt after application deployment");
    console.log("Verified retained worker delivery", previous);
    return;
  }
  const changes = plan(previous, current, JSON.parse(readFileSync("deploy/directory-upgrade/sources.json")), git, stage);
  // Recreate missing metadata even when both deployed runtimes are current.
  const needed = !etag || changes.church || changes.directory;
  console.log("Worker changes", changes);
  if (action === "plan") {
    if (needed && stage === "Prod") {
      const url = "repos/ChurchApps/Api/actions/workflows/deploy-demo.yml/runs?event=push&head_sha=" + current;
      const response = JSON.parse(execFileSync("gh", ["api", url], { encoding: "utf8", stdio: "pipe" }));
      verifyDemo(response.workflow_runs, current);
    }
    for (const [key, value] of Object.entries({ ...changes, needed, previous })) appendFileSync(GITHUB_OUTPUT, key + "=" + value + "\n");
  } else {
    guard(needed && previous === process.env.PREVIOUS, "Changed worker baseline during release");
    privateFiles(file => aws("s3api", "put-object", ...dest, "--body", file("receipt", current),
      "--server-side-encryption", "AES256", ...(etag ? ["--if-match", etag] : ["--if-none-match", "*"])));
    console.log("Recorded verified worker delivery", current);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]);
