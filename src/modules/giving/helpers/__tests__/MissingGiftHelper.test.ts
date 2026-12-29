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
import { sql } from "kysely";
import type { ChargeRequest } from "../../controllers/types.js";

// Real giving code on a real church file and directory. Only the gateway and the mail server are stand-ins.
const home = mkdtempSync(join(tmpdir(), "missing-gifts-"));
const root = resolve(import.meta.dirname, "../../../../..");
mkdirSync(join(home, "churches"));
Object.assign(process.env, { ENVIRONMENT: "selfhost", SELF_HOSTED: "1", STORE_DIR: join(home, "churches"), STORE_LAYOUT: join(root, "tools/shared-trial/tenants-v1.json"), FILE_STORE: "disk", JWT_SECRET: "x".repeat(32), ENCRYPTION_KEY: "x".repeat(32) });

const { execute } = createRequire(import.meta.url)(join(root, "deploy/church-store/store.cjs"));
const { upgrade } = await import(join(root, "tools/shared-trial/schema.mjs"));
const { directory } = await import(join(root, "deploy/demo-directory/service.mjs"));
const { installLocalDirectory } = await import("../../../../shared/infrastructure/localSQLite.js");
const { registerLocalWorker, demoStore } = await import("../../../../shared/infrastructure/demo/ChurchStore.js");
const { WebhookDispatcher } = await import("../../../../shared/webhooks/index.js");
const { GatewayService } = await import("../../../../shared/helpers/GatewayService.js");
const { TransactionalEmailHelper } = await import("../../../../shared/helpers/TransactionalEmailHelper.js");
const { Environment } = await import("../../../../shared/helpers/Environment.js");
const { Repos } = await import("../../repositories/index.js");
const { DonateController } = await import("../../controllers/DonateController.js");
const { MissingGiftHelper } = await import("../MissingGiftHelper.js");

const HOUR = 60 * 60 * 1000;
let church = "";
let provider = "stripe";
let opened: string[] = [];
let n = 0;
const send = mock.method(TransactionalEmailHelper, "sendTransactional", async () => undefined);
const charge = mock.method(GatewayService, "processCharge", async () => ({ success: true, transactionId: `pi_${++n}`, data: { id: `pi_${n}`, status: "succeeded" } }));
const logDonation = mock.method(GatewayService, "logDonation", async () => { throw new Error("disk full"); });

const inChurch = <T>(fn: () => Promise<T>) => demoStore().runOwned(church, fn) as Promise<T>;
async function give(amount: number) {
  const controller = new DonateController();
  Object.assign(controller, {
    repos: new Repos(),
    actionWrapper: (_q: unknown, _s: unknown, action: (au: unknown) => unknown) => action({ id: "USER0000001", churchId: church, checkAccess: () => true }),
    json: (obj: unknown, status: number) => ({ obj, status }),
    getGateway: async () => ({ id: "GAT1", churchId: church, provider, currency: "usd", privateKey: "", publicKey: "", webhookKey: "" }),
    savedMethodAllowed: async () => true,
    receiptContext: async (): Promise<null> => null
  });
  const body = { provider, id: "pm_1", type: "card", amount, customerId: "cus_secret", funds: [{ id: "FUNDa", amount }], person: { id: "PERSON00001", email: "d@example.com", name: "Donor" } };
  const answer = await inChurch(async () => controller.charge({ body } as unknown as express.Request<{}, {}, ChargeRequest>, {} as express.Response)) as { id?: string };
  assert.ok(answer.id, JSON.stringify(answer));
  return answer.id;
}
// What a delivered webhook ends in.
const saveGift = (transactionId: string, amount: number) => inChurch(() => new Repos().donation.saveOnce({ churchId: church, batchId: "BAT1", amount, currency: "usd", donationDate: new Date(), transactionId, status: "complete" }));
const report = () => MissingGiftHelper.report(Date.now() + 3 * HOUR);

before(() => {
  const file = join(home, "shared.sqlite");
  const shared = new DatabaseSync(file);
  const layout = upgrade(shared);
  shared.close();
  const service = directory(file);
  installLocalDirectory((input: unknown) => service.execute(input));
  registerLocalWorker(async (input) => {
    opened.push(input.church);
    return execute(input);
  }, { sqliteDirectory: true, layout });
  mock.method(WebhookDispatcher, "emit", async () => undefined);
  mock.method(console, "error", () => undefined);
  Environment.supportEmail = "tech@church.example";
});

after(() => {
  rmSync(home, { recursive: true, force: true });
  // The store keeps its maintenance timers and connections open.
  setImmediate(() => process.exit());
});

beforeEach(async () => {
  process.env.SUPPORT_EMAIL = "tech@church.example";
  await report();
  provider = "stripe";
  church = randomUUID().replaceAll("-", "").slice(0, 11);
  await demoStore().provision(church);
  await sql`insert into churches(id,name,subDomain) values(${church},'Grace <b>Church</b>',${church})`.execute(demoStore().directory());
  await inChurch(async () => sql`insert into funds(id,churchId,name,taxDeductible,visible,removed) values('FUNDa',${church},'General Fund',1,1,0) on conflict do nothing`.execute((await import("../../db/index.js")).getDb()));
  send.mock.resetCalls();
});

describe("missing gifts", () => {
  it("reports payments whose gift never came, once, without opening a church file or calling a gateway", async () => {
    await give(50);
    await give(25.5);
    await saveGift(await give(10), 10);
    const charges = charge.mock.callCount();
    opened = [];
    assert.deepEqual(await report(), { churches: 1, gifts: 2 });
    assert.deepEqual(opened, []);
    assert.equal(charge.mock.callCount(), charges);
    const [, to, , , , body] = send.mock.calls[0].arguments as unknown as string[];
    assert.equal(to, "tech@church.example");
    assert.match(body, new RegExp(`Grace &lt;b&gt;Church&lt;/b&gt; \\(${church}\\): 2 gifts, 75\\.50 USD through stripe`));
    assert.doesNotMatch(body, /cus_secret|PERSON00001|d@example/);
    assert.deepEqual(await report(), { churches: 0, gifts: 0 });
    assert.equal(send.mock.callCount(), 1);
  });

  it("leaves a payment of the last two hours for the next night", async () => {
    await give(50);
    assert.deepEqual(await MissingGiftHelper.report(), { churches: 0, gifts: 0 });
    assert.equal((await report()).gifts, 1);
  });

  it("knows a gift its webhook saved before the donor's request finished", async () => {
    charge.mock.mockImplementationOnce(async () => {
      await saveGift("pi_early", 40);
      return { success: true, transactionId: "pi_early", data: { id: "pi_early", status: "succeeded" } };
    });
    await give(40);
    assert.equal((await report()).gifts, 0);
  });

  it("does not wait for a payment the donor's bank still has to confirm", async () => {
    charge.mock.mockImplementationOnce(async () => ({ success: true, transactionId: "pi_3ds", data: { id: "pi_3ds", status: "requires_action" } }));
    await give(40);
    assert.equal((await report()).gifts, 0);
  });

  it("gives a bank gift eight days to clear", async () => {
    charge.mock.mockImplementationOnce(async () => ({ success: true, transactionId: "pi_bank", data: { id: "pi_bank", status: "processing" } }));
    await give(40);
    assert.equal((await report()).gifts, 0);
    assert.equal((await MissingGiftHelper.report(Date.now() + 9 * 24 * HOUR)).gifts, 1);
  });

  it("reports a gift that a gateway without webhooks could not save", async () => {
    provider = "kingdomfunding";
    await give(15);
    assert.equal(logDonation.mock.callCount(), 1);
    assert.equal((await report()).gifts, 1);
  });

  it("tries again the next night when the email failed", async () => {
    await give(50);
    send.mock.mockImplementationOnce(async () => { throw new Error("mail is down"); });
    await assert.rejects(report(), /mail is down/);
    assert.equal((await report()).gifts, 1);
  });

  it("stays off on a self-hosted server without a support address of its own", async () => {
    delete process.env.SUPPORT_EMAIL;
    await give(50);
    assert.equal(await report(), undefined);
    process.env.SUPPORT_EMAIL = "tech@church.example";
    assert.equal((await report()).gifts, 0);
  });
});
