import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { sqliteDb } from "../../../../__tests__/sqliteDb.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { RegistrationCharge } from "../RegistrationCreditHelper.js";
import type { Repos } from "../../repositories/Repos.js";

const { db, sqlite, state, rows } = sqliteDb(`
  CREATE TABLE registrations (id TEXT PRIMARY KEY, churchId TEXT, eventId TEXT, personId TEXT, status TEXT, totalAmount REAL, amountPaid REAL);
  CREATE TABLE registrationPayments (id TEXT PRIMARY KEY, churchId TEXT, registrationId TEXT, gatewayId TEXT, provider TEXT, transactionId TEXT, method TEXT, amount REAL, currency TEXT, kind TEXT, status TEXT, personId TEXT, createdDate TEXT);
`);
mock.module("../../db/index.js", { exports: { getDb: () => db } });
let nextId = 0;
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + ++nextId }, DateHelper: { toMysqlDate: (d: Date) => d.toISOString() } } });
const sendConfirmationEmail = mock.fn(async (..._args: unknown[]) => {});
const { RegistrationPricingHelper } = await import("../RegistrationPricingHelper.js");
const { RegistrationPaymentHelper } = await import("../RegistrationPaymentHelper.js");
mock.module("../index.js", { exports: { RegistrationHelper: { sendConfirmationEmail }, RegistrationPricingHelper, RegistrationPaymentHelper } });
const emit = mock.fn(async (..._args: unknown[]) => {});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPerson: async () => ({ email: "pat@example.com" }), loadChurch: async () => ({ name: "Grace" }) }) } });

const { RegistrationCreditHelper } = await import("../RegistrationCreditHelper.js");
const { RegistrationRepo } = await import("../../repositories/RegistrationRepo.js");
const { RegistrationPaymentRepo } = await import("../../repositories/RegistrationPaymentRepo.js");
const repos = { registration: new RegistrationRepo(), registrationPayment: new RegistrationPaymentRepo() } as unknown as Repos;
RegistrationCreditHelper.waitMs = 1;

const charge = (extra: Partial<RegistrationCharge> = {}): RegistrationCharge => ({ registrationId: "R1", kind: "signup", transactionId: "pi_1", amount: 20, currency: "USD", provider: "stripe", gatewayId: "G1", ...extra });
const credit = (extra?: Partial<RegistrationCharge>) => RegistrationCreditHelper.credit(repos, "C1", charge(extra));
const registration = (id = "R1") => rows("registrations").find((r) => r.id === id)!;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();

beforeEach(() => {
  state.fail = null;
  sqlite.exec(`DELETE FROM registrationPayments; DELETE FROM registrations;
    INSERT INTO registrations VALUES ('R1', 'C1', 'E1', 'P1', 'pending', 50, 0), ('R2', 'C1', 'E1', 'P2', 'pending', 50, 0)`);
});

describe("RegistrationCreditHelper.credit", () => {
  it("credits a deposit once when both the webhook and checkout report it", async () => {
    const first = await credit();
    const second = await credit();
    assert.equal(first.result, "credited");
    assertObjectContains(first.registration, { amountPaid: 20, status: "confirmed" });
    assert.equal(second.result, "duplicate");
    assertObjectContains(second.registration, { amountPaid: 20, status: "confirmed" });
    assert.equal(registration().amountPaid, 20);
    assert.equal(registration().totalAmount, 50);
    assert.equal(rows("registrationPayments").length, 1);
    assertObjectContains(rows("registrationPayments")[0], { kind: "charge", status: "succeeded", transactionId: "pi_1", amount: 20, currency: "usd", provider: "stripe" });
  });

  it("credits it once when they report it at the same moment", async () => {
    const results = await Promise.all([credit(), credit(), credit()]);
    assert.deepEqual(results.map((r) => r.result).sort(), ["credited", "duplicate", "duplicate"]);
    assert.equal(registration().amountPaid, 20);
  });

  it("does not credit again a payment recorded before ids came from the transaction", async () => {
    sqlite.exec("INSERT INTO registrationPayments VALUES ('old', 'C1', 'R1', NULL, 'stripe', 'pi_1', 'card', 20, 'usd', 'charge', 'succeeded', 'P1', '2026-12-01')");
    assert.equal((await credit()).result, "duplicate");
    assert.equal(registration().amountPaid, 0);
  });

  it("finishes for a request that died before raising the paid total", async () => {
    sqlite.exec(`INSERT INTO registrationPayments VALUES ('x', 'C1', 'R1', NULL, 'stripe', 'pi_1', 'card', 20, 'usd', 'charge', 'pending', 'P1', '${ago(5)}')`);
    assert.equal((await credit()).result, "credited");
    assert.equal(registration().amountPaid, 20);
    assert.equal(rows("registrationPayments")[0].status, "succeeded");
  });

  it("does not add the money twice when the request died after raising the paid total", async () => {
    sqlite.exec(`UPDATE registrations SET amountPaid = 20, status = 'confirmed' WHERE id = 'R1';
      INSERT INTO registrationPayments VALUES ('x', 'C1', 'R1', NULL, 'stripe', 'pi_1', 'card', 20, 'usd', 'charge', 'pending', 'P1', '${ago(5)}')`);
    assert.equal((await credit()).result, "credited");
    assert.equal(registration().amountPaid, 20);
    assert.equal(rows("registrationPayments")[0].status, "succeeded");
  });

  it("reports busy while another request is still recording the payment", async () => {
    sqlite.exec(`INSERT INTO registrationPayments VALUES ('x', 'C1', 'R1', NULL, 'stripe', 'pi_1', 'card', 20, 'usd', 'charge', 'pending', 'P1', '${ago(0)}')`);
    assert.equal((await credit()).result, "busy");
    assert.equal(registration().amountPaid, 0);
  });

  it("refuses a payment that already paid for another registration", async () => {
    await credit();
    assert.equal((await credit({ registrationId: "R2" })).result, "conflict");
    assert.equal(registration("R2").amountPaid, 0);
  });

  it("confirms on a balance payment only when it is paid in full", async () => {
    await credit({ kind: "balance" });
    assert.equal(registration().status, "pending");
    await credit({ kind: "balance", transactionId: "pi_2", amount: 30 });
    assertObjectContains(registration(), { status: "confirmed", amountPaid: 50 });
  });

  it("records money for a cancelled registration without reopening it", async () => {
    sqlite.exec("UPDATE registrations SET status = 'cancelled'");
    await credit();
    assertObjectContains(registration(), { status: "cancelled", amountPaid: 20 });
  });

  it("reports a registration that is gone, and never reads another church's", async () => {
    assert.equal((await credit({ registrationId: "R9" })).result, "missing");
    assert.equal((await RegistrationCreditHelper.credit(repos, "C2", charge())).result, "missing");
    assert.equal(rows("registrationPayments").length, 0);
  });
});

describe("RegistrationCreditHelper.completeSignup", () => {
  it("emits registration.created with the members and emails the registrant", async () => {
    const members = [{ id: "M1", firstName: "Pat" }];
    const signupRepos = { event: { load: async () => ({ id: "E1" }) }, registrationMember: { loadForRegistration: async () => members } } as unknown as Repos;
    await RegistrationCreditHelper.completeSignup(signupRepos, "C1", { id: "R1", eventId: "E1", personId: "P1", status: "confirmed" });
    assert.deepEqual(emit.mock.calls.map((c) => c.arguments.slice(0, 2)), [["C1", "registration.created"]]);
    assertObjectContains(emit.mock.calls[0].arguments[2], { id: "R1", status: "confirmed", members });
    assert.equal(sendConfirmationEmail.mock.calls[0].arguments[0], "pat@example.com");
  });
});

describe("RegistrationPaymentRepo.reserveCharge", () => {
  const repo = new RegistrationPaymentRepo();
  const stale = () => new Date(Date.now() - RegistrationCreditHelper.STALE_MS);

  it("lets one payment at a time through and stays out of the ledger", async () => {
    const holds = await Promise.all([repo.reserveCharge("C1", "R1", stale()), repo.reserveCharge("C1", "R1", stale())]);
    assert.equal(holds.filter(Boolean).length, 1);
    assert.deepEqual(await repo.loadForRegistration("C1", "R1"), []);
    await repo.delete("C1", holds.find(Boolean)!.id);
    const next = await repo.reserveCharge("C1", "R1", stale());
    assert.ok(next);
    assert.notEqual(next.key, holds.find(Boolean)!.key);
  });

  it("takes over a hold left by a dead request, once, with the same key", async () => {
    const dead = await repo.reserveCharge("C1", "R1", stale());
    sqlite.exec(`UPDATE registrationPayments SET createdDate = '${ago(5)}'`);
    const holds = await Promise.all([repo.reserveCharge("C1", "R1", stale()), repo.reserveCharge("C1", "R1", stale())]);
    assert.deepEqual(holds.filter(Boolean), [dead]);
  });
});
