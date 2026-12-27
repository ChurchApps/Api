import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it } from "node:test";
import { Kysely, type CompiledQuery } from "kysely";
import { directory } from "../../../../../deploy/demo-directory/service.mjs";
import { upgrade } from "../../../../../tools/shared-trial/schema.mjs";
import { KyselyPool } from "../../../../shared/infrastructure/KyselyPool.js";
import { demoStore, registerDemoPool } from "../../../../shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../../../shared/infrastructure/demo/DemoDialect.js";
import { createDemoDirectoryPool } from "../../../../shared/infrastructure/demo/DemoDirectoryPool.js";
import { DomainRepo } from "../DomainRepo.js";

// GET /membership/domains/hostmap opened the file of every church with a domain, three at a time: 6 to 18 s per call.
describe("DomainRepo.loadPairs on production storage", () => {
  const [plain, sited, paused, archived, asleep, siteOnly] = ["A2345678901", "B2345678901", "C2345678901", "D2345678901", "E2345678901", "F2345678901"];
  const temp = mkdtempSync(join(tmpdir(), "host-pairs-"));
  const old = { ...process.env };
  const opened: string[] = [];
  // The domain and site rows inside each church's own file.
  const files: Record<string, object[]> = {
    [plain]: [{ id: "d1", churchId: plain, domainName: "plain.test", siteId: "", site: null }, { id: "d2", churchId: plain, domainName: "www.plain.test", siteId: "", site: null }],
    [sited]: [{ id: "d3", churchId: sited, domainName: "sited.test", siteId: "s1", site: "sited-youth" }, { id: "d4", churchId: sited, domainName: "main.test", siteId: "", site: null }]
  };
  let service: ReturnType<typeof directory>;
  let db: Kysely<unknown>;

  before(() => {
    for (const key of Object.keys(process.env)) if (key.endsWith("_CONNECTION_STRING")) delete process.env[key];
    delete process.env.DEMO_DIRECTORY_SQLITE;
    delete process.env.SQLITE_SIGNING_SLOT;
    Object.assign(process.env, { AWS_REGION: "us-east-2", STAGE: "Prod", ENVIRONMENT: "Prod", AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web", CHURCH_STORE_REGISTRATIONS: "1", JWT_SECRET: "test-directory-key", PROD_DIRECTORY_SQLITE: "1" });
    const file = join(temp, "directory.sqlite");
    const seed = new DatabaseSync(file);
    upgrade(seed);
    const church = seed.prepare("insert into churches(id, name, subDomain, archivedDate) values (?, ?, ?, ?)");
    const placement = seed.prepare("insert into demoChurchStorage(churchId, engine) values (?, ?)");
    const route = seed.prepare("insert into demoOwnedRoutes(kind, routeKey, churchId, entityId) values (?, ?, ?, ?)");
    for (const [id, subDomain] of [[plain, "plain"], [sited, "sited"], [paused, "paused"], [archived, "archived"], [asleep, "asleep"], [siteOnly, "siteonly"]]) {
      church.run(id, subDomain, subDomain, id === archived ? "2026-12-01 00:00:00" : null);
      placement.run(id, id === paused ? "mysql" : "sqlite2");
    }
    route.run("domain", "plain.test", plain, "d1");
    route.run("domain", "www.plain.test", plain, "d2");
    route.run("domain", "sited.test", sited, "d3");
    route.run("domain", "main.test", sited, "d4");
    for (const id of [paused, archived, asleep]) route.run("domain", id.toLowerCase() + ".test", id, "dx");
    route.run("inactive", asleep, asleep, null);
    route.run("site", "sited-youth", sited, "s1");
    route.run("site", "siteonly-youth", siteOnly, "s2");
    seed.close();

    service = directory(file);
    const store = demoStore();
    db = new Kysely<unknown>({ dialect: new DemoDialect({ pool: createDemoDirectoryPool(service.execute) }, store, "membership") });
    registerDemoPool(() => db);
    store.query = async <R>(church: string, _module: string, _query: CompiledQuery) => {
      opened.push(church);
      return { rows: files[church] as R[] };
    };
  });
  beforeEach(() => { opened.length = 0; });
  after(async () => {
    await Promise.all([db.destroy(), KyselyPool.destroyAll()]);
    await service.close();
    process.env = old;
    rmSync(temp, { recursive: true, force: true });
  });

  it("maps every active host to its site or church address", async () => {
    const pairs = await new DomainRepo().loadPairs();
    assert.deepEqual(pairs.map(p => [p.host, p.dial]).sort(), [
      ["main.test", "sited.b1.church:443"],
      ["plain.test", "plain.b1.church:443"],
      ["sited.test", "sited-youth.b1.church:443"]
    ]);
  });

  it("opens only the files of churches that have both a domain and a site", async () => {
    await new DomainRepo().loadPairs();
    assert.deepEqual(opened, [sited]);
  });
});
