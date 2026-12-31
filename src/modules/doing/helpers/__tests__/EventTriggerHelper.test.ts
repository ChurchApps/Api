import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";

const loadPersonMock = mock.fn(async (..._args: unknown[]) => ({ membershipStatus: "Visitor" }));
const loadPeopleMock = mock.fn(async (..._args: unknown[]) => [{ displayName: "Donald Clark" }]);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadPerson: loadPersonMock, loadPeople: loadPeopleMock }),
    getGivingModuleGateway: () => ({}),
    getAttendanceModuleGateway: () => ({})
  }
});
const getRepos = mock.fn();
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
const startAndAttempt = mock.fn();
mock.module("../ExecutionHelper.js", { exports: { ExecutionHelper: { startAndAttempt } } });
const FilterMatcher: Record<string, unknown> = {};
mock.module("../FilterMatcher.js", { exports: { FilterMatcher } });

const { EventTriggerHelper } = await import("../EventTriggerHelper.js");

// jest.spyOn(...).mockResolvedValue on EventTriggerHelper's methods (resolve is private), undone by restoreAllMocks.
type Spied = { eventTypesForChurch: (...args: unknown[]) => Promise<Set<string>>; resolve: (...args: unknown[]) => Promise<unknown[]> };
const spied = EventTriggerHelper as unknown as Spied;
const spies: { mock: { restore: () => void } }[] = [];
const spyResolved = <K extends keyof Spied>(name: K, value: Awaited<ReturnType<Spied[K]>>) => { spies.push(mock.method(spied, name, async () => value)); };
const restoreAllMocks = () => { spies.splice(0).forEach((s) => s.mock.restore()); };

// toHaveBeenCalledWith(...expected) where the argument at `anyIndex` is expect.anything().
const calledWithAnythingAt = (fn: Parameters<typeof callArgs>[0], anyIndex: number, ...expected: unknown[]) =>
  callArgs(fn).some((args) => args.length === expected.length && args[anyIndex] !== null && args[anyIndex] !== undefined && expected.every((e, i) => i === anyIndex || isDeepStrictEqual(args[i], e)));

interface FormSubmissionPayload { id?: string; formId?: string; contentType?: string; contentId?: string; submittedBy?: string; formName?: string; submitterName?: string }

const resolve = (payload: FormSubmissionPayload) => EventTriggerHelper["resolve"]("c1", "form.submission.created", payload);

describe("EventTriggerHelper.resolve form.submission.created", () => {
  beforeEach(() => { loadPersonMock.mock.resetCalls(); });

  it("uses contentId as the subject when contentType is person", async () => {
    const result = await resolve({ formId: "f1", contentType: "person", contentId: "p1" });
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].subject, { type: "person", id: "p1" });
    assert.equal(result[0].facts["formSubmission.formId"], "f1");
    assert.equal(result[0].facts["person.membershipStatus"], "Visitor");
    assertCalledWith(loadPersonMock, "c1", "p1");
  });

  it("falls back to submittedBy when contentType is form", async () => {
    const result = await resolve({ formId: "f1", contentType: "form", contentId: "f1", submittedBy: "p2" });
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].subject, { type: "person", id: "p2" });
    assertCalledWith(loadPersonMock, "c1", "p2");
  });

  it("uses the submission itself as the subject for anonymous posts", async () => {
    const result = await resolve({ id: "s1", formId: "f1", contentType: "form", contentId: "f1", formName: "VBS", submitterName: "Jane Doe" });
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].subject, { type: "formSubmission", id: "s1", label: "Jane Doe" });
    assert.equal(result[0].facts["formSubmission.formId"], "f1");
    assert.equal(loadPersonMock.mock.callCount(), 0);
  });

  it("labels an anonymous post with the form name when no contact was extracted", async () => {
    const result = await resolve({ id: "s1", formId: "f1", contentType: "form", contentId: "f1", formName: "VBS" });
    assert.equal(result[0].subject.label, "VBS");
  });
});

describe("EventTriggerHelper.fieldDefs membership status", () => {
  it("offers Guest, the status self-registered people get, right after Visitor", () => {
    const def = EventTriggerHelper.fieldDefs().find(d => d.eventType === "person.created");
    const field = def.fields.find(f => f.key === "person.membershipStatus");
    assert.deepEqual(field.options.map(o => o.value).slice(0, 2), ["Visitor", "Guest"]);
  });

  it("offers the church's own statuses on every membership status field when given (#1745)", () => {
    const options = [
      "Visitor", "Guest", "Regular Attendee", "Member", "Staff", "Inactive", "Deceased", "Op Shop Volunteer"
    ].map(v => ({ value: v, label: v }));
    const defs = EventTriggerHelper.fieldDefs(options);
    const statusFields = defs.flatMap(d => d.fields.filter(f => f.key === "person.membershipStatus"));
    assert.ok(statusFields.length >= 6);
    statusFields.forEach(f => assert.equal(f.options.at(-1).value, "Op Shop Volunteer"));
    const builtIn = EventTriggerHelper.fieldDefs().find(d => d.eventType === "person.created").fields.find(f => f.key === "person.membershipStatus");
    assert.equal(builtIn.options.length, 7);
  });
});

describe("EventTriggerHelper donation.created context", () => {
  it("carries the gift into the workflow it starts", async () => {
    const trigger = { id: "t1", workflowId: "wf1", conditions: "[]" };
    getRepos.mock.mockImplementation(async () => ({ workflowTrigger: { loadEventTypesForChurch: mock.fn(async () => ["donation.created"]), loadByEventType: mock.fn(async () => [trigger]) } }));
    FilterMatcher.matches = () => true;
    FilterMatcher.parseConditions = (): unknown[] => [];
    FilterMatcher.toBool = () => false;
    spyResolved("eventTypesForChurch", new Set(["donation.created"]));
    spyResolved("resolve", [{ subject: { type: "person", id: "p1", label: "Donald Clark" }, facts: {} }]);

    const donationDate = new Date("2026-11-08T00:00:00Z");
    await EventTriggerHelper.onEvent("c1", "donation.created", { id: "d1", personId: "p1", amount: 50, currency: "usd", donationDate, method: "Check" });

    assert.ok(calledWithAnythingAt(
      startAndAttempt,
      3,
      trigger,
      { type: "person", id: "p1", label: "Donald Clark" },
      "donation.created",
      undefined,
      { type: "donation.created", donationId: "d1", amount: 50, currency: "usd", donationDate, method: "Check" }
    ));
  });
});

describe("EventTriggerHelper subscription.created", () => {
  beforeEach(() => restoreAllMocks());

  it("lists Recurring gift · Created with amount, fund and frequency conditions", () => {
    const def = EventTriggerHelper.fieldDefs().find(d => d.eventType === "subscription.created");
    assert.equal(def.label, "Recurring gift · Created");
    assert.deepEqual(def.fields.map(f => f.key), ["subscription.amount", "subscriptionFund.fundId", "subscription.frequency"]);
    assert.equal(def.fields.find(f => f.key === "subscriptionFund.fundId").optionsSource, "funds");
    assert.deepEqual(def.fields.find(f => f.key === "subscription.frequency").options.map(o => o.value), ["one_week", "two_week", "one_month", "three_month", "one_year"]);
  });

  it("resolves the donor as the subject with amount, funds and frequency facts", async () => {
    const result = await EventTriggerHelper["resolve"]("c1", "subscription.created", { id: "sub_1", personId: "p1", amount: 40, interval: { interval_count: "2", interval: "week" }, subscriptionFunds: [{ fundId: "f1" }, { fundId: "f2" }] });
    assert.deepEqual(result, [
      {
        subject: { type: "person", id: "p1" },
        facts: { "subscription.amount": 40, "subscriptionFund.fundId": ["f1", "f2"], "subscription.frequency": "two_week" }
      }
    ]);
  });

  it("has no subject when the recurring gift has no donor", async () => {
    assert.deepEqual(await EventTriggerHelper["resolve"]("c1", "subscription.created", { id: "sub_1", amount: 40 }), []);
  });

  it("maps gateway intervals to the giving form's frequency keys", () => {
    assert.equal(EventTriggerHelper.frequencyKey({ interval_count: 1, interval: "month" }), "one_month");
    assert.equal(EventTriggerHelper.frequencyKey({ interval_count: 3, interval: "month" }), "three_month");
    assert.equal(EventTriggerHelper.frequencyKey({ interval: "year" }), "one_year");
    assert.equal(EventTriggerHelper.frequencyKey(undefined), undefined);
  });

  it("starts the workflow when a recurring gift is created", async () => {
    startAndAttempt.mock.resetCalls();
    const trigger = { id: "t2", workflowId: "wf1", conditions: "[]" };
    getRepos.mock.mockImplementation(async () => ({ workflowTrigger: { loadByEventType: mock.fn(async () => [trigger]) } }));
    FilterMatcher.matches = () => true;
    FilterMatcher.parseConditions = (): unknown[] => [];
    FilterMatcher.toBool = () => false;
    spyResolved("eventTypesForChurch", new Set(["subscription.created"]));
    spyResolved("resolve", [{ subject: { type: "person", id: "p1", label: "Donald Clark" }, facts: {} }]);

    await EventTriggerHelper.onEvent("c1", "subscription.created", { id: "sub_1", personId: "p1", amount: 40 });

    assert.equal(startAndAttempt.mock.callCount(), 1);
    assert.ok(calledWithAnythingAt(startAndAttempt, 3, trigger, { type: "person", id: "p1", label: "Donald Clark" }, "subscription.created", undefined, undefined));
  });
});

describe("EventTriggerHelper subscription.cancelled and subscription.paused", () => {
  beforeEach(() => restoreAllMocks());

  it("lists Stopped and Paused right after Recurring gift · Created, with Fund as the only condition", () => {
    const defs = EventTriggerHelper.fieldDefs();
    const created = defs.findIndex(d => d.eventType === "subscription.created");
    assert.deepEqual(defs.slice(created + 1, created + 3).map(d => [d.eventType, d.label, d.recordType]), [["subscription.cancelled", "Recurring gift · Stopped", "subscription"], ["subscription.paused", "Recurring gift · Paused", "subscription"]]);
    for (const def of defs.slice(created + 1, created + 3)) assert.deepEqual(def.fields, [{ key: "subscriptionFund.fundId", label: "Fund", type: "select", optionsSource: "funds" }]);
  });

  for (const event of ["subscription.cancelled", "subscription.paused"]) {
    it(`${event} resolves the donor as the subject with only the funds as facts`, async () => {
      const result = await EventTriggerHelper["resolve"]("c1", event, { id: "sub_1", personId: "p1", currency: "usd", subscriptionFunds: [{ fundId: "f1", amount: 20 }, { fundId: "f2", amount: 10 }] } as Parameters<typeof EventTriggerHelper["resolve"]>[2]);
      assert.deepEqual(result, [{ subject: { type: "person", id: "p1" }, facts: { "subscriptionFund.fundId": ["f1", "f2"] } }]);
    });

    it(`${event} has no subject when the recurring gift has no donor`, async () => {
      assert.deepEqual(await EventTriggerHelper["resolve"]("c1", event, { id: "sub_1" }), []);
    });

    it(`${event} starts the workflow and keeps nothing about the gift`, async () => {
      startAndAttempt.mock.resetCalls();
      const trigger = { id: "t4", workflowId: "wf1", conditions: "[]" };
      getRepos.mock.mockImplementation(async () => ({ workflowTrigger: { loadByEventType: mock.fn(async () => [trigger]) } }));
      const matches = mock.fn((..._args: unknown[]) => true);
      FilterMatcher.matches = matches;
      FilterMatcher.parseConditions = (): unknown[] => [];
      FilterMatcher.toBool = () => false;
      loadPeopleMock.mock.resetCalls();
      spyResolved("eventTypesForChurch", new Set([event]));

      await EventTriggerHelper.onEvent("c1", event, { id: "sub_1", personId: "p1", subscriptionFunds: [{ fundId: "f1", amount: 20 }] });

      assert.deepEqual(matches.mock.calls[0].arguments[0], { "subscriptionFund.fundId": ["f1"] });
      assert.equal(startAndAttempt.mock.callCount(), 1);
      assert.ok(calledWithAnythingAt(startAndAttempt, 3, trigger, { type: "person", id: "p1", label: "Donald Clark" }, event, undefined, undefined));
    });
  }
});

describe("EventTriggerHelper registration.cancelled", () => {
  beforeEach(() => { restoreAllMocks(); loadPersonMock.mock.resetCalls(); });

  it("lists Event · Registration Cancelled with the same conditions as Registration Created", () => {
    const created = EventTriggerHelper.fieldDefs().find(d => d.eventType === "registration.created");
    const cancelled = EventTriggerHelper.fieldDefs().find(d => d.eventType === "registration.cancelled");
    assert.equal(cancelled.label, "Event · Registration Cancelled");
    assert.equal(cancelled.recordType, "registration");
    assert.deepEqual(cancelled.fields.map(f => f.key), created.fields.map(f => f.key));
  });

  it("resolves the registrant as the subject with the event fact", async () => {
    const result = await EventTriggerHelper["resolve"]("c1", "registration.cancelled", { id: "r1", personId: "p1", eventId: "e1" });
    assert.deepEqual(result, [{ subject: { type: "person", id: "p1" }, facts: { "registration.eventId": "e1", "person.membershipStatus": "Visitor" } }]);
  });
});

// A thank-you belongs to a gift that was paid and has a donor. A gift saved before both were true starts its triggers once they are.
describe("EventTriggerHelper donation.created for a gift that is not ready yet", () => {
  beforeEach(() => restoreAllMocks());

  for (const status of ["pending", "failed", "refunded"]) {
    it(`has no subject while the gift is ${status}`, async () => {
      assert.deepEqual(await EventTriggerHelper["resolve"]("c1", "donation.created", { id: "d1", personId: "p1", amount: 50, status }), []);
    });
  }

  it("starts Donation · Created triggers when the gift later gets its donor or is paid", async () => {
    startAndAttempt.mock.resetCalls();
    const trigger = { id: "t3", workflowId: "wf1", conditions: "[]" };
    const loadByEventType = mock.fn(async (..._args: unknown[]) => [trigger]);
    getRepos.mock.mockImplementation(async () => ({ workflowTrigger: { loadByEventType } }));
    FilterMatcher.matches = () => true;
    FilterMatcher.parseConditions = (): unknown[] => [];
    FilterMatcher.toBool = () => false;
    spyResolved("eventTypesForChurch", new Set(["donation.created"]));
    spyResolved("resolve", [{ subject: { type: "person", id: "p1", label: "Donald Clark" }, facts: {} }]);

    await EventTriggerHelper.onEvent("c1", "donation.ready", { id: "d1", personId: "p1", amount: 50, currency: "usd", method: "Check", status: "complete" });

    assertCalledWith(loadByEventType, "c1", "donation.created");
    assert.equal(startAndAttempt.mock.callCount(), 1);
    assert.ok(calledWithAnythingAt(
      startAndAttempt,
      3,
      trigger,
      { type: "person", id: "p1", label: "Donald Clark" },
      "donation.created",
      undefined,
      { type: "donation.created", donationId: "d1", amount: 50, currency: "usd", donationDate: undefined, method: "Check" }
    ));
  });
});
