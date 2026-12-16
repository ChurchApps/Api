import assert from "node:assert/strict";
import { test } from "node:test";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { activity, errorLabel, inspect } from "./rds-consumers.mjs";

const now = Date.UTC(2026, 11, 16, 19, 0);
const stamp = minutes => new Date(now - minutes * 60000).toISOString();
const hidden = "SENSITIVE-FIXTURE";
const config = (url, group, version) => ({
  Version: version,
  Environment: { Variables: { FIXTURE: url, OTHER: hidden } },
  VpcConfig: { SecurityGroupIds: [group] },
});

function metadata(...args) {
  const flag = key => args[args.indexOf(key) + 1];
  const id = flag("--db-instance-identifier");
  const production = id === "lcdprod2-instance-1";
  const query = flag("--query");
  assert.doesNotMatch(query, /MasterUsername|SecretArn|IpRanges|Environment|Input/);
  switch (args[1]) {
    case "describe-db-instances":
      assert.ok(production || id === "lcs-demo");
      return { arn: "arn:aws:rds:us-east-2:428019619026:db:" + id, engine: production ? "aurora-mysql" : "mysql",
        host: (production ? "direct" : "demo") + ".invalid", port: 3306, groups: ["db-group"],
        vpc: production ? "prod-vpc" : "demo-vpc", cluster: production ? "prod-cluster" : null };
    case "describe-db-clusters":
      assert.equal(flag("--db-cluster-identifier"), "prod-cluster");
      return { members: ["lcdprod2-instance-1"], writer: "writer.invalid", reader: "reader.invalid", custom: ["custom.invalid"] };
    case "describe-db-proxies":
      return [{ name: "eligible", vpc: "prod-vpc", host: "proxy.invalid", groups: ["proxy-group"] },
        { name: "unrelated", vpc: "prod-vpc" }, { name: "outside", vpc: "another-vpc" }];
    case "describe-db-proxy-targets":
      assert.notEqual(flag("--db-proxy-name"), "outside");
      return [{ cluster: flag("--db-proxy-name") === "eligible" ? "prod-cluster" : "other-cluster" }];
    case "describe-db-proxy-endpoints":
      assert.equal(flag("--db-proxy-name"), "eligible");
      return [{ host: "custom-proxy.invalid", groups: ["other-proxy-group"] }];
    case "describe-security-groups":
      return [{ protocol: "tcp", low: 3306, high: 3306, sources: [flag("--group-ids") + "-client"] },
        { protocol: "tcp", low: 443, high: 443, sources: ["wrong-port"] }];
    case "get-metric-statistics": {
      const proxy = flag("--dimensions") === "Name=ProxyName,Value=eligible";
      assert.equal(flag("--namespace"), "AWS/RDS");
      assert.equal(flag("--period"), "60");
      assert.equal(flag("--start-time"), stamp(1440));
      assert.equal(flag("--end-time"), stamp(0));
      assert.equal(flag("--statistics"), proxy ? "Sum" : "Maximum");
      return flag("--metric-name") === "QueryRequests" ? [] : [[stamp(1), 0], [stamp(2), 2]];
    }
    case "list-functions":
      assert.ok(query.includes("starts_with(FunctionName,") && query.endsWith(".FunctionName"));
      return ["unrelated-function", "api-Prod-helper", "api-Prod-web"];
    case "list-stack-resources":
      return [flag("--stack-name") + "-web"];
    default: throw Error("Unexpected metadata operation");
  }
}

function lambdaFixture() {
  const client = new LambdaClient({ region: "us-east-2" });
  client.send = async command => {
    const { FunctionName, Marker } = command.input;
    assert.notEqual(FunctionName, "unrelated-function");
    switch (command.constructor.name) {
      case "GetFunctionConfigurationCommand":
        if (FunctionName === "api-Prod-helper") return config("reader.invalid", "wrong-port");
        if (FunctionName === "api-Prod-web") return config("MySQL://fixture@DIRECT.invalid:3306", "db-group-client");
        if (FunctionName === "ask-api-Demo-web") return config("DEMO.INVALID", "wrong-port");
        if (FunctionName === "lessons-api-Prod-web") return config("CUSTOM-PROXY.INVALID", "other-proxy-group-client");
        return config("no matching configuration", "wrong-port");
      case "ListAliasesCommand":
        return { Aliases: [{ FunctionVersion: "1", RoutingConfig: { AdditionalVersionWeights: { 2: 0.1 } } }] };
      case "ListVersionsByFunctionCommand":
        if (!Marker) return { Versions: [config("ignore.invalid", "other", "$LATEST"),
          config("jdbc:MYSQL://CUSTOM.invalid", "wrong-port", "1")], NextMarker: "next" };
        assert.equal(Marker, "next");
        return { Versions: [config("WRITER.INVALID", "wrong-port", "2"),
          config("/prod/membershipConnectionString", "other", "3"), { Version: "4", Environment: { Error: { Message: hidden } } }] };
      default: throw Error("Unexpected Lambda operation");
    }
  };
  return client;
}

test("only scoped metadata is read and latest, weighted aliases, retained versions and additional helpers stay separate", async () => {
  const result = await inspect(metadata, lambdaFixture(), now);
  const owners = result.applications;
  assert.equal(Object.keys(owners).length, 6);
  const prod = owners["api-Prod"];
  assert.equal(prod.latest.configurations, 1);
  assert.equal(prod.latest.mysqlUrl, 1);
  assert.equal(prod.latest.production.instance, 1);
  assert.equal(prod.latest.production.directGroup, 1);
  assert.equal(prod.additional.production.cluster, 1);
  assert.equal(prod.additional.production.directGroup, 0);
  assert.equal(prod.alias.configurations, 4);
  assert.equal(prod.alias.production.cluster, 4);
  assert.equal(prod.alias.mysqlUrl, 2);
  assert.equal(prod.otherPublished.connectionSetting, 2);
  assert.equal(prod.otherPublished.unreadable, 2);
  assert.equal(owners["ask-api-Demo"].latest.demo.instance, 1);
  assert.equal(owners["lessons-api-Prod"].latest.production.proxy, 1);
  assert.equal(owners["lessons-api-Prod"].latest.production.proxyGroup, 1);
  assert.equal(result.production.clusterEndpoints, 3);
  assert.equal(result.production.proxies.length, 1);
  const proxy = result.production.proxies[0];
  assert.equal(proxy.endpoints, 2);
  assert.equal(proxy.ClientConnections.positiveMinutes, 1);
  assert.equal(proxy.DatabaseConnectionsCurrentlyBorrowed.lastPositiveUtc, stamp(2));
  assert.equal(proxy.QueryRequests.peak, null);
  assert.equal(proxy.QueryRequests.missingOrAmbiguousMinutes, 1440);
  assert.equal(result.demo.ConnectionAttempts.peak, 2);
  assert.equal(result.production.ConnectionAttempts.peak, 2);
  assert.doesNotMatch(JSON.stringify(result), /SENSITIVE|\.invalid|3306|db-group|proxy-group|prod-cluster|membershipConnectionString|fixture|helper|-web|eligible/i);
});

test("missing or duplicated minutes cannot hide positive activity", () => {
  assert.deepEqual(activity([[stamp(2), 4], [stamp(2), 0], [stamp(1), NaN], [stamp(3), 0], [stamp(0), 7],
    [stamp(1441), 7], ["invalid", 99]], now),
  { positiveMinutes: 1, peak: 4, lastPositiveUtc: stamp(2), missingOrAmbiguousMinutes: 1439 });
});

test("unexpected ownership or cluster membership blocks the report", async () => {
  for (const [operation, override] of [
    ["describe-db-instances", { arn: "wrong" }],
    ["describe-db-clusters", { members: [] }],
    ["list-stack-resources", ["unrelated-function"]],
  ]) {
    await assert.rejects(inspect((...args) => args[1] === operation ? override : metadata(...args), lambdaFixture(), now), /Review/);
  }
});

// Only the scripted metadata responses vary. No credentials or service endpoints.
function scenario(change) {
  const client = lambdaFixture();
  const original = client.send;
  client.send = async command => {
    const page = await original(command);
    if (page.Versions) page.Versions = page.Versions.filter(v => !v.Environment.Error);
    if (command.input.FunctionName === "api-Prod-web") return change(command, page);
    return page;
  };
  return client;
}
const failure = name => Object.assign(Error(hidden), { name, $metadata: { requestId: hidden } });

test("throttling retries only the affected page without duplicated counts", async () => {
  const waits = [];
  let calls = 0;
  const client = scenario((command, page) => {
    if (command.input.Marker && ++calls <= 2) throw failure("TooManyRequestsException");
    return page;
  });
  const result = await inspect(metadata, client, now, ms => waits.push(ms));
  assert.equal(result.complete, true);
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[1] > waits[0]);
  assert.equal(result.applications["api-Prod"].alias.configurations, 4);
  assert.equal(result.warnings["api-Prod stack published versions recovered throttle"], 1);
});

test("exhausted throttling preserves earlier pages, other stacks and resource summaries", async () => {
  let retries = 0;
  const client = scenario((command, page) => {
    if (command.input.Marker) throw failure("ThrottlingException");
    if (command.input.Qualifier) throw failure("ResourceNotFoundException");
    return page;
  });
  const result = await inspect(metadata, client, now, () => retries++);
  assert.equal(retries, 4);
  assert.equal(result.complete, false);
  assert.equal(result.production.proxies.length, 1);
  assert.equal(result.applications["api-Prod"].alias.configurations, 3);
  assert.equal(result.applications["lessons-api-Prod"].latest.configurations, 1);
  assert.equal(result.warnings["api-Prod stack published versions throttled"], 1);
  assert.equal(result.warnings["api-Prod stack alias target absent"], 1);
  assert.doesNotMatch(JSON.stringify(result), /SENSITIVE|\.invalid|fixture|api-Prod-web/i);
});

test("alias gaps are separate from unrelated published versions, recovered targets clear the gap", async () => {
  const client = scenario((command, page) => {
    if (command.input.Qualifier === "5") return config("reader.invalid", "wrong-port", "5");
    if (page.Aliases) page.Aliases.push({ FunctionVersion: "5" });
    return page;
  });
  const result = await inspect(metadata, client, now);
  assert.equal(result.complete, true);
  assert.equal(result.applications["api-Prod"].alias.configurations, 5);
  assert.equal(result.warnings["api-Prod stack alias target recovered separately"], 1);
});

test("denied alias lookup, malformed settings and missing latest values keep partial counts with fixed labels", async () => {
  const client = scenario((command, page) => {
    if (page.Aliases) throw failure("AccessDeniedException");
    if (page.Versions) return page;
    throw failure(hidden);
  });
  const result = await inspect(metadata, client, now);
  assert.equal(result.complete, false);
  assert.equal(result.warnings["api-Prod stack aliases denied"], 1);
  assert.equal(result.warnings["api-Prod stack latest unknown"], 1);
  assert.equal(result.applications["api-Prod"].routingUnknown.configurations, 3);
  assert.doesNotMatch(JSON.stringify(result), /SENSITIVE/);
  assert.equal(errorLabel({ stderr: "An error occurred (ValidationException) " + hidden }), "invalid request");
  const missing = await inspect(metadata, scenario((_, page) => page.Environment ? config(null, "other") : page), now);
  assert.equal(missing.complete, false);
  assert.equal(missing.applications["api-Prod"].latest.unreadable, 1);
});
