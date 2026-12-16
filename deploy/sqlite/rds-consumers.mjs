// Manual retirement review. No database sessions, log reads, secret-store reads,
// DNS lookups or changes. Only fixed labels and aggregate counts leave memory.
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { GetFunctionConfigurationCommand, LambdaClient, ListAliasesCommand, ListVersionsByFunctionCommand } from "@aws-sdk/client-lambda";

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

// Optional diagnostics only. The CLI pipes the two projected dimensions to
// this process. No dimension values, pagination tokens or errors leave it.
function auroraLoad(aws, db, end) {
  const start = Math.max(end - 60 * minute, Date.UTC(2026, 11, 16, 19));
  if (db.insights === false) return { status: "disabled" };
  if (db.insights !== true || !/^db-[A-Z0-9]{26}$/.test(db.resource) || start >= end)
    return { status: "unavailable" };
  const limit = 25;
  function summary(group, categories) {
    const dimension = group + ".name";
    const counts = { ...Object.fromEntries(Object.keys(categories).map(key => [key, 0])), other: 0, unknown: 0 };
    try {
      const page = aws("pi", "describe-dimension-keys", "--service-type", "RDS", "--identifier", db.resource,
        "--start-time", new Date(start).toISOString(), "--end-time", new Date(end).toISOString(),
        "--metric", "db.load.avg", "--period-in-seconds", "60",
        "--group-by", JSON.stringify({ Group: group, Dimensions: [dimension], Limit: limit }),
        "--max-results", String(limit), "--no-paginate", "--query",
        '{start:AlignedStartTime,end:AlignedEndTime,more:NextToken != `null`,keys:Keys[].{name:Dimensions."' + dimension + '",total:Total}}');
      if (Date.parse(page.start) !== start || Date.parse(page.end) !== end ||
          !Array.isArray(page.keys) || page.keys.length > limit || typeof page.more !== "boolean")
        return { available: false };
      let active = 0;
      for (const { name, total } of page.keys) {
        if (!Number.isFinite(total) || total < 0) return { available: false };
        if (total === 0) continue;
        active++;
        const kind = typeof name !== "string" || !name.trim() || /^(?:unknown|n\/a|none|null)$/i.test(name)
          ? "unknown" : Object.keys(categories).find(key => categories[key].includes(name)) || "other";
        counts[kind]++;
      }
      return { available: active > 0, possiblyTruncated: page.more || page.keys.length === limit, counts };
    } catch {
      return { available: false };
    }
  }
  return {
    users: summary("db.user", { system: ["rdsadmin", "mysql.session", "mysql.sys", "mysql.infoschema"] }),
    databases: summary("db", {
      system: ["mysql", "information_schema", "performance_schema", "sys"],
      api: ["membership", "attendance", "content", "giving", "messaging", "doing", "reporting", "commons"],
      lessons: ["lessons"],
    }),
  };
}

function targets(aws, label, proxies, end) {
  const id = instances[label];
  const db = aws("rds", "describe-db-instances", "--db-instance-identifier", id, "--query",
    "DBInstances[0].{arn:DBInstanceArn,resource:DbiResourceId,insights:PerformanceInsightsEnabled,engine:Engine,host:Endpoint.Address,port:Endpoint.Port," +
    "cluster:DBClusterIdentifier,vpc:DBSubnetGroup.VpcId,groups:VpcSecurityGroups[].VpcSecurityGroupId}");
  if (db.arn !== "arn:aws:rds:" + region + ":" + account + ":db:" + id || !db.host || !db.vpc ||
      (label === "production" ? db.engine !== "aurora-mysql" || !db.cluster : db.engine !== "mysql" || db.cluster))
    throw Error("Review RDS scope");
  const direct = groupSources(aws, db.groups, db.port);
  const endpoints = new Map([[db.host.toLowerCase(), "instance"]]);
  const resources = new Set([id, db.resource, db.arn].filter(Boolean));
  const stats = {
    DatabaseConnections: metric(aws, end, "DatabaseConnections", "DBInstanceIdentifier", id, "Maximum"),
    ConnectionAttempts: metric(aws, end, "ConnectionAttempts", "DBInstanceIdentifier", id, "Maximum"),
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
    stats.performanceInsights = auroraLoad(aws, db, end);
  }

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
  return { configurations: 0, unreadable: 0, noEnvironment: 0, mysqlUrl: 0, connectionSetting: 0,
    ...Object.fromEntries(Object.keys(instances).map(k => [k, { instance: 0, cluster: 0, proxy: 0, directGroup: 0, proxyGroup: 0 }])) };
}

// Count each kind of reference at most once per version. A security group
// association does not prove a working route, credentials or actual usage.
export function tally(counts, cfg, inventory) {
  counts.configurations++;
  const variables = cfg.Environment?.Variables;
  const raw = Object.values(variables || {});
  if (cfg.Environment?.Error || raw.some(v => typeof v !== "string")) counts.unreadable++;
  else if (!raw.length) counts.noEnvironment++;
  const values = raw.filter(v => typeof v === "string").map(v => v.toLowerCase().replaceAll("\\/", "/"));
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

// Never include SDK messages or resource identifiers in diagnostics.
export function errorLabel(error) {
  const code = /An error occurred \(([a-zA-Z0-9]+)\)/.exec(String(error?.stderr || ""))?.[1] || error?.name;
  const status = error?.$metadata?.httpStatusCode;
  if (status === 429 || error?.$retryable?.throttling || ["TooManyRequestsException", "ThrottlingException", "Throttling"].includes(code)) return "throttled";
  if (status === 404 || code === "ResourceNotFoundException") return "absent";
  if (["KMSAccessDeniedException", "KMSDisabledException", "KMSNotFoundException", "KMSInvalidStateException"].includes(code)) return "encryption";
  if (["ExpiredToken", "ExpiredTokenException", "CredentialsProviderError"].includes(code)) return "credentials";
  if (status === 403 || ["AccessDenied", "AccessDeniedException", "UnauthorizedOperation"].includes(code)) return "denied";
  if (["InvalidParameterValueException", "ValidationException", "ValidationError"].includes(code)) return "invalid request";
  if (["TimeoutError", "AbortError"].includes(code)) return "timeout";
  if (code === "TypeError") return "unexpected response";
  if (status >= 500 && status < 600) return "service";
  return "unknown";
}

async function scan(client, name, inventory, counts, current, warn, sleep) {
  // Retry a throttled metadata read, never the whole scan or a page already counted.
  async function lookup(step, Command, parameters = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await client.send(new Command({ FunctionName: name, ...parameters }));
        if (attempt) warn(step, "recovered throttle", false);
        return data;
      } catch (error) {
        const label = errorLabel(error);
        if (label === "throttled" && attempt < 4) {
          const backoff = Math.min(5, Number(error?.retryAfterSeconds) || 0) * 1000;
          await sleep(Math.max(backoff, 300 * 2 ** attempt) + Math.floor(Math.random() * 200));
          continue;
        }
        warn(step, label);
        return null;
      }
    }
  }
  async function pages(step, Command, visit) {
    const seen = new Set();
    let Marker;
    do {
      const page = await lookup(step, Command, { Marker });
      if (!page) return false;
      visit(page);
      Marker = page.NextMarker;
      if (Marker && seen.has(Marker)) {
        warn(step, "repeated page");
        return false;
      }
      seen.add(Marker);
    } while (Marker);
    return true;
  }
  const latest = await lookup("latest", GetFunctionConfigurationCommand);
  if (latest) tally(current ? counts.latest : counts.additional, latest, inventory);
  const routed = new Set();
  const indexed = await pages("aliases", ListAliasesCommand, page => {
    for (const alias of page.Aliases || []) {
      routed.add(alias.FunctionVersion);
      for (const [v, weight] of Object.entries(alias.RoutingConfig?.AdditionalVersionWeights || {})) if (weight > 0) routed.add(v);
    }
  });
  routed.delete("$LATEST");
  const seen = new Set();
  await pages("published versions", ListVersionsByFunctionCommand, page => {
    for (const cfg of page.Versions || []) {
      if (cfg.Version === "$LATEST") continue;
      if (!/^[0-9]+$/.test(cfg.Version) || seen.has(cfg.Version)) {
        warn("published versions", "invalid or duplicate version");
        continue;
      }
      seen.add(cfg.Version);
      const bucket = routed.delete(cfg.Version) ? counts.alias : indexed ? counts.otherPublished : counts.routingUnknown;
      tally(bucket, cfg, inventory);
    }
  });
  // An alias can change during pagination. Check missing targets directly.
  for (const version of routed) {
    if (!/^[0-9]+$/.test(version)) {
      warn("alias target", "invalid version");
      continue;
    }
    const cfg = await lookup("alias target", GetFunctionConfigurationCommand, { Qualifier: version });
    if (!cfg) continue;
    if (cfg.Version !== version) {
      warn("alias target", "stale version");
      continue;
    }
    tally(counts.alias, cfg, inventory);
    warn("alias target", "recovered separately", false);
  }
}

export async function inspect(aws, client, now = Date.now(), sleep = wait) {
  const end = Math.floor(now / minute) * minute;
  const proxies = aws("rds", "describe-db-proxies", "--query",
    "DBProxies[?EngineFamily=='MYSQL'].{name:DBProxyName,vpc:VpcId,host:Endpoint,groups:VpcSecurityGroupIds}");
  const inventory = {};
  const output = { windowEndExclusiveUtc: new Date(end).toISOString(), applications: {}, warnings: {}, complete: true };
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
    const summary = { latest: counters(), additional: counters(), alias: counters(), otherPublished: counters(), routingUnknown: counters() };
    const functions = new Set([...live, ...names.filter(allowed)]);
    output.applications[stack] = summary;
    const warn = (step, label, gap = true) => {
      const key = [stack, step, label].join(" ");
      output.warnings[key] = (output.warnings[key] || 0) + 1;
      if (gap) output.complete = false;
    };
    for (const name of functions) {
      try {
        const current = live.includes(name);
        const scope = current ? "stack " : "additional ";
        await scan(client, name, inventory, summary, current, (step, label, gap) => warn(scope + step, label, gap), sleep);
      } catch (error) {
        warn("configuration processing", errorLabel(error));
      }
    }
    for (const [bucket, counts] of Object.entries(summary)) {
      if (counts.unreadable) warn(bucket, "environment unreadable");
      if (counts.noEnvironment) warn(bucket, "environment absent", bucket === "latest");
    }
  }
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = new LambdaClient({ region, maxAttempts: 1 });
  try {
    const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, AWS_REGION, STAGE, OPERATION } = process.env;
    if (GITHUB_ACTIONS !== "true" || GITHUB_REPOSITORY !== "ChurchApps/Api" || GITHUB_REF !== "refs/heads/main" ||
      AWS_REGION !== region || STAGE !== "Prod" || OPERATION !== "rds-consumers" ||
      read("sts", "get-caller-identity", "--query", "Account") !== account) throw Error();
    const { applications, warnings, complete, ...resources } = await inspect(read, client);
    console.log("RDS metadata, 1440 one-minute intervals", JSON.stringify(resources));
    for (const [stack, groups] of Object.entries(applications)) {
      for (const [bucket, counts] of Object.entries(groups)) {
        if (counts.configurations) console.log(stack, bucket, JSON.stringify(counts));
      }
    }
    for (const [label, count] of Object.entries(warnings)) console.warn("::warning::RDS review " + label + " (" + count + ")");
    if (!complete) {
      console.error("RDS review incomplete. Preserve the partial counts and resolve metadata gaps before retirement.");
      process.exitCode = 1;
    }
    console.log("Configuration references and group associations identify candidates only. Missing data is inconclusive.");
  } catch (error) {
    // CLI and SDK errors may include resource names, endpoints or configuration.
    console.error("RDS client metadata incomplete during", phase, errorLabel(error));
    process.exitCode = 1;
  } finally { client.destroy(); }
}
