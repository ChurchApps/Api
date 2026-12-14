import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Kysely, sql } from "kysely";
import { createPool } from "mysql2";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { demoStore, registerLocalWorker } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { ApiKeyRepo } from "../../src/modules/membership/repositories/ApiKeyRepo.js";
import { DomainRepo } from "../../src/modules/membership/repositories/DomainRepo.js";
import { SiteRepo } from "../../src/modules/membership/repositories/SiteRepo.js";
import { WebhookRepo } from "../../src/modules/membership/repositories/WebhookRepo.js";
import { WebhookDeliveryRepo } from "../../src/modules/membership/repositories/WebhookDeliveryRepo.js";
import { WebhookDeliveryWorker } from "../../src/shared/webhooks/WebhookDeliveryWorker.js";
import { DeviceRepo } from "../../src/modules/messaging/repositories/DeviceRepo.js";
import { up as createWebhooks } from "../migrations/membership/2026-05-14_webhooks.js";
import { up as createApiKeys } from "../migrations/membership/2026-05-18_api_keys.js";
import { up as addConnectorType } from "../migrations/membership/2026-05-19_webhook_connector_type.js";
import { up as createSites } from "../migrations/membership/2026-07-02_sites.js";
import { up as addConnectorConfig } from "../migrations/membership/2026-08-18_webhook_connector_config.js";
import { ensurePublicRegistry } from "../../deploy/church-store/registry.mjs";

const source = process.env.MEMBERSHIP_CONNECTION_STRING;
const require = createRequire(import.meta.url);

test("owned public lookups, webhook claims and screen re-pairing use the owning SQLite church", { skip: !source }, async () => {
  const url = new URL(source);
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
  const client = await createConnection(url.toString());
  const schema = "owned_routes_" + randomBytes(6).toString("hex");
  const workerRoot = mkdtempSync(join(tmpdir(), "owned-routes-"));
  const a = "CHU00000001";
  const b = "CHU00000002";
  const legacy = "CHU00000003";
  let databases: Map<string, Kysely<unknown>>;
  try {
    await client.query("CREATE DATABASE " + schema + " CHARACTER SET utf8mb4");
    await client.changeUser({ database: schema });
    await client.query("CREATE TABLE churches (id CHAR(11) PRIMARY KEY, subDomain VARCHAR(45), archivedDate DATETIME)");
    await client.query("CREATE TABLE demoChurchStorage (churchId VARCHAR(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine VARCHAR(8) NOT NULL)");
    await ensurePublicRegistry(client);
    await client.execute("INSERT INTO churches (id, subDomain) VALUES (?, 'main'), (?, 'second'), (?, 'legacy')", [a, b, legacy]);
    await client.execute("INSERT INTO demoChurchStorage VALUES (?, 'sqlite2'), (?, 'sqlite2'), (?, 'sqlite')", [a, b, legacy]);
    await client.query(`CREATE TABLE domains (id CHAR(11) PRIMARY KEY, churchId CHAR(11), domainName VARCHAR(253),
      lastChecked DATETIME, isStale BIT(1))`);
    await client.query(`CREATE TABLE devices (id CHAR(11) PRIMARY KEY, churchId CHAR(11), appName VARCHAR(45), deviceId VARCHAR(45),
      personId CHAR(11), fcmToken TEXT, label VARCHAR(45), registrationDate DATETIME, lastActiveDate DATETIME, deviceInfo TEXT,
      admId VARCHAR(45), pairingCode VARCHAR(45), ipAddress VARCHAR(45), contentType VARCHAR(45), contentId CHAR(11), secret VARCHAR(64), status TEXT)`);

    process.env.ENVIRONMENT = "dev";
    process.env.STORE_DIR = workerRoot;
    const worker = require("../../deploy/church-store/store.cjs");
    registerLocalWorker((input) => worker.execute(input));
    const store = demoStore();
    assert(store);
    url.pathname = "/" + schema;
    databases = new Map(["membership", "messaging"].map((module) => [
      module,
      new Kysely({ dialect: new DemoDialect({ pool: createPool(url.toString()) }, store, module) }),
    ]));
    const membership = databases.get("membership");
    await createWebhooks(membership);
    await client.query("CREATE TABLE oAuthTokens (scopes VARCHAR(255))");
    await createApiKeys(membership);
    await addConnectorType(membership);
    await createSites(membership);
    await addConnectorConfig(membership);
    const tables = ["apiKeys", "domains", "sites", "webhooks", "webhookDeliveries", "devices"];
    const [columns] = await client.query<RowDataPacket[]>(
      `SELECT table_name AS tbl, column_name AS name, data_type AS kind, is_nullable='NO' AS required, column_key='PRI' AS pk, column_default AS def
       FROM information_schema.columns WHERE table_schema=? AND table_name IN (?) ORDER BY table_name,ordinal_position`,
      [schema, tables],
    );
    const layout = tables.map((name) => ({
      module: name === "devices" ? "messaging" : "membership", name,
      columns: columns.filter((column) => column.tbl === name), indexes: [],
    }));
    for (const church of [a, b]) await store.call({ op: "create", church, layout });

    await KyselyPool.withDatabases(databases, async () => {
      const keys = new ApiKeyRepo();
      const saved = await keys.save({ churchId: a, personId: "PER00000001", userId: "USR00000001", prefix: "deadbeef", hashedKey: "1".repeat(64), name: "Private API key", scopes: "" });
      assert.equal((await keys.loadByPrefix("DEADBEEF")).id, saved.id);
      await keys.touchLastUsed(saved.id, a);
      assert((await keys.load(a, saved.id)).lastUsedAt);
      await assert.rejects(keys.save({ churchId: legacy, prefix: "deadbeef" }), /already in use/);
      await keys.delete(a, saved.id);
      assert.equal(await keys.loadByPrefix("deadbeef"), null);
      const retained = await keys.save({ ...saved, id: undefined, churchId: legacy });
      assert.equal((await keys.loadByPrefix("deadbeef")).id, retained.id);
      const [legacyKeys] = await client.query<RowDataPacket[]>("SELECT churchId FROM apiKeys");
      assert.deepEqual(legacyKeys.map((row) => row.churchId), [legacy]);
      const reserved = { ...saved, id: undefined, prefix: "a0b1c2d3" };
      const simultaneous = await Promise.allSettled([keys.save({ ...reserved }), keys.save({ ...reserved, churchId: legacy })]);
      assert.equal(simultaneous.filter((outcome) => outcome.status === "fulfilled").length, 1);
      assert(await keys.loadByPrefix(reserved.prefix));

      const sites = new SiteRepo();
      const domains = new DomainRepo();
      const site = await sites.save({ churchId: a, name: "Tenant site", subDomain: "owned" });
      const domain = await domains.save({ churchId: a, domainName: "example.org", siteId: site.id });
      assert.equal((await domains.loadByName("www.example.org")).subDomain, "owned");
      assert.deepEqual(await domains.loadPairs(), [{ host: "example.org", dial: "owned.b1.church:443" }]);
      await sites.save({ ...site, subDomain: "renewed" });
      assert.equal(await sites.loadBySubDomain("owned"), null);
      assert.equal((await domains.loadByName("example.org")).subDomain, "renewed");
      await sites.save({ id: site.id, churchId: a, name: "Updated name" });
      assert.equal((await sites.loadBySubDomain("renewed")).name, "Updated name");
      await store.run(a, async () => {
        const other = { id: "OLD00000001", churchId: a, domainName: "example.org", siteId: site.id };
        await sql`insert into domains(id, churchId, domainName, siteId) values (${other.id}, ${a}, ${other.domainName}, ${site.id})`.execute(membership);
        await domains.save({ ...other, isStale: true, lastChecked: new Date() });
        assert((await domains.load(a, other.id)).isStale);
        assert.equal((await domains.loadByName("example.org")).id, domain.id);
        assert.equal((await domains.loadPairs()).length, 1);
        await assert.rejects(domains.save({ churchId: b, domainName: "example.org" }), /already in use/);
        await assert.rejects(domains.save({ ...domain, siteId: "different" }), /duplicate domain/);
        await sql`insert into domains(id, churchId, domainName, siteId) values ('AAA00000001', ${a}, ' example.org', ${site.id})`.execute(membership);
        await domains.delete(a, domain.id);
        assert.equal((await domains.loadByName("example.org")).id, other.id);
        await domains.delete(a, "AAA00000001");
        await domains.save({ ...other, domainName: "moved.example.org" });
        assert.equal(await domains.loadByName("example.org"), null);
        await domains.delete(a, other.id);
      });

      const hooks = new WebhookRepo();
      const deliveries = new WebhookDeliveryRepo();
      const hook = await hooks.save({ churchId: a, url: "https://example.org", secret: "local secret", events: [] });
      const delivery = await deliveries.create({ churchId: a, webhookId: hook.id, event: "test", payload: "{}" });
      assert.deepEqual(await deliveries.loadDuePending(), []);
      const won = await Promise.all([0, 1].map(() => store.run(a, async () => {
        const due = await deliveries.loadDuePending();
        return due.some((row) => row.id === delivery.id) && await deliveries.claim(delivery.id);
      })));
      assert.equal(won.filter(Boolean).length, 1);
      const abandoned = await deliveries.create({ churchId: a, webhookId: "MISSING0001", event: "test", payload: "{}" });
      await WebhookDeliveryWorker.process({ webhook: hooks, webhookDelivery: deliveries } as never);
      assert.equal((await deliveries.load(a, abandoned.id)).status, "exhausted");

      const screens = new DeviceRepo();
      const screen = await screens.save({ deviceId: "screen-one", pairingCode: "ABCD", appName: "FreePlay",
        secret: "test secret", lastActiveDate: new Date() });
      const pair = () => screens.claim(screen.id, { churchId: a, personId: "PER00000001" }, screen);
      assert.equal((await Promise.all([pair(), pair()])).filter(Boolean).length, 1);
      assert.equal((await screens.loadByDeviceId("screen-one")).churchId, a);
      assert.equal(await screens.loadByPairingCode("ABCD"), null);
      assert.equal((await screens.loadByChurchId(a)).length, 1);
      const [shared] = await client.query<RowDataPacket[]>("SELECT id FROM devices WHERE id = ?", [screen.id]);
      assert.equal(shared.length, 0);
      const previous = await screens.loadByDeviceId("screen-one");
      await screens.save({ ...previous, pairingCode: "EFGH", churchId: null, personId: null, lastActiveDate: new Date() });
      assert.equal((await screens.loadByChurchId(a)).length, 0);
      const fresh = await screens.loadByPairingCode("EFGH");
      assert.equal(await screens.claim(screen.id, { churchId: b, personId: "PER00000002" }, fresh), true);
      assert.equal((await screens.loadByDeviceId("screen-one")).churchId, b);
      await screens.delete(b, screen.id);
      assert.equal(await screens.loadByDeviceId("screen-one"), null);
    });
  } finally {
    if (databases) await Promise.all([...databases.values()].map((db) => db.destroy()));
    await client.query("DROP DATABASE IF EXISTS " + schema);
    await client.end();
    rmSync(workerRoot, { recursive: true, force: true });
  }
});
