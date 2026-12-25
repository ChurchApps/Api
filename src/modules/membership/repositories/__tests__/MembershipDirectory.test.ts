import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";
import type { MembershipDatabase } from "../../db/DatabaseTypes.js";
import type { LoginUserChurch } from "../../models/LoginModels.js";

const db = sqliteFixture<MembershipDatabase>("membership");
mock.module("../../db/index.js", { exports: { getDb: () => db } });
const { ChurchRepo } = await import("../ChurchRepo.js");
const { RolePermissionRepo } = await import("../RolePermissionRepo.js");
const { PersonRepo } = await import("../PersonRepo.js");
const { GroupMemberRepo } = await import("../GroupMemberRepo.js");
const { GroupMemberHistoryRepo } = await import("../GroupMemberHistoryRepo.js");
after(() => db.destroy());

describe("church permissions", () => {
  const roles = new RolePermissionRepo();
  const grants = (entry: LoginUserChurch) => entry.apis.map((api) => [api.keyName, ...api.permissions.map((permission) => permission.contentType)]);

  before(async () => {
    await sql`INSERT INTO churches (id, name, subDomain, archivedDate) VALUES
      ('alpha','Alpha','alpha',NULL), ('beta','Beta','beta',NULL), ('old','Old','old','2024-01-01')`.execute(db);
    await sql`INSERT INTO people (id,churchId,membershipStatus,removed) VALUES ('p1','alpha','Member',0)`.execute(db);
    await sql`INSERT INTO userChurches (id,userId,churchId,personId) VALUES ('uc1','reader','alpha','p1')`.execute(db);
    await sql`INSERT INTO roles (id,churchId,name) VALUES
      ('global','0','Admin'), ('local','alpha','Staff'), ('extra','alpha','Giving'), ('other','beta','Staff'), ('former','old','Staff')`.execute(db);
    await sql`INSERT INTO roleMembers (id,userId,churchId,roleId) VALUES
      ('m1','reader','0','global'), ('m2','reader','alpha','local'), ('m3','reader','beta','other'), ('m4','reader','old','former')`.execute(db);
    await sql`INSERT INTO rolePermissions (id,churchId,roleId,apiName,contentType,action) VALUES
      ('a','0','global','MembershipApi','Server','View'),
      ('b','0','global','ContentApi','Pages','View'),
      ('c','alpha','local','MembershipApi','People','View'),
      ('d','alpha','local','MembershipApi','Groups','Edit'),
      ('e','alpha','local','MembershipApi','Server','Edit'),
      ('f','alpha','extra','GivingApi','Donations','Edit'),
      ('g','beta','other','GivingApi','Donations','View'),
      ('h','old','former','MembershipApi','People','View')`.execute(db);
  });

  it("appends server grants on login and can omit the server entry without dropping permissions", async () => {
    const [server, alpha, beta] = await roles.loadForUser("reader", false);
    assert.equal(server.church.id, "0");
    assert.deepEqual(alpha.person, { id: "p1", membershipStatus: "Member" });
    assert.deepEqual(grants(alpha), [["ReportingApi"], ["MembershipApi", "Groups", "People", "Server"], ["ContentApi", "Pages"]]);
    assert.deepEqual(grants(beta), [["ReportingApi"], ["GivingApi", "Donations"], ["ContentApi", "Pages"], ["MembershipApi", "Server"]]);
    assert.deepEqual(await roles.loadForUser("reader", true), [alpha, beta]);
  });

  it("prefixes only matching server grants in a church lookup and preserves the original grants", async () => {
    const [server] = await roles.loadForUser("reader", false);
    const before = structuredClone(server);
    const alpha = await roles.loadForChurch("alpha", server);
    assert.deepEqual(alpha.person, { id: "", membershipStatus: "" });
    assert.equal(alpha.church.subDomain, "alpha");
    assert.deepEqual(grants(alpha), [["GivingApi", "Donations"], ["MembershipApi", "Server", "Groups", "People"]]);
    assert.deepEqual(server, before);
    assert.equal(await roles.loadForChurch("missing", server), null);
  });

  it("keeps local user grants separate from server, archived and unassigned roles", async () => {
    const alpha = await roles.loadUserPermissionInChurch("reader", "alpha");
    assert.deepEqual(grants(alpha), [["MembershipApi", "Groups", "People"]]);
    assert.deepEqual(alpha.apis[0].permissions.map((p) => p.action), ["Edit", "View"]);
    assert.equal(await roles.loadUserPermissionInChurch("reader", "old"), null);
    assert.equal(await roles.loadUserPermissionInChurch("other", "alpha"), null);
  });
});

it("keeps registration and approval dates outside a church profile update", async () => {
  const churches = new ChurchRepo();
  const attempt = new Date("1990-01-01T00:00:00Z");
  const church = await churches.save({ name: "West", subDomain: "west", registrationDate: attempt, emailApprovedDate: attempt, firstDayOfWeek: 0 });
  const read = () => db.selectFrom("churches").selectAll().where("id", "=", church.id).executeTakeFirstOrThrow();
  const created = await read();
  assert.ok(created.registrationDate);
  assert.doesNotMatch(String(created.registrationDate), /1990/);
  assert.equal(created.emailApprovedDate, null);
  await churches.setEmailApproved(church.id, true);
  const approved = await read();
  assert.ok(approved.emailApprovedDate);
  await churches.save({ ...church, name: "South", timeZone: "America/Chicago", emailApprovedDate: null, firstDayOfWeek: 1 });
  const updated = await read();
  assert.equal(updated.name, "South");
  assert.equal(updated.firstDayOfWeek, 1);
  assert.equal(updated.timeZone, "America/Chicago");
  assert.deepEqual(updated.registrationDate, created.registrationDate);
  assert.deepEqual(updated.emailApprovedDate, approved.emailApprovedDate);
});

it("uses the same age boundaries and gender counts for the church and a group", async () => {
  const year = new Date().getUTCFullYear();
  const ages = [
    0, 3, 4, 11, 12, 18, 19, 25, 26, 35, 36, 50, 51, 64, 65, 90
  ];
  for (const [i, age] of ages.entries()) {
    const id = "p-age-" + age;
    await sql`INSERT INTO people (id,churchId,gender,birthDate,removed) VALUES (${id},'demo',${i % 2 ? " Male " : "FEMALE"},${year - age + "-01-01"},0)`.execute(db);
    await sql`INSERT INTO groupMembers (id,churchId,groupId,personId) VALUES (${id},'demo','all',${id})`.execute(db);
  }
  await sql`INSERT INTO people (id,churchId,gender,birthDate,removed) VALUES
    ('blank','demo','',${year - 25 + "-01-01"},0), ('removed','demo','Male','1980-01-01',1), ('unknown','demo',NULL,NULL,0)`.execute(db);
  await sql`INSERT INTO groupMembers (id,churchId,groupId,personId) VALUES ('blank','demo','all','blank'), ('removed','demo','all','removed')`.execute(db);
  const church = await new PersonRepo().loadDemographics("demo");
  const groups = new GroupMemberRepo();
  const group = await groups.loadDemographicsForGroup("demo", "all");
  assert.equal(church.total, ages.length + 2);
  assert.deepEqual(group.ageGroups, church.ageGroups);
  assert.deepEqual(group.ageGroups.map((row) => row.group), [
    "0-3", "4-11", "12-18", "19-25", "26-35", "36-50", "51-64", "65+"
  ]);
  assert.ok(group.ageGroups.every((row) => row.male === 1 && row.female === 1 && row.unassigned === (row.group === "19-25" ? 1 : 0)));
  const empty = await groups.loadDemographicsForGroup("demo", "empty");
  assert.equal(empty.ageGroups.length, 8);
  assert.ok(empty.ageGroups.every((row) => row.male + row.female + row.unassigned === 0));
});

it("limits group health and recent changes by church and optionally by group", async () => {
  const members = new GroupMemberRepo();
  const history = new GroupMemberHistoryRepo();
  await sql`INSERT INTO people (id,churchId,removed) VALUES ('a1','test',0), ('a2','test',0), ('b1','another',0)`.execute(db);
  await sql`INSERT INTO groupMembers (id,churchId,groupId,personId) VALUES
    ('a1','test','first','a1'), ('a2','test','second','a2'), ('b1','another','first','b1')`.execute(db);
  await sql`INSERT INTO groupMemberHistory (id,churchId,groupId,personId,action,actionDate) VALUES
    ('1','test','first','a1','joined','2025-01-15'), ('2','test','second','a2','left','2025-01-20'),
    ('3','another','first','b1','joined','2025-01-25'), ('4','test','first','a1','left','2024-10-10')`.execute(db);
  const since = new Date("2025-01-01T00:00:00Z");
  assert.equal((await members.loadHealthSummary("test")).length, 2);
  assert.equal((await history.loadCountsSince("test", since)).length, 2);
  const selected = await members.loadHealthSummary("test", "first");
  assert.equal(selected.length, 1);
  assert.equal(selected[0].memberCount, 1);
  assert.deepEqual(await history.loadCountsSince("test", since, "first"), [{ groupId: "first", action: "joined", count: 1 }]);
});
