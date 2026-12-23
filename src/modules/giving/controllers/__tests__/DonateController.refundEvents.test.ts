import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Kysely } from "kysely";
import type { GatewayWebhookData } from "../../../../shared/helpers/gateways/IGatewayProvider.js";
import type { Donation, Gateway } from "../../models/index.js";
import type { Repos as GivingRepos } from "../../repositories/Repos.js";

// Refund and failed-payment events applied to a real church file, then read back through the queries behind the
// dashboard, reports, statements and donor history.
const home = mkdtempSync(join(tmpdir(), "gift-refunds-"));
const root = resolve(import.meta.dirname, "../../../../..");
mkdirSync(join(home, "churches"));
Object.assign(process.env, { ENVIRONMENT: "selfhost", SELF_HOSTED: "1", STORE_DIR: join(home, "churches"), STORE_LAYOUT: join(root, "tools/shared-trial/tenants-v1.json"), FILE_STORE: "disk", JWT_SECRET: "x".repeat(32), ENCRYPTION_KEY: "x".repeat(32) });

const { execute } = createRequire(import.meta.url)(join(root, "deploy/church-store/store.cjs"));
const { upgrade } = await import(join(root, "tools/shared-trial/schema.mjs"));
const { directory } = await import(join(root, "deploy/demo-directory/service.mjs"));
const { installLocalDirectory } = await import("../../../../shared/infrastructure/localSQLite.js");
const { registerLocalWorker, demoStore } = await import("../../../../shared/infrastructure/demo/ChurchStore.js");
const { KyselyPool } = await import("../../../../shared/infrastructure/KyselyPool.js");
const { WebhookDispatcher } = await import("../../../../shared/webhooks/index.js");
const { Repos } = await import("../../repositories/index.js");
const { DonateController } = await import("../DonateController.js");
const { DonationBatchController } = await import("../DonationBatchController.js");

type Row = Record<string, unknown>;
const D = "GIFT0000001";
const P = "PERSON00001";
const YEAR = [new Date("2026-01-01"), new Date("2026-12-31")] as const;
let church = "";
let repos: GivingRepos;
let failOn: RegExp | null = null;
const emitted: [string, Row][] = [];
const db = () => KyselyPool.getDb<Record<string, Row>>("giving") as Kysely<Record<string, Row>>;
const inChurch = <T>(fn: () => Promise<T>) => demoStore().runOwned(church, fn) as Promise<T>;
const gift = async () => (await repos.donation.load(church, D)) as unknown as Donation;
const funds = async () => (await repos.fundDonation.loadByDonationId(church, D)).map((r) => [r.fundId, Number(r.amount)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || Number(b[1]) - Number(a[1]));

type Status = "failed" | "refunded" | "complete";
const event = (provider: string, eventData: object, status: Status = "refunded", pendingOnly = false) => {
  const controller = new DonateController();
  Object.assign(controller, { repos });
  const process = (controller as unknown as { processDonationEvent: (g: Gateway, c: string, d: GatewayWebhookData, s: string, p: boolean) => Promise<Donation | null> }).processDonationEvent;
  return process.call(controller, { id: "GAT1", churchId: church, provider, privateKey: "", publicKey: "", webhookKey: "" } as Gateway, church, eventData as GatewayWebhookData, status, pendingOnly);
};
const stripe = (refunded: number, amount = 10000, extra: Row = {}) => event("stripe", { id: "ch_1", object: "charge", payment_intent: "pi_1", amount, amount_refunded: refunded, currency: "usd", ...extra });

async function addGift(amount: number, split: [string, number][], extra: Row = {}) {
  await db().insertInto("donations").values({ id: D, churchId: church, personId: P, batchId: "BATCH000001", donationDate: "2026-05-03", amount, currency: "usd", method: "Card", status: "complete", transactionId: "pi_1", ...extra }).execute();
  for (const [i, [fundId, share]] of split.entries()) await db().insertInto("fundDonations").values({ id: "FD" + i, churchId: church, donationId: D, fundId, amount: share }).execute();
}

before(() => {
  const file = join(home, "shared.sqlite");
  const shared = new DatabaseSync(file);
  const layout = upgrade(shared);
  shared.close();
  const service = directory(file);
  installLocalDirectory((input: unknown) => service.execute(input));
  registerLocalWorker(async (input) => {
    if (failOn?.test(String(input.sql || ""))) return { ok: false, church: input.church, code: "SQLITE_ERROR" };
    try {
      return await execute(input);
    } catch (e) {
      return { ok: false, church: input.church, code: [1555, 2067].includes((e as { errcode?: number }).errcode) ? "ER_DUP_ENTRY" : "SQLITE_ERROR" };
    }
  }, { sqliteDirectory: true, layout });
  mock.method(WebhookDispatcher, "emit", async (_church: string, name: string, payload: Row) => { emitted.push([name, payload]); });
  repos = new Repos() as unknown as GivingRepos;
});

after(() => {
  rmSync(home, { recursive: true, force: true });
  // The store keeps its maintenance timers and connections open.
  setImmediate(() => process.exit());
});

beforeEach(async () => {
  failOn = null;
  emitted.length = 0;
  church = randomUUID().replaceAll("-", "").slice(0, 11);
  await demoStore().provision(church);
  await inChurch(async () => {
    for (const [id, name] of [["FUNDa", "General Fund"], ["FUNDb", "Missions"]]) await db().insertInto("funds").values({ id, churchId: church, name, taxDeductible: 1, visible: 1, removed: 0 }).execute();
    await db().insertInto("donationBatches").values({ id: "BATCH000001", churchId: church, name: "Online", batchDate: "2026-05-03" }).execute();
  });
});

describe("partial refunds", () => {
  it("takes the refund off the gift, its funds and every total", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 75], ["FUNDb", 25]]);
    await stripe(3000);

    const row = await gift();
    assert.equal(Number(row.amount), 70);
    assert.equal(row.status, "complete");
    assert.deepEqual(await funds(), [["FUNDa", 75], ["FUNDa", -22.5], ["FUNDb", 25], ["FUNDb", -7.5]]);

    const kpis = await repos.donation.loadDashboardKpis(church, ...YEAR);
    assert.equal(kpis.donationCount, 1);
    assert.equal(Number(kpis.amountsByCurrency[0].totalGiving), 70);
    assert.equal(Number(kpis.amountsByCurrency[0].giftSum) / Number(kpis.amountsByCurrency[0].giftRows), 70);
    const [year] = await repos.donation.loadPersonYearTotals(church, P, 2026);
    assert.deepEqual([Number(year.amount), Number(year.donationCount)], [70, 1]);
    const history = await repos.donation.loadByPersonId(church, P) as unknown as { fundAmount: number }[];
    assert.equal(history.reduce((sum, r) => sum + Number(r.fundAmount), 0), 70);
    const weeks = await repos.donation.loadSummary(church, ...YEAR);
    assert.equal(weeks.reduce((sum, r) => sum + Number(r.totalAmount), 0), 70);
    assert.deepEqual(await repos.fundDonation.getTotalByFundId(church, "FUNDa"), { totalAmount: 52.5, donationCount: 1 });
    const batch = (await repos.donationBatch.loadAmountsByCurrency(church)).get("BATCH000001");
    assert.equal(Number(batch![0].amount), 70);
  }));

  it("applies later refunds once each, whatever order they arrive in", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    await stripe(5000);
    await stripe(5000);
    await stripe(2000);
    assert.equal(Number((await gift()).amount), 50);
    await stripe(6000);
    assert.equal(Number((await gift()).amount), 40);
    assert.equal((await funds()).reduce((sum, [, a]) => sum + Number(a), 0), 40);
  }));

  it("splits odd cents so the funds still add up to the gift", () => inChurch(async () => {
    await addGift(30, [["FUNDa", 10], ["FUNDb", 10], ["FUNDc", 10]]);
    await stripe(1000, 3000);
    const rows = await funds();
    assert.equal(Math.round(rows.reduce((sum, [, a]) => sum + Number(a), 0) * 100), 2000);
    assert.equal(Number((await gift()).amount), 20);
  }));

  it("keeps whole units in a currency without cents", () => inChurch(async () => {
    await addGift(1000, [["FUNDa", 500], ["FUNDb", 500]], { currency: "jpy" });
    await stripe(301, 1000, { currency: "jpy" });
    assert.equal(Number((await gift()).amount), 699);
    assert.deepEqual((await funds()).filter(([, a]) => Number(a) < 0).map(([, a]) => a).sort(), [-150, -151]);
  }));

  it("records a refund on a gift stored without funds", () => inChurch(async () => {
    await addGift(100, []);
    await stripe(4000);
    assert.equal((await funds()).reduce((sum, [, a]) => sum + Number(a), 0), 60);
  }));

  it("becomes a full refund once everything is sent back, showing what was given", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    await stripe(3000);
    await stripe(10000);
    assert.equal((await gift()).status, "refunded");
    assert.equal(Number((await gift()).amount), 100);
    assert.deepEqual(await funds(), [["FUNDa", 100]]);
    assert.deepEqual(await repos.donation.loadPersonYearTotals(church, P, 2026), []);
    assert.equal((await repos.donationBatch.loadAmountsByCurrency(church)).get("BATCH000001")![0].amount, 0);
    assert.equal(Number((await repos.donationBatch.loadAll(church))[0].totalAmount), 0);
    // A partial event delivered late changes nothing.
    await stripe(3000);
    assert.equal(Number((await gift()).amount), 100);
    assert.equal((await gift()).status, "refunded");
  }));

  it("refunds what is left when the admin refunds the rest here", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    await stripe(3000);
    await repos.donation.updateStatus(church, "pi_1", "refunded");
    assert.equal(Number((await gift()).amount), 100);
    assert.deepEqual(await funds(), [["FUNDa", 100]]);
  }));

  it("changes nothing when part of the write fails", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    failOn = /update.{1,3}donations/i;
    await assert.rejects(async () => stripe(3000));
    failOn = null;
    assert.equal(Number((await gift()).amount), 100);
    assert.deepEqual(await funds(), [["FUNDa", 100]]);
    await stripe(3000);
    assert.equal(Number((await gift()).amount), 70);
  }));

  it("applies PayPal refunds from the running total on the capture", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { transactionId: "CAP1" });
    const refund = (id: string, value: string, total: string) => event("paypal", { id, charge: "CAP1", amount: { value, currency_code: "USD" }, seller_payable_breakdown: { total_refunded_amount: { value: total, currency_code: "USD" } } });
    await refund("R1", "10.00", "10.00");
    await refund("R2", "15.00", "25.00");
    await refund("R1", "10.00", "10.00");
    assert.equal(Number((await gift()).amount), 75);
    await refund("R3", "75.00", "100.00");
    assert.equal((await gift()).status, "refunded");
  }));

  it("adds up Paystack refunds, each counted once", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { currency: "zar", transactionId: "ref_1" });
    const refund = (reference: string, amount: string) => event("paystack", { id: "ref_1", providerEventId: reference, amount });
    await refund("RF1", "1000");
    await refund("RF1", "1000");
    await refund("RF2", "1000");
    assert.equal(Number((await gift()).amount), 80);
    await refund("RF3", "8000");
    assert.equal((await gift()).status, "refunded");
    assert.equal(Number((await gift()).amount), 100);
  }));

  it("marks a voided Kingdom Funding sale refunded", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { transactionId: "12345" });
    await event("kingdomfunding", { id: "12345", reference_number: "12345", amount: "100.00" });
    assert.equal((await gift()).status, "refunded");
  }));

  it("ignores a refund of a payment that was never recorded", () => inChurch(async () => {
    await event("stripe", { id: "ch_9", amount: 1000, amount_refunded: 500, currency: "usd" });
    assert.equal((await repos.donation.loadAll(church)).length, 0);
  }));
});

describe("one-time bank gifts that do not clear", () => {
  const failed = () => event("stripe", { id: "pi_1", object: "payment_intent", amount: 10000, currency: "usd" }, "failed", true);

  it("turns the pending gift into a failed one and reports it for the donor's email", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { status: "pending" });
    assert.equal((await failed())?.id, D);
    assert.equal((await gift()).status, "failed");
  }));

  it("records nothing for a declined card and leaves a settled gift alone", () => inChurch(async () => {
    assert.equal(await failed(), null);
    assert.equal(await gift(), null);
    await addGift(100, [["FUNDa", 100]]);
    assert.equal(await failed(), null);
    assert.equal((await gift()).status, "complete");
  }));
});

// Gateways deliver the same event more than once, and an action taken in B1 also comes back as a gateway event.
describe("events for connected apps", () => {
  const refunds = () => emitted.map(([name, d]) => [name, Number(d.refundAmount), Number(d.amount), d.status]);

  it("reports each partial refund once, then the rest", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    await stripe(3000);
    await stripe(3000);
    await stripe(10000);
    await stripe(10000);
    await stripe(3000);
    assert.deepEqual(refunds(), [["donation.refunded", 30, 70, "complete"], ["donation.refunded", 70, 100, "refunded"]]);
    assert.deepEqual([emitted[0][1].id, emitted[0][1].personId], [D, P]);
  }));

  it("reports a refund made here once, though the gateway reports it too", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    await Promise.all([repos.donation.updateStatus(church, "pi_1", "refunded"), stripe(10000)]);
    await stripe(10000);
    assert.deepEqual(refunds(), [["donation.refunded", 100, 100, "refunded"]]);
  }));

  it("reports nothing for a refund that could not be saved, and reports it when delivered again", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    failOn = /update.{1,3}donations/i;
    await assert.rejects(async () => stripe(3000));
    failOn = null;
    assert.deepEqual(emitted, []);
    await stripe(3000);
    assert.equal(emitted.length, 1);
  }));

  it("reports a pending gift once when it clears, with or without a donor", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { status: "pending", personId: null });
    const settled = () => event("stripe", { id: "pi_1", object: "payment_intent", amount: 10000, currency: "usd" }, "complete");
    await settled();
    await settled();
    assert.deepEqual(emitted.map(([name, d]) => [name, d.id, d.status]), [["donation.completed", D, "complete"]]);
  }));

  it("stays quiet when a pending gift fails", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { status: "pending" });
    await event("stripe", { id: "pi_1", object: "payment_intent", amount: 10000, currency: "usd" }, "failed", true);
    assert.deepEqual(emitted, []);
  }));

  it("reports a status staff change by hand, beside the edit", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]], { status: "pending" });
    const edit = async (status: string) => repos.donation.save({ ...(await gift()), entryTime: new Date(), status } as Donation);
    await edit("complete");
    await edit("complete");
    await edit("refunded");
    assert.deepEqual(emitted.map(([name]) => name), ["donation.updated", "donation.completed", "donation.updated", "donation.updated", "donation.refunded"]);
    assert.equal(Number(emitted[4][1].refundAmount), 100);
  }));

  it("reports a recurring gift starting, and stopping once", () => inChurch(async () => {
    await repos.subscription.save({ id: "sub_1", churchId: church, personId: P, customerId: "cus_1", currency: "usd", amount: 25 }, [{ fundId: "FUNDa", amount: 25 }]);
    await Promise.all([repos.subscription.delete(church, "sub_1"), repos.subscription.delete(church, "sub_1")]);
    await repos.subscription.delete(church, "sub_1");
    await repos.subscription.delete(church, "sub_unknown");
    assert.deepEqual(emitted.map(([name]) => name), ["subscription.created", "subscription.cancelled"]);
    assert.deepEqual(emitted[1][1], { id: "sub_1", churchId: church, personId: P, customerId: "cus_1", currency: "usd", subscriptionFunds: [{ fundId: "FUNDa", amount: 25 }] });
  }));
});

describe("deleting a batch", () => {
  const remove = () => {
    const controller = new DonationBatchController();
    Object.assign(controller, { repos, actionWrapper: (_q: unknown, _s: unknown, action: (au: unknown) => unknown) => action({ churchId: church, checkAccess: () => true }), json: (obj: unknown, status: number) => ({ obj, status }) });
    return controller.delete("BATCH000001", {} as express.Request<{}, {}, null>, {} as express.Response);
  };

  it("removes the batch with its gifts, or neither", () => inChurch(async () => {
    await addGift(100, [["FUNDa", 100]]);
    failOn = /delete from.{1,3}donations/i;
    await assert.rejects(async () => remove());
    failOn = null;
    assert.ok(await repos.donationBatch.load(church, "BATCH000001"));
    assert.equal((await funds()).length, 1);
    await remove();
    assert.equal(await repos.donationBatch.load(church, "BATCH000001"), null);
    assert.equal(await gift(), null);
    assert.equal((await db().selectFrom("fundDonations").selectAll().execute()).length, 0);
  }));
});
