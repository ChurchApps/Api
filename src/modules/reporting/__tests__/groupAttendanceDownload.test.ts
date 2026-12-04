import fs from "fs";
import path from "path";
import { GroupAttendanceDownloadHelper } from "../helpers/GroupAttendanceDownloadHelper.js";
import { Report } from "../models/index.js";

const loadReport = (keyName: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), "reports", keyName + ".json"), "utf8"));

describe("group attendance reports", () => {
  ["groupAttendance", "groupAttendanceDownload"].forEach((keyName) => {
    const report = loadReport(keyName);
    const sql = (report.queries?.[0]?.sqlLines || []).join("\n");

    it(`${keyName} takes a start and end date instead of a single week`, () => {
      const keys = report.parameters.map((p: { keyName: string }) => p.keyName);
      expect(keys).toEqual(expect.arrayContaining(["startDate", "endDate"]));
      expect(keys).not.toContain("week");
      expect(report.parameters.find((p: { keyName: string }) => p.keyName === "startDate")).toMatchObject({ source: "date", defaultValue: "lastSunday" });
      expect(report.parameters.find((p: { keyName: string }) => p.keyName === "endDate")).toMatchObject({ source: "date", defaultValue: "today" });
    });

    it(`${keyName} filters sessions from startDate through the whole endDate`, () => {
      expect(sql).toMatch(/s\.sessionDate >= :startDate AND s\.sessionDate < DATE_ADD\(:endDate, INTERVAL 1 DAY\)/);
      expect(sql).toMatch(/DATE_FORMAT\(s\.sessionDate, '%Y-%m-%d'\) as sessionDate/);
      expect(sql).not.toMatch(/:week/);
    });

    // Groups with no service time record sessions with a null serviceTimeId.
    it(`${keyName} keeps sessions that have no service time`, () => {
      expect(sql).not.toMatch(/INNER JOIN serviceTimes/i);
      expect(sql).not.toMatch(/INNER JOIN services/i);
      expect(sql).toMatch(/LEFT JOIN serviceTimes st on st\.id=s\.serviceTimeId/);
      expect(sql).toMatch(/LEFT JOIN services ser on ser\.id=st\.serviceId/);
    });
  });
});

describe("groupAttendanceDownload people query", () => {
  it("loads checked-in attendees as well as group members", () => {
    const report = loadReport("groupAttendanceDownload");
    expect(report.parameters.find((p: { keyName: string }) => p.keyName === "attendeeIds")).toMatchObject({ source: "query", sourceKey: "main.personId" });
    const sql = report.queries.find((q: { keyName: string }) => q.keyName === "people").sqlLines.join("\n");
    expect(sql).toMatch(/:peopleIds/);
    expect(sql).toMatch(/:attendeeIds/);
  });
});

describe("GroupAttendanceDownloadHelper.combine", () => {
  const buildReport = (): Report => ({
    queries: [
      {
        keyName: "main",
        value: [
          { serviceName: "Sunday", serviceTimeName: "9:00 AM", serviceId: "s1", serviceTimeId: "t1", groupId: "g1", personId: "p1", sessionDate: "2024-03-09" },
          { serviceName: "Sunday", serviceTimeName: "9:00 AM", serviceId: "s1", serviceTimeId: "t1", groupId: "g1", personId: "p2", sessionDate: "2024-03-16" },
          { serviceName: "Sunday", serviceTimeName: "9:00 AM", serviceId: "s1", serviceTimeId: "t1", groupId: "g1", personId: "p1", sessionDate: "2024-03-16" }
        ]
      },
      { keyName: "groups", value: [{ id: "g2", groupName: "Youth" }, { id: "g1", groupName: "Choir" }] },
      { keyName: "groupMembers", value: [{ groupId: "g1", personId: "p1" }, { groupId: "g1", personId: "p2" }, { groupId: "g2", personId: "p1" }] },
      { keyName: "people", value: [{ id: "p1", displayName: "Ann", firstName: "Ann", lastName: "Zane" }, { id: "p2", displayName: "Bob", firstName: "Bob", lastName: "Adams" }] }
    ]
  });

  it("gives each dated session of a service time its own column", () => {
    const rows = GroupAttendanceDownloadHelper.combine(buildReport());
    expect(Object.keys(rows[0])).toEqual(["displayName", "groupName", "Sunday - 9:00 AM (2024-03-09)", "Sunday - 9:00 AM (2024-03-16)", "personId", "groupId"]);
  });

  it("marks present/absent per session date", () => {
    const rows = GroupAttendanceDownloadHelper.combine(buildReport());
    const bob = rows.find((r) => r.displayName === "Bob" && r.groupName === "Choir");
    expect(bob["Sunday - 9:00 AM (2024-03-09)"]).toBe("absent");
    expect(bob["Sunday - 9:00 AM (2024-03-16)"]).toBe("present");
    const annYouth = rows.find((r) => r.displayName === "Ann" && r.groupName === "Youth");
    expect(annYouth["Sunday - 9:00 AM (2024-03-09)"]).toBe("absent");
  });

  it("labels a session with no service time by its date alone", () => {
    const report = buildReport();
    report.queries[0].value.push({ serviceName: null, serviceTimeName: null, serviceId: null, serviceTimeId: null, groupId: "g1", personId: "p2", sessionDate: "2024-03-20" });
    const rows = GroupAttendanceDownloadHelper.combine(report);
    const bob = rows.find((r) => r.displayName === "Bob" && r.groupName === "Choir");
    expect(Object.keys(bob)).toContain("2024-03-20");
    expect(bob["2024-03-20"]).toBe("present");
    expect(Object.keys(bob).some((k) => k.includes("null"))).toBe(false);
  });

  it("lists a person checked in to a group's session who is not on its member list, as present", () => {
    const report = buildReport();
    report.queries[0].value.push({ serviceName: "Sunday", serviceTimeName: "9:00 AM", serviceId: "s1", serviceTimeId: "t1", groupId: "g1", personId: "p3", sessionDate: "2024-03-16" });
    report.queries[3].value.push({ id: "p3", displayName: "Cal", firstName: "Cal", lastName: "Baker" });
    const rows = GroupAttendanceDownloadHelper.combine(report);
    const cal = rows.filter((r) => r.displayName === "Cal");
    expect(cal).toHaveLength(1);
    expect(cal[0].groupName).toBe("Choir");
    expect(cal[0]["Sunday - 9:00 AM (2024-03-16)"]).toBe("present");
    expect(cal[0]["Sunday - 9:00 AM (2024-03-09)"]).toBe("absent");
  });

  it("still lists a group member who never attended, as absent", () => {
    const rows = GroupAttendanceDownloadHelper.combine(buildReport());
    const annYouth = rows.find((r) => r.displayName === "Ann" && r.groupName === "Youth");
    expect(annYouth).toBeDefined();
    expect(annYouth["Sunday - 9:00 AM (2024-03-16)"]).toBe("absent");
  });

  it("keeps separate columns for two same-named sessions on one date", () => {
    const report = buildReport();
    report.queries[0].value.push({ serviceName: "Sunday", serviceTimeName: "9:00 AM", serviceId: "s2", serviceTimeId: "t2", groupId: "g1", personId: "p2", sessionDate: "2024-03-09" });
    const rows = GroupAttendanceDownloadHelper.combine(report);
    const bob = rows.find((r) => r.displayName === "Bob" && r.groupName === "Choir");
    const columns = Object.keys(bob).filter((k) => k.includes("2024-03-09"));
    expect(columns).toHaveLength(2);
    expect(columns.map((c) => bob[c]).sort()).toEqual(["absent", "present"]);
  });

  it("sorts rows by group, then last name, first name", () => {
    const rows = GroupAttendanceDownloadHelper.combine(buildReport());
    expect(rows.map((r) => r.groupName + "/" + r.displayName)).toEqual(["Choir/Bob", "Choir/Ann", "Youth/Ann"]);
  });
});
