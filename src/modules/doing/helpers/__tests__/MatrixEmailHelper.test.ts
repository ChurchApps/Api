/**
 * Unit tests for groupOverviewByPerson (the pure grouping) and sendConsolidated
 * (the funnel hand-off) behind the matrix "Email all" consolidated email.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { OverviewEmailRow } from "../MatrixEmailHelper.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// Recreated in beforeEach (jest's mockReset); the module mocks call through these bindings.
let createNotificationsMock = mock.fn();
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: (...args: unknown[]) => createNotificationsMock(...args) } } });

let loadChurchMock = mock.fn();
let loadPeopleMock = mock.fn();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: (...a: unknown[]) => loadChurchMock(...a), loadPeople: (...a: unknown[]) => loadPeopleMock(...a) }) } });

const Environment: { b1AppRoot?: string } = {};
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment } });
const { groupOverviewByPerson, MatrixEmailHelper } = await import("../MatrixEmailHelper.js");

describe("groupOverviewByPerson", () => {
  it("collapses multiple plans for one person into a single recipient with one item per plan", () => {
    const rows: OverviewEmailRow[] = [
      { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Drums" },
      { personId: "P1", planId: "PL2", planName: "Wed PM", serviceDate: "2026-07-08", positionName: "Bass" }
    ];
    const result = groupOverviewByPerson(rows);
    assert.equal(result.length, 1);
    assert.equal(result[0].personId, "P1");
    assert.deepEqual(result[0].items.map((i) => i.planName), ["Sun AM", "Wed PM"]);
  });

  it("merges and de-dupes multiple roles within the same plan", () => {
    const rows: OverviewEmailRow[] = [
      { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Drums" },
      { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Vocals" },
      { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Drums" }
    ];
    const result = groupOverviewByPerson(rows);
    assert.equal(result.length, 1);
    assert.equal(result[0].items.length, 1);
    assert.deepEqual(result[0].items[0].positions.sort(), ["Drums", "Vocals"]);
  });

  it("sorts a person's plans by service date ascending", () => {
    const rows: OverviewEmailRow[] = [
      { personId: "P1", planId: "PL2", planName: "Later", serviceDate: "2026-07-20", positionName: "Bass" },
      { personId: "P1", planId: "PL1", planName: "Earlier", serviceDate: "2026-07-05", positionName: "Drums" }
    ];
    const result = groupOverviewByPerson(rows);
    assert.deepEqual(result[0].items.map((i) => i.planName), ["Earlier", "Later"]);
  });

  it("drops rows with no personId (unfilled slots)", () => {
    const rows: OverviewEmailRow[] = [
      { personId: null, planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Greeter" },
      { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Drums" }
    ];
    const result = groupOverviewByPerson(rows);
    assert.equal(result.length, 1);
    assert.equal(result[0].personId, "P1");
  });

  it("separates distinct people", () => {
    const rows: OverviewEmailRow[] = [
      { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Drums" },
      { personId: "P2", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Bass" }
    ];
    const result = groupOverviewByPerson(rows);
    assert.deepEqual(result.map((r) => r.personId).sort(), ["P1", "P2"]);
  });
});

describe("MatrixEmailHelper.sendConsolidated", () => {
  beforeEach(() => {
    createNotificationsMock = mock.fn();
    loadChurchMock = mock.fn();
    loadPeopleMock = mock.fn();
    loadChurchMock.mock.mockImplementation(async () => ({ id: "CHU1", name: "Grace Church", subDomain: "grace" }));
    loadPeopleMock.mock.mockImplementation(async () => [
      { id: "P1", displayName: "Pat Person" },
      { id: "P2", displayName: "Sam Servant" }
    ]);
    createNotificationsMock.mock.mockImplementation(async () => [{ id: "N1", personId: "A" }, { id: "N2", personId: "B" }, { id: "N3", personId: "mom", forPersonId: "A" }]);
  });

  const rows: OverviewEmailRow[] = [
    { personId: "P1", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Drums" },
    { personId: "P2", planId: "PL1", planName: "Sun AM", serviceDate: "2026-07-05", positionName: "Bass" }
  ];

  it("calls NotificationService.createNotifications once, gated to email-only delivery, with an emailByPerson entry for every grouped person", async () => {
    const result = await MatrixEmailHelper.sendConsolidated("CHU1", rows, "MIN1");

    assert.equal(createNotificationsMock.mock.callCount(), 1);
    const [
      personIds,
      churchId,
      contentType,
      contentId, , , , options
    ] = createNotificationsMock.mock.calls[0].arguments;
    assert.deepEqual(personIds.sort(), ["P1", "P2"]);
    assert.equal(churchId, "CHU1");
    assert.equal(contentType, "plan");
    assert.equal(contentId, "MIN1");
    assertObjectContains(options, { category: "serving_schedule", deliveryStartLevel: 2, emailImmediate: true, asChurch: true });
    assert.deepEqual(Object.keys(options.emailByPerson).sort(), ["P1", "P2"]);
    assert.ok(options.emailByPerson.P1.html.includes("Pat"));
    assert.deepEqual(result, { sent: 2, failed: 0, capped: false });
  });

  it("points \"View your schedule\" at the real plans route, not the non-existent /my/plans", async () => {
    await MatrixEmailHelper.sendConsolidated("CHU1", rows, "MIN1");
    const [
      , , , , , link, , options
    ] = createNotificationsMock.mock.calls[0].arguments;
    assert.equal(link, "https://grace.b1.church/mobile/plans");
    assert.ok(options.emailByPerson.P1.html.includes("https://grace.b1.church/mobile/plans"));
    assert.ok(!options.emailByPerson.P1.html.includes("/my/plans"));
  });

  it("points \"View your schedule\" at the install's own member site when B1APP_ROOT is a bare origin (self-hosted)", async () => {
    const saved = Environment.b1AppRoot;
    Environment.b1AppRoot = "https://mychurch.example.org";
    try {
      await MatrixEmailHelper.sendConsolidated("CHU1", rows, "MIN1");
      const [, , , , , link] = createNotificationsMock.mock.calls[0].arguments;
      assert.equal(link, "https://mychurch.example.org/mobile/plans");
    } finally {
      Environment.b1AppRoot = saved;
    }
  });

  it("returns zero counts without calling the funnel when there are no assigned people", async () => {
    const result = await MatrixEmailHelper.sendConsolidated("CHU1", [{ personId: null, planId: "PL1", planName: "Sun AM", serviceDate: null, positionName: "Greeter" }], "MIN1");

    assert.equal(createNotificationsMock.mock.callCount(), 0);
    assert.deepEqual(result, { sent: 0, failed: 0, capped: false });
  });
});
