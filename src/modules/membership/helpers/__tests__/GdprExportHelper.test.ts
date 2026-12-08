import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const givingGateway = {
  loadDonationsByPerson: mock.fn(async () => [{ id: "d1" }]),
  loadCustomersByPerson: mock.fn(async () => [{ id: "cu1" }]),
  loadSubscriptionsByPerson: mock.fn(async () => [{ id: "s1", funds: [{ fundId: "f1", amount: 10 }] }]),
  loadPaymentMethodsByPerson: mock.fn(async () => [{ id: "pm1", displayName: "Visa ****4242" }])
};
const attendanceGateway = { loadVisitsByPerson: mock.fn(async () => [{ id: "v1" }]) };
const messagingGateway = {
  loadDevicesByPerson: mock.fn(async () => [{ id: "dev1" }]),
  loadConnectionsByPerson: mock.fn(async () => [{ id: "con1" }]),
  loadDeliveryLogsByPerson: mock.fn(async () => [{ id: "dl1" }]),
  loadNotificationsByPerson: mock.fn(async () => [{ id: "n1" }]),
  loadNotificationPreferencesByPerson: mock.fn(async () => [{ id: "np1" }]),
  loadPrivateMessagesByPerson: mock.fn(async () => [{ id: "pm1" }]),
  loadPersonNotes: mock.fn(async (_churchId: string, _personId: string, contentTypes: string[]) =>
    contentTypes.map((ct) => ({ id: `conv-${ct}`, contentType: ct, messages: [{ id: `msg-${ct}` }] })))
};
const doingGateway = {
  loadAssignmentsByPerson: mock.fn(async () => [{ id: "a1" }]),
  loadBlockoutDatesByPerson: mock.fn(async () => [{ id: "b1" }]),
  loadTasksByPerson: mock.fn(async () => [{ id: "t1" }])
};
const contentGateway = {
  loadRegistrationsByPerson: mock.fn(async () => [{ id: "r1" }]),
  loadRegistrationMembersByPerson: mock.fn(async () => [{ id: "rm1" }]),
  loadEventRsvpsByPerson: mock.fn(async () => [{ id: "rsvp1" }]),
  loadEventBookingsByPerson: mock.fn(async () => [{ id: "bk1" }]),
  loadPersonDocuments: mock.fn(async () => ({ files: [{ id: "pf1", fileName: "baptism.pdf" }], links: [{ id: "pl1", text: "Certificate" }] }))
};

mock.module("../../../../shared/modules/index.js", {
  exports: {
    getGivingModuleGateway: () => givingGateway,
    getAttendanceModuleGateway: () => attendanceGateway,
    getMessagingModuleGateway: () => messagingGateway,
    getDoingModuleGateway: () => doingGateway,
    getContentModuleGateway: () => contentGateway
  }
});

const { GdprExportHelper } = await import("../GdprExportHelper.js");

const buildRepos = () => ({
  person: { load: mock.fn(async () => (({ id: "p1", householdId: "h1" }))) },
  household: { load: mock.fn(async () => (({ id: "h1", name: "Smith" }))) },
  groupMember: { loadForPerson: mock.fn(async () => ([{ id: "gm1" }])) },
  groupJoinRequest: { loadForPerson: mock.fn(async () => ([{ id: "gjr1" }])) },
  visibilityPreference: { loadForPerson: mock.fn(async () => ([{ id: "vp1" }])) },
  personFieldValue: { loadForPerson: mock.fn(async () => ([{ id: "pfv1", fieldId: "color", value: "Blue" }, { id: "pfv2", fieldId: "bg", value: "Cleared" }])) },
  customField: {
    loadByChurch: mock.fn(async () => ([
      { id: "color", entityType: "person", keyName: "color", configJson: null },
      { id: "bg", entityType: "person", keyName: "bg_check", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) }
    ])),
    convertAllToModel: (rows: { configJson: string | null }[]) => rows.map((r) => ({ ...r, config: r.configJson ? JSON.parse(r.configJson) : null }))
  },
  memberPermission: { loadFormsByPerson: mock.fn(async () => ([{ id: "mp1" }])) },
  formSubmission: { loadForContent: mock.fn(async () => ([{ id: "fs1" }])) },
  answer: { loadForFormSubmission: mock.fn(async () => ([{ id: "ans1", value: "Yes" }])) }
});

describe("GdprExportHelper.exportPersonData", () => {
  // jest.clearAllMocks(): reset the shared gateway mocks' call history.
  beforeEach(() => {
    for (const gateway of [givingGateway, attendanceGateway, messagingGateway, doingGateway, contentGateway]) {
      for (const fn of Object.values(gateway)) fn.mock.resetCalls();
    }
  });

  it("includes every person-linked dataset the erasure path touches", async () => {
    const repos = buildRepos();
    const result = await GdprExportHelper.exportPersonData("c1", "p1", repos);

    assert.equal(typeof result.exportedAt, "string");
    assert.deepEqual(result.person, { id: "p1", householdId: "h1" });
    assert.deepEqual(result.household, { id: "h1", name: "Smith" });
    assert.deepEqual(result.groupJoinRequests, [{ id: "gjr1" }]);
    // No caller given: restricted fields are left out.
    assert.deepEqual(result.customFieldValues, [{ id: "pfv1", fieldId: "color", value: "Blue" }]);
    assert.deepEqual(result.memberPermissions, [{ id: "mp1" }]);
    assert.deepEqual(result.subscriptions, [{ id: "s1", funds: [{ fundId: "f1", amount: 10 }] }]);
    assert.deepEqual(result.paymentMethods, [{ id: "pm1", displayName: "Visa ****4242" }]);
    assert.deepEqual(result.connections, [{ id: "con1" }]);
    assert.deepEqual(result.deliveryLogs, [{ id: "dl1" }]);
    assert.deepEqual(result.tasks, [{ id: "t1" }]);
    assert.deepEqual(result.registrationMembers, [{ id: "rm1" }]);
    assert.deepEqual(result.eventRsvps, [{ id: "rsvp1" }]);
    assert.deepEqual(result.eventBookings, [{ id: "bk1" }]);
    assertCalledWith(contentGateway.loadPersonDocuments, "c1", "p1");
    assert.deepEqual(result.documents, { files: [{ id: "pf1", fileName: "baptism.pdf" }], links: [{ id: "pl1", text: "Certificate" }] });
  });

  it("nests form submission answers under each submission", async () => {
    const repos = buildRepos();
    const result = await GdprExportHelper.exportPersonData("c1", "p1", repos);

    assertCalledWith(repos.formSubmission.loadForContent, "c1", "person", "p1");
    assert.deepEqual(result.formSubmissions, [{ id: "fs1", answers: [{ id: "ans1", value: "Yes" }] }]);
  });

  it("excludes confidential notes when the caller lacks the permission", async () => {
    const result = await GdprExportHelper.exportPersonData("c1", "p1", buildRepos());

    assertCalledWith(messagingGateway.loadPersonNotes, "c1", "p1", ["person"]);
    assert.equal(result.confidentialNotesIncluded, false);
    assert.deepEqual(result.notes.map((n) => n.contentType), ["person"]);
  });

  it("includes confidential notes when the caller has the permission", async () => {
    const result = await GdprExportHelper.exportPersonData("c1", "p1", buildRepos(), { includeConfidentialNotes: true });

    assertCalledWith(messagingGateway.loadPersonNotes, "c1", "p1", ["person", "personConfidential"]);
    assert.equal(result.confidentialNotesIncluded, true);
    assert.deepEqual(result.notes.map((n) => n.contentType), ["person", "personConfidential"]);
  });

  it("exports a restricted custom field only to a caller who may view it", async () => {
    const user = (perms: string[]) => ({ permissions: perms, checkAccess: (p: { apiName?: string; contentType: string; action: string }) => perms.includes(`${p.apiName ? p.apiName + "_" : ""}${p.contentType}__${p.action}`) });
    const plain = await GdprExportHelper.exportPersonData("c1", "p1", buildRepos(), { au: user(["People__Edit"]) as never });
    assert.deepEqual(plain.customFieldValues.map((v) => v.id), ["pfv1"]);
    const confidential = await GdprExportHelper.exportPersonData("c1", "p1", buildRepos(), { au: user(["People__Edit", "People__View Confidential Notes"]) as never });
    assert.deepEqual(confidential.customFieldValues.map((v) => v.id), ["pfv1", "pfv2"]);
  });

  it("skips the household lookup when the person has none", async () => {
    const repos = buildRepos();
    repos.person.load.mock.mockImplementation(async () => ({ id: "p1" }) as { id: string; householdId: string });
    const result = await GdprExportHelper.exportPersonData("c1", "p1", repos);

    assert.equal(repos.household.load.mock.callCount(), 0);
    assert.equal(result.household, null);
  });
});
