// Read the pinned relay certificates only. No worker requests, key files or issuance.
import { X509Certificate } from "node:crypto";
import { pathToFileURL } from "node:url";
import { allowedSlots, kinds, requireSafe, runtimeStack, signingAws } from "./signing.mjs";

const day = 86_400_000;
const historical = ["directory", "church-pilot:1", "ironwood-store:1",
  ...["1", "2", "3", "4", "lifecycle"].map(v => "church-store:" + v)];

export function auditCertificates(stage, { aws = signingAws, now = Date.now(), log = console.log, demoPrivacy = false } = {}) {
  requireSafe(stage === "demo" || (stage === "Prod" && !demoPrivacy), "Unknown certificate audit target");
  const demo = ["api-demo-church-store"];
  if (!demoPrivacy || process.env.DEMO_DIRECTORY_ACTIVE === "1") demo.push("api-demo-directory");
  const targets = stage === "demo" ? demo
    : allowedSlots(aws("cloudformation", "describe-stacks", "--stack-name", runtimeStack).Stacks[0])
      .flatMap(slot => slot === "legacy" ? historical.map(k => "api-Prod-" + k) : kinds.map(k => "api-Prod-signed-" + slot + "-" + k));
  let failures = 0;
  for (const fn of targets) {
    const field = stage === "demo" || fn.endsWith("-directory") ? "WORKER_TLS" : "TLS";
    let pair;
    try {
      // TLS is a JSON string containing a private key too. Never print it,
      // parser errors, certificates, subjects or issuer details.
      pair = JSON.parse(aws("lambda", "get-function-configuration", "--function-name", fn, "--query", "Environment.Variables." + field));
    } catch {
      log("::error::" + fn + " could not read relay mTLS configuration");
      failures++;
      continue;
    }
    for (const side of ["client", "server"]) {
      const label = fn + " " + side;
      let start, end;
      try {
        const cert = new X509Certificate(pair[side]);
        start = cert.validFromDate;
        end = cert.validToDate;
        if (!(end > start)) throw Error();
      } catch {
        log("::error::" + label + " certificate is missing or malformed");
        failures++;
        continue;
      }
      const days = Math.floor((end - now) / day);
      const summary = label + " certificate expires " + end.toISOString() + " (" + days + " full days remaining)";
      if (now < start || now >= end) {
        log("::error::" + label + (now < start ? " certificate is not yet valid" : " certificate expired " + end.toISOString()));
        failures++;
      } else if (demoPrivacy && fn === "api-demo-church-store" && end - now <= 30 * day) {
        // Preserve the existing demo worker rollout guard.
        log("::error::" + summary + ". Rotate demo church certificates before continuing.");
        failures++;
      } else if (end - now <= 45 * day) log("::warning::" + summary + ". Schedule coordinated mTLS rotation.");
      else log(summary);
    }
  }
  requireSafe(!failures, "Review relay mTLS certificate failures");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, AWS_REGION, STAGE } = process.env;
  requireSafe(GITHUB_ACTIONS === "true" && GITHUB_REPOSITORY === "ChurchApps/Api" && GITHUB_REF === "refs/heads/main"
    && AWS_REGION === "us-east-2" && signingAws("sts", "get-caller-identity").Account === "428019619026",
  "Use the guarded SQLite audit workflow");
  auditCertificates(STAGE, { demoPrivacy: process.argv[2] === "--demo-privacy" });
}
