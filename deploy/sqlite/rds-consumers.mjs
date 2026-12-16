// Manual retirement review. No database sessions, log reads, secret-store reads,
// DNS lookups or changes. Only fixed labels and aggregate counts leave memory.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { GetFunctionConfigurationCommand, LambdaClient, paginateListAliases, paginateListVersionsByFunction } from "@aws-sdk/client-lambda";

const account = "428019619026";
const region = "us-east-2";
const instances = { production: "lcdprod2-instance-1", demo: "lcs-demo" };
const stacks = ["api-Prod", "api-demo", "ask-api-Prod", "ask-api-Demo", "ask-api-Staging", "lessons-api-Prod"];
const minute = 60000;

let phase = "workflow scope";
function read(service, operation, ...args) {
  phase = service + " " + operation;
  const data = execFileSync("aws", [service, operation, ...args, "--region", region, "--output", "json", "--no-cli-pager"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 ** 2 });
  return JSON.parse(data);
}

// Do not pass hostnames, group IDs, instance identifiers or raw time series to output.
export function activity(points, end) {
  const observations = new Map();
  const positive = new Set();
  let peak = null;
  for (const [stamp, n] of points) {
    const t = Date.parse(stamp);
    if (!(t >= end - 1440 * minute && t < end && t % minute === 0)) continue;
    const usable = Number.isFinite(n) && n >= 0;
    observations.set(t, observations.has(t) || !usable ? null : n);
    if (usable) {
      if (n > 0) positive.add(t);
      peak = Math.max(peak ?? 0, n);
    }
  }
  const valid = [...observations].filter(([, n]) => n !== null);
  return {
    missingOrAmbiguousMinutes: 1440 - valid.length,
    peak,
    positiveMinutes: positive.size,
    lastPositiveUtc: positive.size ? new Date(Math.max(...positive)).toISOString() : null,
  };
}

function metric(aws, end, name, dimension, id, stat) {
  const points = aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/RDS", "--metric-name", name,
    "--dimensions", "Name=" + dimension + ",Value=" + id, "--start-time", new Date(end - 1440 * minute).toISOString(),
    "--end-time", new Date(end).toISOString(), "--period", "60", "--statistics", stat, "--query", "Datapoints[].[Timestamp," + stat + "]");
  return activity(points, end);
}

function groupSources(aws, groups, port) {
  if (!groups?.length || !Number.isInteger(port)) throw Error("Missing database network metadata");
  const rules = aws("ec2", "describe-security-groups", "--group-ids", ...groups, "--query",
    "SecurityGroups[].IpPermissions[].{protocol:IpProtocol,low:FromPort,high:ToPort,sources:UserIdGroupPairs[].GroupId}");
  return new Set(rules.filter(r => r.protocol === "-1" ||
    (["tcp", "6"].includes(r.protocol) && r.low <= port && r.high >= port)).flatMap(r => r.sources));
}

function targets(aws, label, proxies, end) {
  const id = instances[label];
  const db = aws("rds", "describe-db-instances", "--db-instance-identifier", id, "--query",
    "DBInstances[0].{arn:DBInstanceArn,resource:DbiResourceId,engine:Engine,host:Endpoint.Address,port:Endpoint.Port," +
    "cluster:DBClusterIdentifier,vpc:DBSubnetGroup.VpcId,groups:VpcSecurityGroups[].VpcSecurityGroupId}");
  if (db.arn !== "arn:aws:rds:" + region + ":" + account + ":db:" + id || !db.host || !db.vpc ||
      (label === "production" ? db.engine !== "aurora-mysql" || !db.cluster : db.engine !== "mysql" || db.cluster))
    throw Error("Review RDS scope");
  const direct = groupSources(aws, db.groups, db.port);
  const endpoints = new Map([[db.host.toLowerCase(), "instance"]]);
  const resources = new Set([id, db.resource, db.arn].filter(Boolean));
  const stats = {
    DatabaseConnections: metric(aws, end, "DatabaseConnections", "DBInstanceIdentifier", id, "Maximum"),
    clusterMembers: 0, clusterEndpoints: 0, proxies: [],
  };
  if (db.cluster) {
    const cluster = aws("rds", "describe-db-clusters", "--db-cluster-identifier", db.cluster, "--query",
      "DBClusters[0].{arn:DBClusterArn,resource:DbClusterResourceId,members:DBClusterMembers[].DBInstanceIdentifier," +
      "writer:Endpoint,reader:ReaderEndpoint,custom:CustomEndpoints}");
    if (!cluster.members.includes(id) || !cluster.writer || !cluster.reader) throw Error("Review Aurora membership");
    stats.clusterMembers = cluster.members.length;
    for (const key of [db.cluster, cluster.resource, cluster.arn]) if (key) resources.add(key);
    for (const host of [cluster.writer, cluster.reader, ...(cluster.custom || [])]) endpoints.set(host.toLowerCase(), "cluster");
    stats.clusterEndpoints = endpoints.size - 1;
  } else stats.ConnectionAttempts = metric(aws, end, "ConnectionAttempts", "DBInstanceIdentifier", id, "Maximum");

  const viaProxy = new Set();
  for (const proxy of proxies.filter(p => p.vpc === db.vpc)) {
    const rows = aws("rds", "describe-db-proxy-targets", "--db-proxy-name", proxy.name,
      "--query", "Targets[].{id:RdsResourceId,cluster:TrackedClusterId,arn:TargetArn,host:Endpoint}");
    if (!rows.some(t => resources.has(t.id) || resources.has(t.cluster) || resources.has(t.arn) ||
      endpoints.has(t.host?.toLowerCase()))) continue;
    const extra = aws("rds", "describe-db-proxy-endpoints", "--db-proxy-name", proxy.name, "--query",
      "DBProxyEndpoints[].{host:Endpoint,groups:VpcSecurityGroupIds}");
    const hosts = new Set();
    for (const item of [proxy, ...extra]) {
      const host = item.host.toLowerCase();
      if (hosts.has(host)) continue;
      hosts.add(host);
      endpoints.set(host, "proxy");
      for (const source of groupSources(aws, item.groups, db.port)) viaProxy.add(source);
    }
    const summary = { endpoints: hosts.size };
    for (const name of ["ClientConnections", "DatabaseConnections", "DatabaseConnectionsCurrentlyBorrowed", "QueryRequests"])
      summary[name] = metric(aws, end, name, "ProxyName", proxy.name, "Sum");
    stats.proxies.push(summary);
  }
  return { stats, endpoints, direct, viaProxy };
}

function counters() {
  return { configurations: 0, unreadable: 0, mysqlUrl: 0, connectionSetting: 0,
    ...Object.fromEntries(Object.keys(instances).map(k => [k, { instance: 0, cluster: 0, proxy: 0, directGroup: 0, proxyGroup: 0 }])) };
}

// Count each kind of reference at most once per version. A security group
// association does not prove a working route, credentials or actual usage.
export function tally(counts, cfg, inventory) {
  counts.configurations++;
  const variables = cfg.Environment?.Variables;
  if (!variables || cfg.Environment.Error) counts.unreadable++;
  const values = Object.values(variables || {}).map(v => v.toLowerCase().replaceAll("\\/", "/"));
  if (values.some(v => /(?:mysql2?|mysql\+\w+|mariadb):\/\//.test(v))) counts.mysqlUrl++;
  if (Object.keys(variables || {}).some(k => /(?:^|_)connection_string$|^(?:mysql|rds)_host$/i.test(k)) ||
      values.some(v => /\/[a-z0-9_-]*connectionstring$/.test(v))) counts.connectionSetting++;
  const groups = cfg.VpcConfig?.SecurityGroupIds || [];
  for (const [key, db] of Object.entries(inventory)) {
    const hits = new Set();
    for (const [host, kind] of db.endpoints) if (values.some(v => v.includes(host))) hits.add(kind);
    for (const kind of hits) counts[key][kind]++;
    if (groups.some(g => db.direct.has(g))) counts[key].directGroup++;
    if (groups.some(g => db.viaProxy.has(g))) counts[key].proxyGroup++;
  }
}

async function scan(client, name, inventory, counts, current) {
  phase = "project Lambda configurations";
  const input = { FunctionName: name };
  tally(current ? counts.latest : counts.additional, await client.send(new GetFunctionConfigurationCommand(input)), inventory);
  const routed = new Set();
  for await (const page of paginateListAliases({ client }, input)) {
    for (const alias of page.Aliases || []) {
      routed.add(alias.FunctionVersion);
      for (const [v, weight] of Object.entries(alias.RoutingConfig?.AdditionalVersionWeights || {})) if (weight > 0) routed.add(v);
    }
  }
  for await (const page of paginateListVersionsByFunction({ client }, { FunctionName: name })) {
    for (const cfg of page.Versions || []) {
      if (cfg.Version !== "$LATEST") tally(routed.delete(cfg.Version) ? counts.alias : counts.otherPublished, cfg, inventory);
    }
  }
  if (routed.size) throw Error("Lambda version inventory changed");
}

export async function inspect(aws, client, now = Date.now()) {
  const end = Math.floor(now / minute) * minute;
  const proxies = aws("rds", "describe-db-proxies", "--query",
    "DBProxies[?EngineFamily=='MYSQL'].{name:DBProxyName,vpc:VpcId,host:Endpoint,groups:VpcSecurityGroupIds}");
  const inventory = {};
  const output = { windowEndExclusiveUtc: new Date(end).toISOString(), applications: {} };
  for (const label of Object.keys(instances)) {
    inventory[label] = targets(aws, label, proxies, end);
    output[label] = inventory[label].stats;
  }
  // Project names only at the CLI boundary. Lambda environment values stay
  // inside the SDK page for explicitly scoped functions.
  const filter = stacks.map(s => "starts_with(FunctionName, '" + s + "-')").join(" || ");
  const names = aws("lambda", "list-functions", "--query", "Functions[?" + filter + "].FunctionName");
  for (const stack of stacks) {
    const live = aws("cloudformation", "list-stack-resources", "--stack-name", stack, "--query",
      "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function' && ResourceStatus!='DELETE_COMPLETE'].PhysicalResourceId");
    const allowed = n => n.startsWith(stack + "-") && /^[a-zA-Z0-9_-]+$/.test(n);
    if (!live.length || !live.every(allowed)) throw Error("Review function scope");
    const summary = { latest: counters(), additional: counters(), alias: counters(), otherPublished: counters() };
    const functions = new Set([...live, ...names.filter(allowed)]);
    output.applications[stack] = summary;
    for (const name of functions) await scan(client, name, inventory, summary, live.includes(name));
  }
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = new LambdaClient({ region });
  try {
    const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, AWS_REGION, STAGE, OPERATION } = process.env;
    if (GITHUB_ACTIONS !== "true" || GITHUB_REPOSITORY !== "ChurchApps/Api" || GITHUB_REF !== "refs/heads/main" ||
      AWS_REGION !== region || STAGE !== "Prod" || OPERATION !== "rds-consumers" ||
      read("sts", "get-caller-identity", "--query", "Account") !== account) throw Error();
    const { applications, ...resources } = await inspect(read, client);
    console.log("RDS metadata, 1440 one-minute intervals", JSON.stringify(resources));
    for (const [stack, groups] of Object.entries(applications)) {
      for (const [bucket, counts] of Object.entries(groups)) {
        if (counts.configurations) console.log(stack, bucket, JSON.stringify(counts));
      }
    }
    console.log("Configuration references and group associations identify candidates only. Missing data is inconclusive.");
  } catch {
    // CLI and SDK errors may include resource names, endpoints or configuration.
    console.error("RDS client metadata incomplete during", phase + ". Check scope, resource membership and read permissions.");
    process.exitCode = 1;
  } finally { client.destroy(); }
}
