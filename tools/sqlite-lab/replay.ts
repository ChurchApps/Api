import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PersonRepo } from "../../src/modules/membership/repositories/PersonRepo.js";
import { VisitRepo } from "../../src/modules/attendance/repositories/VisitRepo.js";
import { PageRepo } from "../../src/modules/content/repositories/PageRepo.js";
import { PlanRepo } from "../../src/modules/doing/repositories/PlanRepo.js";
import { DonationRepo } from "../../src/modules/giving/repositories/DonationRepo.js";
import { FundRepo } from "../../src/modules/giving/repositories/FundRepo.js";
import { MessageRepo } from "../../src/modules/messaging/repositories/MessageRepo.js";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { modules, type Layout, type Snapshot } from "./bundle.js";
import { scoped } from "./providers.js";

const people = new PersonRepo(),
  visits = new VisitRepo(),
  pages = new PageRepo(),
  plans = new PlanRepo();
const gifts = new DonationRepo(),
  messages = new MessageRepo(),
  funds = new FundRepo();

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function replay(layout: Layout, church: string, path: string, baseline: Snapshot) {
  const cases: [string, (id: string) => Promise<unknown>][] = [
    ["membership_people", (id) => people.load(church, id)],
    ["attendance_visits", (id) => visits.load(church, id)],
    ["giving_donations", (id) => gifts.load(church, id)],
    ["content_pages", (id) => pages.load(church, id)],
    ["doing_plans", (id) => plans.load(church, id)],
    ["messaging_messages", (id) => messages.loadById(church, id)],
  ];
  async function reads() {
    const result = new Map<string, string[]>();
    for (const [name, load] of cases) {
      const index = layout.tables.find((t) => t.key === name)!.columns.findIndex((c) => c.name === "id");
      const hashes = [];
      for (const row of baseline.get(name)!) hashes.push(fingerprint(await load(String(row[index]))));
      hashes.push(fingerprint(await load("not-present")));
      result.set(name, hashes);
    }
    for (const module of ["membership", "content", "giving", "attendance"]) {
      const rows = await KyselyPool.getDb<any>(module)
        .selectFrom("settings")
        .selectAll()
        .where("churchId", "=", church)
        .orderBy("id")
        .execute();
      result.set(module + "_settings", rows.map(fingerprint));
    }
    return result;
  }
  // Run sequentially for a comparable, single-process diagnostic. Exclude connection setup.
  const measured = (file: string | null) =>
    scoped(layout, church, file, async () => {
      const start = performance.now();
      const results = await reads();
      console.log(file ? "SQLite" : "MySQL", "local lookup replay (ms)", Math.round(performance.now() - start));
      return results;
    });
  const mysql = await measured(null);
  const sqlite = await measured(path);
  let count = 0;
  for (const [name, expected] of mysql) {
    const got = sqlite.get(name)!;
    assert.equal(got.length, expected.length, name);
    for (const [i, v] of got.entries()) assert.equal(v, expected[i], name + " query " + i);
    count += name.endsWith("_settings") ? 1 : expected.length;
  }
  console.log("PASS:", count, "MySQL/SQLite read comparisons across", modules.length, "modules");
}

export async function mutate(layout: Layout, churchId: string, path: string) {
  await scoped(layout, churchId, path, async () => {
    const person = (await people.loadAll(churchId))[0];
    await people.updateFieldsByIds(churchId, [person.id], { nickName: "Lab edit" });
    assert.equal((await people.load(churchId, person.id)).nickName, "Lab edit");
    const visit = await visits.save({ churchId, personId: person.id, visitDate: new Date(), checkinTime: new Date() });
    await visits.checkout(churchId, [visit.id], "Local test");
    assert.equal((await visits.load(churchId, visit.id)).checkedOutBy, "Local test");
    const page = await pages.save({ churchId, url: "/lab", title: "Round trip" });
    assert.equal((await pages.load(churchId, page.id)).title, "Round trip");
    const plan = await plans.save({ churchId, name: "Rehearsal", serviceDate: new Date() });
    assert.equal((await plans.load(churchId, plan.id)).name, "Rehearsal");
    const fund = await funds.save({ churchId, name: "Local test fund", taxDeductible: true });
    assert.equal((await funds.load(churchId, fund.id)).name, "Local test fund");
    const conversationId = (
      await KyselyPool.getDb<any>("messaging")
        .selectFrom("conversations")
        .select("id")
        .where("churchId", "=", churchId)
        .executeTakeFirstOrThrow()
    ).id;
    const msg = await messages.save({ churchId, conversationId, content: "Test only" });
    assert.equal((await messages.loadById(churchId, msg.id)).content, "Test only");
    // Exercise a physical delete of an existing row without triggering delivery.
    const log = KyselyPool.getDb<any>("membership");
    const first = await log
      .selectFrom("accessLogs")
      .select("id")
      .where("churchId", "=", churchId)
      .executeTakeFirstOrThrow();
    await log.deleteFrom("accessLogs").where("id", "=", first.id).execute();
    assert.equal(
      await log.selectFrom("accessLogs").select("id").where("id", "=", first.id).executeTakeFirst(),
      undefined,
    );
    await assert.rejects(pages.save({ churchId: "other", title: "Bad tenant" }), /FOREIGN KEY/);
    assert.throws(() => KyselyPool.getDb("unknown"), /Missing database scope/);
  });
  console.log("PASS: repository writes in every module, deletion and tenant guard");
}

export async function crossChurch(layout: Layout, first: string, path: string, second: string, otherPath: string) {
  const read = (owner: string, file: string, foreign: string) =>
    scoped(layout, owner, file, async () => {
      for (let i = 0; i < 5; i++) {
        // Intentionally omit the tenant predicate to prove physical separation.
        const rows = await KyselyPool.getDb<any>("membership")
          .selectFrom("people")
          .select("churchId")
          .distinct()
          .execute();
        assert.deepEqual(rows, [{ churchId: owner }]);
        assert.equal((await people.loadAll(foreign)).length, 0);
        await assert.rejects(pages.save({ churchId: foreign, title: "Refused" }), /FOREIGN KEY/);
      }
    });
  await Promise.all([read(first, path, second), read(second, otherPath, first)]);
  await KyselyPool.withDatabases(new Map(), async () =>
    assert.throws(() => KyselyPool.getDb("membership"), /Missing database scope/),
  );
  console.log("PASS: concurrent church scopes, unfiltered reads and cross-church writes");
}
