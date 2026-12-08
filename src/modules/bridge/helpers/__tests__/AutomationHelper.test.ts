import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Group } from "../../../membership/models/index.js";
import type { Event } from "../../../content/models/index.js";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
const createNotificationsMock = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);

let groupsFixture: Group[] = [];
let eventsFixture: Event[] = [];
let sessionsResult: { id: string }[] = [];

mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadChurch: async () => ({ subDomain: "demo" }) }),
    getMessagingModuleGateway: () => ({ createNotifications: createNotificationsMock }),
    getDoingModuleGateway: () => ({})
  }
});

mock.module("../../../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: mock.fn((moduleName: string) => {
        if (moduleName === "membership") {
          return {
            group: { loadAttendanceReminderGroups: async () => groupsFixture },
            groupMember: { loadLeadersForGroup: async () => [{ personId: "PER1" }] }
          };
        }
        if (moduleName === "content") {
          return { event: { loadForGroup: async () => eventsFixture } };
        }
        return {};
      })
    }
  }
});

mock.module("../../../../shared/infrastructure/KyselyPool.js", {
  exports: {
    KyselyPool: {
      getDb: () => {
      interface BuilderStub { selectFrom: () => BuilderStub; select: () => BuilderStub; where: () => BuilderStub; execute: () => Promise<{ id: string }[]> }
      const builder = {} as BuilderStub;
      builder.selectFrom = () => builder;
      builder.select = () => builder;
      builder.where = () => builder;
      builder.execute = async () => sessionsResult;
      return builder;
      }
    }
  }
});

mock.module("../../../content/helpers/CalendarHelper.js", { exports: { CalendarHelper: { addExceptionDates: async () => {} } } });

const { AutomationHelper } = await import("../AutomationHelper.js");

const yesterday = new Date();
yesterday.setHours(0, 0, 0, 0);
yesterday.setDate(yesterday.getDate() - 1);

function makeYesterdayEvent() {
  const start = new Date(yesterday);
  start.setHours(10, 0, 0, 0);
  const end = new Date(yesterday);
  end.setHours(11, 0, 0, 0);
  return { id: "EVT1", churchId: "CHU1", start, end };
}

describe("AutomationHelper.remindGroupAttendance", () => {
  beforeEach(() => {
    createNotificationsMock.mock.resetCalls();
    groupsFixture = [{ id: "GRP1", churchId: "CHU1", name: "Sample Group" }];
    eventsFixture = [makeYesterdayEvent()];
    sessionsResult = [];
    AutomationHelper["subdomainCache"] = {};
  });

  it("returns 1 and calls createNotifications when event occurred but no session exists", async () => {
    sessionsResult = [];
    const count = await AutomationHelper.remindGroupAttendance();
    assert.equal(count, 1);
    assert.equal(createNotificationsMock.mock.callCount(), 1);
    const notifications = createNotificationsMock.mock.calls[0].arguments[0] as { personId: string; churchId: string }[];
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].personId, "PER1");
    assert.equal(notifications[0].churchId, "CHU1");
  });

  it("returns 0 and does not call createNotifications when a session already exists", async () => {
    sessionsResult = [{ id: "S1" }];
    const count = await AutomationHelper.remindGroupAttendance();
    assert.equal(count, 0);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("returns 0 and does not call createNotifications when no groups have reminders enabled", async () => {
    groupsFixture = [];
    const count = await AutomationHelper.remindGroupAttendance();
    assert.equal(count, 0);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });
});
