import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Event, Registration, RegistrationCoupon, RegistrationMember, RegistrationPayment, RegistrationSelection, RegistrationSelectionChoice, RegistrationType } from "../../models/index.js";
import type { RegistrationController as RegistrationControllerType } from "../RegistrationController.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const loadPersonMock = mock.fn(async (_churchId: string, _personId: string): Promise<{ householdId: string; email: string } | null> => ({ householdId: "h1", email: "person@example.com" }));
// A plain formatter stands in for apihelper's CurrencyHelper.
mock.module("@churchapps/apihelper", { exports: { CurrencyHelper: { formatCurrencyWithLocale: (n: number, currency: string) => (currency === "usd" ? "$" : currency.toUpperCase() + " ") + n.toFixed(2) } } });
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const RegistrationHelper = { sendConfirmationEmail: mock.fn(), sendCancellationEmail: mock.fn(), sendWaitlistAvailabilityEmail: mock.fn(), sendBalanceReminderEmail: mock.fn() };
const { RegistrationPricingHelper } = await import("../../helpers/RegistrationPricingHelper.js");
const { RegistrationPaymentHelper } = await import("../../helpers/RegistrationPaymentHelper.js");
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { registrations: { view: "regView", edit: "regEdit" }, donations: { edit: "donEdit" } },
    RegistrationHelper,
    RegistrationPricingHelper,
    RegistrationPaymentHelper
  }
});
const mockLoadHouseholdPeople = mock.fn(async (_churchId: string, _personIds: string[]) => [{ id: "p1", householdId: "h1" }, { id: "p1kid", householdId: "h1" }]);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadPerson: (churchId: string, personId: string) => loadPersonMock(churchId, personId),
      loadChurch: mock.fn(async () => ({ name: "Grace", subDomain: "grace" })),
      loadHouseholdPeople: (churchId: string, personIds: string[]) => mockLoadHouseholdPeople(churchId, personIds),
      getOrCreateGuestPerson: mock.fn(async () => ({ personId: "guest1", householdId: "gh1", email: "guest@example.com" }))
    })
  }
});
const WebhookDispatcher = { emit: mock.fn() };
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher } });
const RepoManager = { getRepos: mock.fn(async (..._a: unknown[]): Promise<unknown> => ({ gateway: { loadAll: mock.fn(async () => [{ id: "g1", provider: "stripe" }]) } })) };
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager } });
const newProcessCharge = () => mock.fn(async (_gateway: unknown, _charge: { amount: number }, ..._rest: unknown[]): Promise<unknown> => undefined);
const GatewayService = { getGatewayForChurch: mock.fn(async () => ({ provider: "stripe", currency: "USD" })), prepareCharge: mock.fn(), processCharge: newProcessCharge(), allowsPaymentMethod: mock.fn(async (..._args: unknown[]) => true) };
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });
const consume = mock.fn(async (..._args: unknown[]) => true);
const isFull = mock.fn(async (..._args: unknown[]) => false);
mock.module("../../helpers/AnonymousRateLimiter.js", { exports: { AnonymousRateLimiter: { consume: (...args: unknown[]) => consume(...args), isFull: (...args: unknown[]) => isFull(...args), ipBucket: mock.fn((_req: unknown, scope: string) => ({ key: scope + ":ip", max: 1 })), keyBucket: mock.fn((scope: string, value: string) => ({ key: scope + ":" + value, max: 1 })) } } });
const Environment = { b1AdminRoot: "https://app.test", b1AppRoot: "https://{subdomain}.b1.test", supportEmail: "s@test" };
const withChurchTransaction = mock.fn(async (work: () => Promise<unknown>) => work());
mock.module("../../../../shared/infrastructure/ChurchTransaction.js", { exports: { withChurchTransaction } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment } });

const { RegistrationController } = await import("../RegistrationController.js");
const { CaptchaPass } = await import("../../../../shared/helpers/CaptchaPass.js");

type JsonResult = { obj: unknown; status: number };
// Actions return either the saved registration or the json(obj, status) stub's error shape.
type RegResult = Omit<Registration, "status"> & { status?: string | number; obj?: { error?: string; reason?: string; status?: string; code?: string } };
// MySQL DECIMAL columns come back as strings, so fixtures mirror that.
type DbRegistrationType = Omit<RegistrationType, "price"> & { price?: number | string };
type DbRegistrationCoupon = Omit<RegistrationCoupon, "value"> & { value?: number | string };

interface ControllerOpts {
  event?: Event;
  existingRegs?: Registration[];
  capacityOk?: boolean;
  existing?: Registration;
  couponUses?: number;
  promoted?: Registration | null;
  types?: DbRegistrationType[];
  selections?: RegistrationSelection[];
  coupon?: DbRegistrationCoupon;
  typeOk?: boolean;
  savedMembers?: RegistrationMember[];
  selOk?: boolean;
  auPersonId?: string;
  leaderGroupIds?: string[];
  checkAccess?: boolean;
  typeCount?: number;
  payments?: RegistrationPayment[];
  registeredPersonIds?: string[];
  activePeople?: number;
}

let processCharge = GatewayService.processCharge;

function makeController(opts: ControllerOpts = {}) {
  let inserted: Registration | undefined;
  const repos = {
    event: { load: mock.fn(async () => opts.event ?? { id: "e1", registrationEnabled: true, capacity: 50 }) },
    registration: {
      loadForEvent: mock.fn(async () => opts.existingRegs ?? []),
      atomicInsertWithCapacityCheck: mock.fn(async (reg: Registration, _capacity: number | null, _people: number) => { reg.id = "REGID"; inserted = { ...reg }; return opts.capacityOk ?? true; }),
      save: mock.fn(async (r: Registration) => { if (!r.id) r.id = "REGID"; return r; }),
      delete: mock.fn(),
      load: mock.fn(async () => opts.existing ?? inserted),
      updatePaidIfUnchanged: mock.fn(async (_c: string, _id: string, _expected: Registration, _next: Registration) => true),
      countActiveForEvent: mock.fn(async () => opts.activePeople ?? 0),
      countPeople: mock.fn(async (_c: string, _id: string) => 1),
      countActiveForCoupon: mock.fn(async () => opts.couponUses ?? 0),
      promoteFromWaitlist: mock.fn(async () => opts.promoted ?? null),
      restoreWithCapacityCheck: mock.fn(async (..._args: unknown[]) => opts.capacityOk ?? true),
      loadRegisteredPersonIds: mock.fn(async (_churchId: string, _eventId: string, personIds: string[], _excludeId?: string) => (opts.registeredPersonIds ?? []).filter((id) => personIds.includes(id)))
    },
    registrationType: { loadForEvent: mock.fn(async () => opts.types ?? []) },
    registrationSelection: { loadForEvent: mock.fn(async () => opts.selections ?? []) },
    registrationCoupon: { loadByCode: mock.fn(async () => opts.coupon), load: mock.fn(async () => opts.coupon) },
    registrationMember: {
      atomicInsertWithTypeCapacity: mock.fn(async (_m: RegistrationMember, _capacity: number | null) => opts.typeOk ?? true),
      deleteForRegistration: mock.fn(),
      loadForRegistration: mock.fn(async () => opts.savedMembers ?? []),
      loadForEvent: mock.fn(async () => opts.savedMembers ?? []),
      countActiveForType: mock.fn(async () => opts.typeCount ?? 0)
    },
    registrationSelectionChoice: { atomicInsertWithCapacityCheck: mock.fn(async () => opts.selOk ?? true), deleteForRegistration: mock.fn(), loadForRegistration: mock.fn(async (): Promise<RegistrationSelectionChoice[]> => []) },
    registrationPayment: {
      save: mock.fn(async (r: RegistrationPayment) => r),
      loadCharge: mock.fn(async (_c: string, _txn: string): Promise<RegistrationPayment | undefined> => undefined),
      claimCharge: mock.fn(async (p: RegistrationPayment) => { p.id = "PAYID"; return true; }),
      reserveCharge: mock.fn(async (): Promise<{ id: string; key: string } | null> => ({ id: "HOLD", key: "k1" })),
      delete: mock.fn(),
      deleteForRegistration: mock.fn(),
      loadForRegistration: mock.fn(async (): Promise<RegistrationPayment[]> => opts.payments ?? [])
    }
  };
  const au = { churchId: "c1", personId: opts.auPersonId ?? "admin1", leaderGroupIds: opts.leaderGroupIds ?? [], checkAccess: () => opts.checkAccess ?? true };
  const controller = new RegistrationController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    authUser: () => au,
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

beforeEach(() => { processCharge = GatewayService.processCharge = newProcessCharge(); });

describe("register — free event", () => {
  it("confirms without charging when total is 0", async () => {
    const { controller, repos } = makeController();
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", members: [{ firstName: "A", lastName: "B" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(result.status, "confirmed");
    assert.ok(repos.registration.atomicInsertWithCapacityCheck.mock.callCount() > 0);
  });
});

describe("register — paid event", () => {
  const types = [{ id: "t1", price: "45.00", capacity: 6, active: true }];

  it("charges the server-computed total (ignoring a tampered client amount) and records the payment", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx1", data: { id: "tx1", status: "succeeded", currency: "usd" } }));
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", amount: 999, members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 1);
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 45);
    assert.ok(repos.registrationPayment.save.mock.callCount() > 0);
    assert.equal(result.status, "confirmed");
    assert.equal(result.amountPaid, 45);
  });

  it("rolls back inserted rows and returns the gateway error when the charge declines", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: false, error: "Card declined" }));
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "Card declined");
    assert.ok(repos.registration.delete.mock.callCount() > 0);
    assert.ok(repos.registrationMember.deleteForRegistration.mock.callCount() > 0);
  });

  it("does not charge a payment method the caller may not use", async () => {
    GatewayService.allowsPaymentMethod.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "pm_9", customerId: "cus_9", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(processCharge.mock.callCount(), 0);
    assert.ok(repos.registration.delete.mock.callCount() > 0);
  });

  it("applies a percent coupon before charging", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx2", data: { id: "tx2", status: "succeeded" } }));
    const coupon = { id: "cp1", discountType: "percent", value: 10, active: true };
    const { controller } = makeController({ types, coupon, auPersonId: "p1" });
    await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", couponCode: "EARLYBIRD", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response);
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 40.5);
  });

  it("rejects an attendee type that does not belong to the event", async () => {
    const { controller } = makeController({ types });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", members: [{ firstName: "A", lastName: "B", registrationTypeId: "ghost" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "Invalid attendee type");
  });

  it("rejects an invalid coupon with its reason", async () => {
    const coupon = { id: "cp1", discountType: "percent", value: 10, active: false };
    const { controller } = makeController({ types, coupon });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", couponCode: "X", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(result.obj.reason, "inactive");
  });
});

describe("register — guest captcha", () => {
  const types = [{ id: "t1", name: "Adult", price: 30, active: true }];
  const body = (extra: Record<string, unknown> = {}) => ({ churchId: "c1", eventId: "e1", provider: "stripe", token: "pm_1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" }, members: [{ firstName: "G", lastName: "H", registrationTypeId: "t1" }], ...extra });

  beforeEach(() => { Object.assign(Environment, { captchaEnforce: true, jwtSecret: "test-secret" }); });
  afterEach(() => { Object.assign(Environment, { captchaEnforce: false, jwtSecret: undefined }); });

  it("refuses a paid guest registration without a pass, before charging, and rolls it back", async () => {
    const { controller, repos } = makeController({ types });
    const result = (await controller.register({ body: body() } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 403);
    assert.equal(processCharge.mock.callCount(), 0);
    assert.ok(repos.registration.delete.mock.callCount() > 0);
  });

  it("charges a paid guest registration that carries a valid pass", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, data: { status: "succeeded" }, transactionId: "tx1" }));
    const { controller } = makeController({ types });
    const result = (await controller.register({ body: body({ captchaPass: CaptchaPass.create("c1") }) } as express.Request, {} as express.Response)) as RegResult;
    assert.ok(processCharge.mock.callCount() > 0);
    assert.equal(result.status, "confirmed");
  });

  it("refuses a pass issued for another church", async () => {
    const { controller } = makeController({ types });
    const result = (await controller.register({ body: body({ captchaPass: CaptchaPass.create("other") }) } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 403);
    assert.equal(processCharge.mock.callCount(), 0);
  });

  it("lets a guest join the waitlist without a pass, since nothing is charged", async () => {
    const { controller } = makeController({ types, event: { id: "e1", registrationEnabled: true, capacity: 1, waitlistEnabled: true }, capacityOk: false });
    const result = (await controller.register({ body: body() } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "waitlisted");
  });

  it("asks someone signed in to another church for a pass, like a guest", async () => {
    const { controller, repos } = makeController({ types });
    Object.assign(controller, { authUser: () => ({ id: "u1", churchId: "other", personId: "p9", checkAccess: () => true }) });
    const result = (await controller.register({ body: body() } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 403);
    assert.equal(processCharge.mock.callCount(), 0);
    assert.ok(repos.registration.delete.mock.callCount() > 0);
  });

  it("does not ask a signed-in member for a pass", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, data: { status: "succeeded" }, transactionId: "tx1" }));
    const { controller } = makeController({ types });
    Object.assign(controller, { authUser: () => ({ id: "u1", churchId: "c1", personId: "p1", checkAccess: () => false }) });
    const result = (await controller.register({ body: body({ guestInfo: undefined, personId: "p1", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] }) } as express.Request, {} as express.Response)) as RegResult;
    assert.ok(processCharge.mock.callCount() > 0);
    assert.equal(result.status, "confirmed");
  });
});

describe("register — capacity and waitlist", () => {
  it("lands on the waitlist (no charge) when full and waitlist is enabled", async () => {
    const { controller, repos } = makeController({ event: { id: "e1", registrationEnabled: true, capacity: 1, waitlistEnabled: true }, capacityOk: false, types: [{ id: "t1", price: "45.00", active: true }] });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "waitlisted");
    assert.equal(processCharge.mock.callCount(), 0);
    assert.ok(repos.registration.save.mock.callCount() > 0);
  });

  it("returns 409 full when capacity is reached and waitlist is disabled", async () => {
    const { controller } = makeController({ event: { id: "e1", registrationEnabled: true, capacity: 1, waitlistEnabled: false }, capacityOk: false });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", members: [{ firstName: "A", lastName: "B" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.status, "full");
  });

  it("rolls back and returns 409 type-full when a per-type guard rejects", async () => {
    const { controller, repos } = makeController({ types: [{ id: "t1", price: "0", capacity: 2, active: true }], typeOk: false });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.status, "type-full");
    assert.ok(repos.registration.delete.mock.callCount() > 0);
  });
});

describe("pay", () => {
  it("charges the outstanding balance and increments amountPaid", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx3", data: { id: "tx3", status: "succeeded" } }));
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", personId: "p1", totalAmount: 100, amountPaid: 0, status: "pending" }, auPersonId: "p1" });
    const result = (await controller.pay("r1", { body: { provider: "stripe", token: "tok" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 100);
    assert.ok(repos.registrationPayment.save.mock.callCount() > 0);
    assert.equal(result.amountPaid, 100);
  });

  it("rejects when there is no balance due", async () => {
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", personId: "p1", totalAmount: 50, amountPaid: 50 }, auPersonId: "p1" });
    const result = (await controller.pay("r1", { body: { provider: "stripe", token: "tok" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(result.obj.error, "No balance due");
  });
});

describe("promote", () => {
  it("returns 409 when nothing can be promoted", async () => {
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1" }, promoted: null });
    const result = (await controller.promote("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
  });

  it("returns the promoted registration when a spot frees", async () => {
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1" }, promoted: { id: "r2", status: "pending", personId: "p2" } });
    const result = (await controller.promote("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "pending");
  });
});

describe("edit", () => {
  it("recomputes totalAmount from new members without charging", async () => {
    const types = [{ id: "t1", price: "20.00", active: true }];
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", amountPaid: 0 }, types, auPersonId: "p1", savedMembers: [{ registrationTypeId: "t1" }] });
    const result = (await controller.edit("r1", { body: { members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(result.totalAmount, 20);
    assert.ok(repos.registration.save.mock.callCount() > 0);
  });
});

describe("event capacity counts people", () => {
  const family = ["A", "B", "C"].map((firstName) => ({ firstName, lastName: "Lee" }));
  const put = (controller: RegistrationControllerType, members: object[]) => controller.edit("r1", { body: { members } } as express.Request, {} as express.Response) as Promise<RegResult>;

  it("asks for a place per attendee and saves them in the same transaction", async () => {
    const { controller, repos } = makeController();
    withChurchTransaction.mock.resetCalls();
    await controller.register({ body: { churchId: "c1", eventId: "e1", members: family } } as express.Request, {} as express.Response);
    assert.deepEqual(repos.registration.atomicInsertWithCapacityCheck.mock.calls[0].arguments.slice(1), [50, 3]);
    assert.equal(repos.registrationMember.atomicInsertWithTypeCapacity.mock.callCount(), 3);
    assert.equal(withChurchTransaction.mock.callCount(), 1);
  });

  it("refuses to add people past capacity and puts the old attendees back", async () => {
    const savedMembers = [{ id: "m1", firstName: "A", lastName: "Lee" }];
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" }, savedMembers, activePeople: 52 });
    const result = await put(controller, family);
    assert.equal(result.status, 409);
    assert.equal(result.obj.status, "full");
    assert.equal(repos.registrationMember.atomicInsertWithTypeCapacity.mock.calls.at(-1).arguments[0], savedMembers[0]);
    assert.equal(repos.registration.save.mock.callCount(), 0);
  });

  it("still allows swapping or removing people when the event is already over capacity", async () => {
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" }, savedMembers: family, activePeople: 60 });
    await put(controller, family.slice(0, 2));
    assert.equal(repos.registration.save.mock.callCount(), 1);
    // The place given up is offered to the waitlist, which has its own capacity check.
    assert.equal(repos.registration.promoteFromWaitlist.mock.callCount(), 1);
  });

  it("lets as many waiting people in as left", async () => {
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" } });
    repos.registration.countPeople.mock.mockImplementation(async (_c: string, id: string) => (id === "r1" ? 3 : 1));
    let n = 0;
    repos.registration.promoteFromWaitlist.mock.mockImplementation(async () => ({ id: "w" + (++n), status: "confirmed" }));
    await controller.cancel("r1", { body: null } as express.Request, {} as express.Response);
    assert.equal(n, 3);
  });
});

describe("review fixes", () => {
  it("refuses to take payment for a waitlisted registration", async () => {
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", personId: "p1", totalAmount: 100, amountPaid: 0, status: "waitlisted" }, auPersonId: "p1" });
    const result = (await controller.pay("r1", { body: { provider: "stripe", token: "tok" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assert.equal(processCharge.mock.callCount(), 0);
  });

  it("confirms a pending registration once the balance is paid", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx4", data: { id: "tx4", status: "succeeded" } }));
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", personId: "p1", totalAmount: 40, amountPaid: 0, status: "pending" }, auPersonId: "p1" });
    const result = (await controller.pay("r1", { body: { provider: "stripe", token: "tok" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "confirmed");
  });

  it("promotes the registration staff clicked", async () => {
    const { controller, repos } = makeController({ existing: { id: "r7", churchId: "c1", eventId: "e1" }, promoted: { id: "r7", status: "pending" } });
    await controller.promote("r7", { body: null } as express.Request, {} as express.Response);
    assertCalledWith(repos.registration.promoteFromWaitlist, "c1", "e1", 50, "r7");
  });

  it("restores the old members when an edit hits a type capacity", async () => {
    const types = [{ id: "t1", price: "0", capacity: 1, active: true }];
    const old = [{ id: "m1", churchId: "c1", registrationId: "r1", firstName: "Old", lastName: "Member" }];
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1" }, types, auPersonId: "p1", savedMembers: old });
    repos.registrationMember.atomicInsertWithTypeCapacity.mock.mockImplementation(async (_m: RegistrationMember, capacity: number | null) => capacity === null);
    const result = (await controller.edit("r1", { body: { members: [{ firstName: "New", lastName: "Member", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assert.deepEqual(repos.registrationMember.atomicInsertWithTypeCapacity.mock.calls.at(-1)?.arguments, [old[0], null]);
    assert.equal(repos.registration.save.mock.callCount(), 0);
  });

  it("rolls back when a coupon's max uses were taken concurrently", async () => {
    const coupon = { id: "cp1", code: "X", discountType: "amount", value: "5", maxUses: 1, active: true };
    const { controller, repos } = makeController({ coupon, couponUses: 0 });
    const couponCalls = repos.registration.countActiveForCoupon.mock.callCount();
    repos.registration.countActiveForCoupon.mock.mockImplementationOnce(async () => 0, couponCalls);
    repos.registration.countActiveForCoupon.mock.mockImplementationOnce(async () => 2, couponCalls + 1);
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", couponCode: "X", members: [{ firstName: "A", lastName: "B" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.ok(repos.registration.delete.mock.callCount() > 0);
  });
});

describe("attendee person links", () => {
  it("drops member personIds outside the registrant's household", async () => {
    const { controller, repos } = makeController({ auPersonId: "p1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", members: [{ firstName: "A", lastName: "B", personId: "p1" }, { firstName: "C", lastName: "D", personId: "stranger" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.deepEqual((result.members.map((m) => m.personId)), ["p1", null]);
    assert.equal(repos.registrationMember.atomicInsertWithTypeCapacity.mock.callCount(), 2);
  });
});

describe("paid attendee types are required", () => {
  const types = [{ id: "t1", price: "45.00", active: true }];

  it("rejects a register that omits attendee types on a paid event", async () => {
    const { controller, repos } = makeController({ types });
    const noType = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" }, members: [{ firstName: "A", lastName: "B" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(noType.status, 400);
    const noMembers = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" } } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(noMembers.status, 400);
    assert.equal(repos.registration.atomicInsertWithCapacityCheck.mock.callCount(), 0);
  });

  it("still allows free typed events without a type", async () => {
    const { controller } = makeController({ types: [{ id: "t1", price: "0", active: true }] });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", members: [{ firstName: "A", lastName: "B" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "confirmed");
  });

  it("rejects a self edit that strips paid types", async () => {
    const { controller } = makeController({ types, checkAccess: false, auPersonId: "p1", existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", totalAmount: 45, amountPaid: 0, status: "pending" } });
    const result = (await controller.edit("r1", { body: { members: [{ firstName: "A", lastName: "B" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
  });
});

describe("anonymous rate limit", () => {
  it("returns 429 when the anonymous limiter is exhausted", async () => {
    consume.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = makeController();
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" } } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 429);
    assert.equal(repos.registration.atomicInsertWithCapacityCheck.mock.callCount(), 0);
  });

  it("counts someone signed in to another church like a guest", async () => {
    consume.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = makeController();
    Object.assign(controller, { authUser: () => ({ id: "u1", churchId: "other", personId: "p9", checkAccess: () => true }) });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" } } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 429);
    assert.equal(repos.registration.atomicInsertWithCapacityCheck.mock.callCount(), 0);
  });

  it("throttles anonymous coupon validation", async () => {
    consume.mock.mockImplementationOnce(async () => false);
    const { controller } = makeController();
    const result = (await controller.validateCoupon({ body: { churchId: "c1", eventId: "e1", code: "X" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 429);
  });
});

describe("declined payment limit", () => {
  const types = [{ id: "t1", name: "Adult", price: 30, active: true }];
  const member = { id: "u1", churchId: "c1", personId: "p1", checkAccess: () => false };
  const signup = { body: { churchId: "c1", eventId: "e1", provider: "stripe", token: "pm_1", personId: "p1", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] } } as express.Request;
  const payReq = { body: { provider: "stripe", token: "tok" } } as express.Request;
  const existing: Registration = { id: "r1", churchId: "c1", personId: "p1", totalAmount: 100, amountPaid: 0, status: "pending" };
  const payController = (checkAccess: boolean) => {
    const made = makeController({ existing, auPersonId: "p1", checkAccess });
    Object.assign(made.controller, { actionWrapper: (_req: express.Request, _res: express.Response, action: (a: unknown) => unknown) => action({ ...member, checkAccess: () => checkAccess }) });
    return made;
  };
  const countedDeclines = () => consume.mock.calls.filter((c) => JSON.stringify(c.arguments).includes("registration-decline:u1")).length;

  beforeEach(() => { consume.mock.resetCalls(); });

  it("counts a member's declined sign-up by login", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: false, error: "Declined" }));
    const { controller } = makeController({ types });
    Object.assign(controller, { authUser: () => member });
    assert.equal(((await controller.register(signup, {} as express.Response)) as RegResult).status, 400);
    assert.equal(countedDeclines(), 1);
  });

  it("stops charging sign-ups once too many were declined, and rolls the registration back", async () => {
    isFull.mock.mockImplementationOnce(async () => true);
    const { controller, repos } = makeController({ types });
    Object.assign(controller, { authUser: () => member });
    assert.equal(((await controller.register(signup, {} as express.Response)) as RegResult).status, 429);
    assert.equal(processCharge.mock.callCount(), 0);
    assert.ok(repos.registration.delete.mock.callCount() > 0);
  });

  it("counts declined balance payments and stops charging at the limit", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: false, error: "Declined" }));
    const { controller } = payController(false);
    assert.equal(((await controller.pay("r1", payReq, {} as express.Response)) as RegResult).status, 400);
    assert.equal(countedDeclines(), 1);
    isFull.mock.mockImplementationOnce(async () => true);
    assert.equal(((await controller.pay("r1", payReq, {} as express.Response)) as RegResult).status, 429);
    assert.equal(processCharge.mock.callCount(), 1);
  });

  it("does not count staff taking payments", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: false, error: "Declined" }));
    const { controller } = payController(true);
    await controller.pay("r1", payReq, {} as express.Response);
    assert.equal(countedDeclines(), 0);
  });
});

describe("guest registration privacy (M29)", () => {
  it("does not link household people or echo person ids to an anonymous guest", async () => {
    const { controller } = makeController({ auPersonId: "" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "victim@x.com" }, members: [{ firstName: "Kid", lastName: "H", personId: "p1kid" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.personId, undefined);
    assert.equal(result.householdId, undefined);
    assert.equal(result.members[0].personId, null);
  });
});

describe("event registrations for the event's group leaders", () => {
  it("lets a leader of the event's group list its registrations", async () => {
    const { controller } = makeController({ checkAccess: false, leaderGroupIds: ["g1"], event: { id: "e1", groupId: "g1" }, existingRegs: [{ id: "r1" }] });
    const result = await controller.getForEvent("e1", {} as express.Request, {} as express.Response);
    assert.deepEqual(((result as Registration[]).map((r) => r.id)), ["r1"]);
  });

  it("loads the whole roster's members in one read", async () => {
    const savedMembers = [{ id: "m1", registrationId: "r1" }, { id: "m2", registrationId: "r2" }, { id: "m3", registrationId: "r1" }];
    const { controller, repos } = makeController({ existingRegs: [{ id: "r1" }, { id: "r2" }, { id: "r3" }], savedMembers });
    const result = await controller.getForEvent("e1", {} as express.Request, {} as express.Response) as Registration[];
    assert.deepEqual(result.map((r) => r.members.map((m) => m.id)), [["m1", "m3"], ["m2"], []]);
    assert.equal(repos.registrationMember.loadForEvent.mock.callCount(), 1);
    assert.equal(repos.registrationMember.loadForRegistration.mock.callCount(), 0);
  });

  it("refuses a leader of a different group", async () => {
    const { controller } = makeController({ checkAccess: false, leaderGroupIds: ["g2"], event: { id: "e1", groupId: "g1" } });
    const result = await controller.getForEvent("e1", {} as express.Request, {} as express.Response);
    assert.equal(((result as JsonResult).status), 401);
  });
});

describe("issue 1417 — staff Add Attendee and pay later", () => {
  const types = [{ id: "t1", price: "45.00", active: true }];

  it("lets staff register another person on a paid type with a balance due and no charge", async () => {
    const { controller } = makeController({ types, auPersonId: "admin1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p2", members: [{ personId: "p2", firstName: "Donald", lastName: "Clark", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(result.status, "pending");
    assert.equal(result.personId, "p2");
    assert.equal(result.totalAmount, 45);
    assert.equal(result.amountPaid, 0);
    assert.equal(result.members[0].personId, "p2");
  });

  it("keeps the person when staff add someone to a free event", async () => {
    const { controller } = makeController({ auPersonId: "admin1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p2", members: [{ personId: "p2", firstName: "Sam", lastName: "Demo" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "confirmed");
    assert.equal(result.personId, "p2");
    assert.equal(result.members[0].personId, "p2");
  });

  it("does not let a non-staff user register someone else", async () => {
    const { controller } = makeController({ auPersonId: "p1", checkAccess: false });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p2", members: [{ personId: "p2", firstName: "Sam", lastName: "Demo" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.personId, null);
  });

  it("saves a paid registration as pending with a balance due when the church has no gateway", async () => {
    RepoManager.getRepos.mock.mockImplementationOnce(async () => ({ gateway: { loadAll: mock.fn(async (): Promise<{ id: string; provider: string }[]> => []) } }));
    const { controller } = makeController({ types, auPersonId: "" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" }, members: [{ firstName: "G", lastName: "H", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(result.status, "pending");
    assert.equal(result.totalAmount, 45);
    assert.equal(result.amountPaid, 0);
  });

  it("still requires payment when the church has a gateway", async () => {
    RepoManager.getRepos.mock.mockImplementationOnce(async () => ({ gateway: { loadAll: mock.fn(async () => [{ id: "g1", provider: "stripe" }]) } }));
    const { controller } = makeController({ types, auPersonId: "" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", guestInfo: { firstName: "G", lastName: "H", email: "g@x.com" }, members: [{ firstName: "G", lastName: "H", registrationTypeId: "t1" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
  });

  it("links the waitlist promotion email to the member registrations page", async () => {
    const send = RegistrationHelper.sendWaitlistAvailabilityEmail;
    send.mock.resetCalls();
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1" }, promoted: { id: "r1", status: "pending", personId: "p2", totalAmount: 45, amountPaid: 0 } });
    await controller.promote("r1", { body: null } as express.Request, {} as express.Response);
    assert.equal(send.mock.calls[0].arguments[3], "https://grace.b1.test/mobile/registrations");
  });
});

describe("staff restore of a cancelled registration", () => {
  const cancelled = (extra: Partial<Registration> = {}): Registration => ({ id: "r1", churchId: "c1", eventId: "e1", personId: "p2", status: "cancelled", cancelledDate: new Date(), totalAmount: 45, amountPaid: 0, ...extra });
  const restore = (controller: RegistrationControllerType) => controller.restore("r1", { body: null } as express.Request, {} as express.Response) as Promise<RegResult>;

  it("restores to pending when a balance is due, church-scoped, with the event capacity", async () => {
    const { controller, repos } = makeController({ existing: cancelled() });
    const result = await restore(controller);
    assert.equal(result.status, "pending");
    assert.equal(result.cancelledDate, null);
    assertCalledWith(repos.registration.load, "c1", "r1");
    assertCalledWith(repos.registration.restoreWithCapacityCheck, "c1", "r1", "e1", "pending", 50);
  });

  it("restores to confirmed when fully paid", async () => {
    const { controller, repos } = makeController({ existing: cancelled({ amountPaid: 45 }) });
    const result = await restore(controller);
    assert.equal(result.status, "confirmed");
    assert.equal(repos.registration.restoreWithCapacityCheck.mock.calls[0].arguments[3], "confirmed");
  });

  it("refuses when the event is full", async () => {
    const { controller } = makeController({ existing: cancelled(), capacityOk: false });
    const result = await restore(controller);
    assert.equal(result.status, 409);
    assert.equal(result.obj.code, "event-full");
  });

  it("puts it back to cancelled when an attendee type is over capacity", async () => {
    const { controller, repos } = makeController({ existing: cancelled(), types: [{ id: "t1", price: "45", capacity: 2, active: true }], savedMembers: [{ id: "m1", registrationTypeId: "t1" }], typeCount: 3 });
    const result = await restore(controller);
    assert.equal(result.status, 409);
    assert.equal(result.obj.code, "type-full");
    assertCalledWithMatching(repos.registration.save, { id: "r1", status: "cancelled" });
  });

  it("keeps it when the attendee type still has room", async () => {
    const { controller, repos } = makeController({ existing: cancelled(), types: [{ id: "t1", price: "45", capacity: 2, active: true }], savedMembers: [{ id: "m1", registrationTypeId: "t1" }], typeCount: 2 });
    const result = await restore(controller);
    assert.equal(result.status, "pending");
    assert.equal(repos.registration.save.mock.callCount(), 0);
  });

  it("refuses when the person has registered again since", async () => {
    const { controller, repos } = makeController({ existing: cancelled(), registeredPersonIds: ["p2"] });
    const result = await restore(controller);
    assert.equal(result.status, 409);
    assertCalledWith(repos.registration.loadRegisteredPersonIds, "c1", "e1", ["p2"], "r1");
    assert.equal(repos.registration.restoreWithCapacityCheck.mock.callCount(), 0);
  });

  it("refuses when an attendee on it has been registered again since", async () => {
    const { controller, repos } = makeController({ existing: cancelled(), savedMembers: [{ id: "m1", personId: "p2kid", firstName: "K", lastName: "D" }], registeredPersonIds: ["p2kid"] });
    const result = await restore(controller);
    assert.equal(result.status, 409);
    assertCalledWith(repos.registration.loadRegisteredPersonIds, "c1", "e1", ["p2", "p2kid"], "r1");
    assert.equal(repos.registration.restoreWithCapacityCheck.mock.callCount(), 0);
  });

  it("requires Registrations Edit", async () => {
    const { controller, repos } = makeController({ existing: cancelled({ personId: "p1" }), auPersonId: "p1", checkAccess: false });
    const result = await restore(controller);
    assert.equal(result.status, 401);
    assert.equal(repos.registration.restoreWithCapacityCheck.mock.callCount(), 0);
  });

  it("returns 404 for a registration outside the user's church", async () => {
    const { controller, repos } = makeController({ existing: undefined });
    const result = await restore(controller);
    assert.equal(result.status, 404);
    assertCalledWith(repos.registration.load, "c1", "r1");
    assert.equal(repos.registration.restoreWithCapacityCheck.mock.callCount(), 0);
  });

  it("rejects a registration that is not cancelled", async () => {
    const { controller } = makeController({ existing: cancelled({ status: "confirmed" }) });
    const result = await restore(controller);
    assert.equal(result.status, 400);
  });
});

describe("delete is blocked once a registration has payments", () => {
  it("refuses with a message code and leaves the rows alone", async () => {
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1" }, payments: [{ id: "pay1", amount: 45 }] });
    const result = (await controller.delete("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.code, "registration-has-payments");
    assert.equal(repos.registration.delete.mock.callCount(), 0);
    assert.equal(repos.registrationPayment.deleteForRegistration.mock.callCount(), 0);
  });

  it("still deletes a registration with no payments", async () => {
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1" } });
    await controller.delete("r1", { body: null } as express.Request, {} as express.Response);
    assertCalledWith(repos.registration.delete, "c1", "r1");
  });
});

describe("staff edit of a registration", () => {
  const types = [{ id: "t1", price: "45.00", capacity: 6, active: true }, { id: "t2", price: "20.00", capacity: 1, active: true }];
  const existing = (): Registration => ({ id: "r1", churchId: "c1", eventId: "e1", personId: "p2", status: "pending", totalAmount: 45, amountPaid: 0 });

  it("recalculates the total when staff change types and add a person", async () => {
    const savedMembers = [{ firstName: "A", lastName: "B", registrationTypeId: "t2" }, { firstName: "C", lastName: "D", registrationTypeId: "t1" }];
    const { controller } = makeController({ types, existing: existing(), savedMembers });
    const result = (await controller.edit("r1", { body: { members: savedMembers } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.totalAmount, 65);
  });

  it("enforces attendee type capacity for staff", async () => {
    const { controller } = makeController({ types, existing: existing(), typeOk: false });
    const result = (await controller.edit("r1", { body: { members: [{ firstName: "A", lastName: "B", registrationTypeId: "t2" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
  });
});

describe("household members already registered", () => {
  it("checks only the caller's own household, in the caller's church", async () => {
    mockLoadHouseholdPeople.mock.resetCalls();
    const { controller, repos } = makeController({ auPersonId: "p1", registeredPersonIds: ["p1kid", "stranger"] });
    const result = await controller.getHouseholdRegisteredForEvent("e1", {} as express.Request, {} as express.Response);
    assertCalledWith(mockLoadHouseholdPeople, "c1", ["p1"]);
    assertCalledWith(repos.registration.loadRegisteredPersonIds, "c1", "e1", ["p1", "p1kid"]);
    assert.deepEqual(result, { personIds: ["p1kid"] });
  });

  it("returns nothing for a login with no person record", async () => {
    const { controller, repos } = makeController({ auPersonId: "" });
    const result = await controller.getHouseholdRegisteredForEvent("e1", {} as express.Request, {} as express.Response);
    assert.deepEqual(result, { personIds: [] });
    assert.equal(repos.registration.loadRegisteredPersonIds.mock.callCount(), 0);
  });

  it("refuses to register a household child who is already on an active registration", async () => {
    const { controller, repos } = makeController({ auPersonId: "p1", checkAccess: false, registeredPersonIds: ["p1kid"] });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", members: [{ firstName: "A", lastName: "B", personId: "p1" }, { firstName: "Kid", lastName: "B", personId: "p1kid" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assertObjectContains(result.obj, { status: "already-registered", personIds: ["p1kid"] });
    assertCalledWith(repos.registration.loadRegisteredPersonIds, "c1", "e1", ["p1", "p1kid"]);
    assert.equal(repos.registration.atomicInsertWithCapacityCheck.mock.callCount(), 0);
  });

  it("refuses a staff add of someone already registered", async () => {
    const { controller, repos } = makeController({ auPersonId: "admin1", registeredPersonIds: ["p2"] });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p2", members: [{ personId: "p2", firstName: "Sam", lastName: "Demo" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assert.equal(repos.registration.atomicInsertWithCapacityCheck.mock.callCount(), 0);
  });

  it("registers household people who are not yet on a registration", async () => {
    const { controller } = makeController({ auPersonId: "p1", checkAccess: false, registeredPersonIds: ["someoneElse"] });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", members: [{ firstName: "A", lastName: "B", personId: "p1" }, { firstName: "Kid", lastName: "B", personId: "p1kid" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "confirmed");
  });

  it("refuses an edit that adds someone already on another registration, before touching members", async () => {
    const { controller, repos } = makeController({ auPersonId: "p1", checkAccess: false, registeredPersonIds: ["p1kid"], existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" } });
    const result = (await controller.edit("r1", { body: { members: [{ firstName: "A", lastName: "B", personId: "p1" }, { firstName: "Kid", lastName: "B", personId: "p1kid" }] } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 409);
    assertCalledWith(repos.registration.loadRegisteredPersonIds, "c1", "e1", ["p1", "p1kid"], "r1");
    assert.equal(repos.registrationMember.deleteForRegistration.mock.callCount(), 0);
  });
});

describe("answering questions after signup", () => {
  it("lets the registrant link a form submission without repricing the registration", async () => {
    const types = [{ id: "t1", price: "60.00", active: true }];
    const { controller, repos } = makeController({ types, auPersonId: "p1", checkAccess: false, savedMembers: [{ registrationTypeId: "t1" }], existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", totalAmount: 45, amountPaid: 45, status: "confirmed" } });
    const result = (await controller.edit("r1", { body: { formSubmissionId: "fs1" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.formSubmissionId, "fs1");
    assert.equal(result.totalAmount, 45);
    assertCalledWithMatching(repos.registration.save, { id: "r1", formSubmissionId: "fs1", totalAmount: 45 });
  });

  it("refuses to link answers to someone else's registration", async () => {
    const { controller, repos } = makeController({ auPersonId: "p9", checkAccess: false, existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" } });
    const result = (await controller.edit("r1", { body: { formSubmissionId: "fs1" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 401);
    assert.equal(repos.registration.save.mock.callCount(), 0);
  });
});

describe("cancel fires registration.cancelled", () => {
  const emit = WebhookDispatcher.emit;
  beforeEach(() => emit.mock.resetCalls());

  it("emits once, with the members, when a registration is cancelled", async () => {
    const members = [{ id: "m1", firstName: "A", lastName: "B" }];
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" }, savedMembers: members });
    const result = (await controller.cancel("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "cancelled");
    const cancelled = emit.mock.calls.filter((c) => c.arguments[1] === "registration.cancelled").map((c) => c.arguments);
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0][0], "c1");
    assertObjectContains(cancelled[0][2], { id: "r1", eventId: "e1", personId: "p1", status: "cancelled", members });
  });

  it("does not emit when the registration was already cancelled", async () => {
    const { controller, repos } = makeController({ existing: { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "cancelled" } });
    const result = (await controller.cancel("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(repos.registration.save.mock.callCount(), 0);
    assert.equal(emit.mock.callCount(), 0);
  });
});

describe("balance reminders", () => {
  const send = RegistrationHelper.sendBalanceReminderEmail;
  beforeEach(() => { send.mock.resetCalls(); loadPersonMock.mock.resetCalls(); });

  const regs: Registration[] = [
    { id: "owes", churchId: "c1", eventId: "e1", personId: "p1", status: "pending", totalAmount: "45.00" as unknown as number, amountPaid: "20.00" as unknown as number },
    { id: "confirmedOwes", churchId: "c1", eventId: "e1", personId: "p2", status: "confirmed", totalAmount: 30, amountPaid: 0 },
    { id: "paid", churchId: "c1", eventId: "e1", personId: "p3", status: "confirmed", totalAmount: 45, amountPaid: 45 },
    { id: "free", churchId: "c1", eventId: "e1", personId: "p4", status: "confirmed", totalAmount: 0, amountPaid: 0 },
    { id: "cancelled", churchId: "c1", eventId: "e1", personId: "p5", status: "cancelled", totalAmount: 45, amountPaid: 0 },
    { id: "waitlisted", churchId: "c1", eventId: "e1", personId: "p6", status: "waitlisted", totalAmount: 45, amountPaid: 0 }
  ];

  it("emails each active registrant with a balance their total, paid, balance and pay link", async () => {
    const { controller, repos } = makeController({ existingRegs: regs, event: { id: "e1", title: "Camp" } });
    const result = (await controller.sendBalanceReminders("e1", { body: null } as express.Request, {} as express.Response)) as { sent: number };
    assert.deepEqual(result, { sent: 2 });
    assertCalledWith(repos.event.load, "c1", "e1");
    assertCalledWith(repos.registration.loadForEvent, "c1", "e1");
    assert.deepEqual((loadPersonMock.mock.calls.map((c) => c.arguments[1])), ["p1", "p2"]);
    assert.equal((loadPersonMock.mock.calls.every((c) => c.arguments[0] === "c1")), true);
    assert.equal(send.mock.callCount(), 2);
    const [email, churchName, event, amounts, payUrl] = send.mock.calls[0].arguments as [string, string, Event, unknown, string];
    assert.equal(email, "person@example.com");
    assert.equal(churchName, "Grace");
    assert.equal(event.title, "Camp");
    assert.deepEqual(amounts, { total: "$45.00", paid: "$20.00", balance: "$25.00" });
    assert.equal(payUrl, "https://grace.b1.test/mobile/registrations");
    assert.deepEqual(send.mock.calls[1].arguments[3], { total: "$30.00", paid: "$0.00", balance: "$30.00" });
  });

  it("does not count registrants without an email", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ householdId: "h1", email: "" }));
    const { controller } = makeController({ existingRegs: regs, event: { id: "e1", title: "Camp" } });
    const result = (await controller.sendBalanceReminders("e1", { body: null } as express.Request, {} as express.Response)) as { sent: number };
    assert.deepEqual(result, { sent: 1 });
    assert.equal(send.mock.callCount(), 1);
  });

  it("requires Registrations Edit", async () => {
    const { controller, repos } = makeController({ existingRegs: regs, checkAccess: false });
    const result = (await controller.sendBalanceReminders("e1", { body: null } as express.Request, {} as express.Response)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.registration.loadForEvent.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
  });

  it("returns 404 for an event outside the staff member's church", async () => {
    const { controller, repos } = makeController({ existingRegs: regs });
    repos.event.load.mock.mockImplementationOnce(async () => null);
    const result = (await controller.sendBalanceReminders("other", { body: null } as express.Request, {} as express.Response)) as JsonResult;
    assert.equal(result.status, 404);
    assertCalledWith(repos.event.load, "c1", "other");
    assert.equal(send.mock.callCount(), 0);
  });
});

describe("member self-cancel setting", () => {
  const existing = { id: "r1", churchId: "c1", eventId: "e1", personId: "p1", status: "confirmed" };

  it("refuses a member's own cancel when the event turns self-cancel off", async () => {
    const { controller, repos } = makeController({ existing, auPersonId: "p1", checkAccess: false, event: { id: "e1", registrationEnabled: true, allowSelfCancel: false } });
    const result = (await controller.cancel("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 403);
    assert.equal(repos.registration.save.mock.callCount(), 0);
  });

  it("still lets staff cancel when self-cancel is off", async () => {
    const { controller, repos } = makeController({ existing: { ...existing }, auPersonId: "admin1", checkAccess: true, event: { id: "e1", registrationEnabled: true, allowSelfCancel: false } });
    const result = (await controller.cancel("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, "cancelled");
    assert.ok(repos.registration.save.mock.callCount() > 0);
  });

  it("lets a member cancel when the setting is on or the event predates it", async () => {
    for (const event of [{ id: "e1", allowSelfCancel: true }, { id: "e1" }]) {
      const { controller } = makeController({ existing: { ...existing }, auPersonId: "p1", checkAccess: false, event });
      const result = (await controller.cancel("r1", { body: null } as express.Request, {} as express.Response)) as RegResult;
      assert.equal(result.status, "cancelled");
    }
  });
});

describe("pay later setting", () => {
  const types = [{ id: "t1", price: "45.00", active: true }];
  const body = { churchId: "c1", eventId: "e1", personId: "p1", payLater: true, members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }] };

  it("saves a pay-later registration with the full balance due when the event allows it", async () => {
    const { controller } = makeController({ types, auPersonId: "p1", checkAccess: false, event: { id: "e1", registrationEnabled: true, allowPayLater: true } });
    const result = (await controller.register({ body } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(result.status, "pending");
    assert.equal(result.totalAmount, 45);
    assert.equal(result.amountPaid, 0);
  });

  it("refuses pay later when the church has a gateway and the event does not allow it", async () => {
    const { controller, repos } = makeController({ types, auPersonId: "p1", checkAccess: false, event: { id: "e1", registrationEnabled: true } });
    const result = (await controller.register({ body } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(result.status, 400);
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(repos.registration.atomicInsertWithCapacityCheck.mock.callCount(), 0);
  });

  it("accepts pay later without the setting when the church has no gateway", async () => {
    RepoManager.getRepos.mock.mockImplementationOnce(async () => ({ gateway: { loadAll: mock.fn(async (): Promise<{ id: string; provider: string }[]> => []) } }));
    const { controller } = makeController({ types, auPersonId: "p1", checkAccess: false, event: { id: "e1", registrationEnabled: true } });
    const result = (await controller.register({ body } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.callCount(), 0);
    assert.equal(result.status, "pending");
  });
});

describe("attendee type deposits", () => {
  const types = [{ id: "camper", price: "300.00", depositAmount: "50.00", active: true }, { id: "leader", price: "100.00", active: true }];
  const selections = [{ id: "shirt", price: 15, active: true }];
  const member = (registrationTypeId: string) => ({ firstName: "A", lastName: "B", registrationTypeId });

  it("charges each deposit attendee's deposit plus full price for the rest, ignoring a client amount, and leaves a balance", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx9", data: { id: "tx9", status: "succeeded" } }));
    const { controller, repos } = makeController({ types, selections, auPersonId: "p1" });
    const result = (await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", amount: 1, members: [member("camper"), member("camper"), member("leader")], selections: [{ selectionId: "shirt", quantity: 2 }] } } as express.Request, {} as express.Response)) as RegResult;
    // 2 x 50 deposit + 100 leader + 2 x 15 shirts
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 230);
    assert.equal(((repos.registrationPayment.save.mock.calls[0].arguments as RegistrationPayment[])[0].amount), 230);
    assert.equal(result.totalAmount, 730);
    assert.equal(result.amountPaid, 230);
  });

  it("never charges more than the discounted total", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx10", data: { id: "tx10", status: "succeeded" } }));
    const coupon = { id: "cp1", discountType: "amount", value: 280, active: true };
    const { controller } = makeController({ types, coupon, auPersonId: "p1" });
    await controller.register({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", couponCode: "X", members: [member("camper")] } } as express.Request, {} as express.Response);
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 20);
  });

  it("lets the member pay the remaining balance after a deposit", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx11", data: { id: "tx11", status: "succeeded" } }));
    const { controller } = makeController({ existing: { id: "r1", churchId: "c1", personId: "p1", totalAmount: 300, amountPaid: 50, status: "confirmed" }, auPersonId: "p1" });
    const result = (await controller.pay("r1", { body: { provider: "stripe", token: "tok" } } as express.Request, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 250);
    assert.equal(result.amountPaid, 300);
  });

  it("rejects saving a deposit above the type price", async () => {
    const { controller, repos } = makeController();
    const save = mock.fn();
    Object.assign(repos, { registrationType: { ...repos.registrationType, save } });
    const result = (await controller.saveType({ body: [{ name: "Camper", price: 100, depositAmount: 150 }] } as express.Request, {} as express.Response)) as unknown as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(save.mock.callCount(), 0);
  });
});

describe("saveType body shape", () => {
  // Prod 2026-12-11: POST /content/registrations/types with a single object answered 500 (req.body.some is not a function).
  it("answers 400 when the body is not an array", async () => {
    const { controller } = makeController();
    const result = (await controller.saveType({ body: { name: "Adult", price: 10 } } as unknown as express.Request, {} as express.Response)) as { status: number };
    assert.equal(result.status, 400);
  });
});

describe("registration charges", () => {
  const types = [{ id: "t1", price: "5000", active: true }];
  const signup = (extra: Record<string, unknown> = {}) => ({ body: { churchId: "c1", eventId: "e1", personId: "p1", provider: "stripe", token: "tok", members: [{ firstName: "A", lastName: "B", registrationTypeId: "t1" }], ...extra } } as express.Request);
  const owing = (extra: Partial<Registration> = {}): Registration => ({ id: "r1", churchId: "c1", personId: "p1", totalAmount: 100, amountPaid: 40, status: "confirmed", ...extra });
  const payReq = { body: { provider: "stripe", token: "tok" } } as express.Request;
  const succeed = () => processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "tx1", data: { id: "tx1", status: "succeeded" } }));
  const chargeSent = () => processCharge.mock.calls[0].arguments[1] as unknown as { currency: string; registration: unknown; idempotencyKey: string };

  beforeEach(() => WebhookDispatcher.emit.mock.resetCalls());

  it("charges and records the gateway's currency, not the client's", async () => {
    succeed();
    GatewayService.getGatewayForChurch.mock.mockImplementationOnce(async () => ({ provider: "stripe", currency: "JPY" }));
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    await controller.register(signup({ currency: "vnd" }), {} as express.Response);
    assert.equal(chargeSent().currency, "jpy");
    assert.deepEqual(chargeSent().registration, { id: "REGID", kind: "signup" });
    assertCalledWithMatching(repos.registrationPayment.save, { currency: "jpy", amount: 5000, status: "succeeded" });
  });

  it("leaves a sign-up waiting for 3-D Secure uncredited and unannounced", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: true, transactionId: "pi_1", data: { id: "pi_1", status: "requires_action", client_secret: "s" } }));
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    const result = (await controller.register(signup(), {} as express.Response)) as RegResult;
    assert.equal(result.status, "pending");
    assert.equal(repos.registrationPayment.claimCharge.mock.callCount(), 0);
    assert.equal(WebhookDispatcher.emit.mock.callCount(), 0);
  });

  it("does not announce the sign-up again when the webhook credited it first", async () => {
    succeed();
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    repos.registrationPayment.loadCharge.mock.mockImplementation(async () => ({ id: "PAY1", registrationId: "REGID", status: "succeeded" }));
    const result = (await controller.register(signup(), {} as express.Response)) as RegResult;
    assert.equal(result.id, "REGID");
    assert.equal(repos.registration.updatePaidIfUnchanged.mock.callCount(), 0);
    assert.equal(WebhookDispatcher.emit.mock.callCount(), 0);
  });

  it("refuses a payment reference that paid for another registration", async () => {
    succeed();
    const { controller, repos } = makeController({ types, auPersonId: "p1" });
    repos.registrationPayment.loadCharge.mock.mockImplementation(async () => ({ id: "PAY1", registrationId: "OTHER", status: "succeeded" }));
    assert.equal(((await controller.register(signup(), {} as express.Response)) as RegResult).status, 409);
    assert.equal(repos.registration.delete.mock.callCount(), 1);
  });

  it("refuses to take payment for a cancelled registration", async () => {
    const { controller } = makeController({ existing: owing({ status: "cancelled" }), auPersonId: "p1" });
    assert.equal(((await controller.pay("r1", payReq, {} as express.Response)) as RegResult).status, 409);
    assert.equal(processCharge.mock.callCount(), 0);
  });

  it("does not charge while another payment on the registration is in progress", async () => {
    const { controller, repos } = makeController({ existing: owing(), auPersonId: "p1" });
    repos.registrationPayment.reserveCharge.mock.mockImplementation(async () => null);
    assert.equal(((await controller.pay("r1", payReq, {} as express.Response)) as RegResult).status, 409);
    assert.equal(processCharge.mock.callCount(), 0);
  });

  it("charges the balance read under the hold, tagged and keyed, then releases it", async () => {
    succeed();
    const { controller, repos } = makeController({ existing: owing(), auPersonId: "p1" });
    const result = (await controller.pay("r1", payReq, {} as express.Response)) as RegResult;
    assert.equal(processCharge.mock.calls[0].arguments[1].amount, 60);
    assert.deepEqual(chargeSent().registration, { id: "r1", kind: "balance" });
    assert.equal(chargeSent().idempotencyKey, "registration-balance-r1-k1");
    assert.equal(result.amountPaid, 100);
    assertCalledWith(repos.registrationPayment.delete, "c1", "HOLD");
  });

  it("releases the hold when the charge is declined", async () => {
    processCharge.mock.mockImplementation(async () => ({ success: false, error: "Card declined" }));
    const { controller, repos } = makeController({ existing: owing(), auPersonId: "p1" });
    assert.equal(((await controller.pay("r1", payReq, {} as express.Response)) as RegResult).status, 400);
    assertCalledWith(repos.registrationPayment.delete, "c1", "HOLD");
  });
});

describe("RegistrationController.getForPerson", () => {
  it("returns each event with the church's currency, so prices aren't shown in dollars everywhere", async () => {
    const { controller, repos } = makeController({ auPersonId: "p1" });
    Object.assign(repos.registration, { loadForPerson: mock.fn(async () => [{ id: "r1", eventId: "e1" }]) });
    const original = RepoManager.getRepos;
    RepoManager.getRepos = mock.fn(async (): Promise<unknown> => ({ gateway: { loadAll: mock.fn(async () => [{ id: "g1", currency: "GBP" }]) } }));
    try {
      const result = (await controller.getForPerson("p1", {} as express.Request, {} as express.Response)) as { event: Event & { currency?: string } }[];
      assert.equal(result[0].event.id, "e1");
      assert.equal(result[0].event.currency, "gbp");
    } finally {
      RepoManager.getRepos = original;
    }
  });
});
