import { sql } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/sqlite";
import { getDb } from "../db/index.js";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import type { Api, RolePermission } from "../models/index.js";
import { MembershipStatusHelper } from "../helpers/MembershipStatusHelper.js";
import { HouseholdActorHelper, actForQuery, type ActForRow } from "../helpers/HouseholdActorHelper.js";
import { SettingRepo } from "./SettingRepo.js";

export function loginPersonQuery(churchId: string, personId: string) {
  return getDb().selectFrom("people as p")
    .leftJoin("groupMembers as gm", (join) => join.onRef("gm.personId", "=", "p.id").onRef("gm.churchId", "=", "p.churchId"))
    .leftJoin("groups as g", (join) => join.onRef("g.id", "=", "gm.groupId").onRef("g.churchId", "=", "p.churchId").on("g.removed", "=", false))
    .select(["p.id as personId", "p.membershipStatus", "g.id as groupId", "g.name", "g.tags", "gm.leader"])
    .where("p.churchId", "=", churchId)
    .where("p.id", "=", personId)
    .where("p.removed", "=", false);
}

export function ownedPermissionsQuery(churchId: string, userId?: string) {
  let query = getDb().selectFrom("roles as r")
    .innerJoin("rolePermissions as rp", (join) => join.onRef("rp.roleId", "=", "r.id").onRef("rp.churchId", "=", "r.churchId"))
    .select(["rp.apiName", "rp.contentType", "rp.contentId", "rp.action"])
    .distinct()
    .where("r.churchId", "=", churchId)
    .where(sql<boolean>`COALESCE(rp.contentType,'') <> 'Server'`);
  if (userId !== undefined) {
    query = query.innerJoin("roleMembers as rm", (join) => join.onRef("rm.roleId", "=", "r.id").onRef("rm.churchId", "=", "r.churchId"))
      .where("rm.userId", "=", userId);
  }
  return query.orderBy("rp.apiName").orderBy("rp.contentType").orderBy("rp.contentId").orderBy("rp.action");
}

export function everyoneQuery(ids: string[]) {
  return getDb().selectFrom("rolePermissions")
    .select(["churchId", "apiName", "contentType", "contentId", "action"])
    .where("churchId", "in", ids)
    .where("roleId", "is", null)
    .where(sql<boolean>`COALESCE(contentType,'') <> 'Server'`)
    .orderBy("churchId").orderBy("apiName").orderBy("contentType").orderBy("action");
}

export function groupEveryone(rows: RolePermission[]) {
  const result: Record<string, Api[]> = {};
  rows.forEach((row) => {
    const apis = (result[row.churchId] ??= []);
    let api = apis.find((a) => a.keyName === row.apiName);
    if (!api) {
      api = { keyName: row.apiName, permissions: [] };
      apis.push(api);
    }
    api.permissions.push({ action: row.action, contentId: row.contentId, contentType: row.contentType });
  });
  return result;
}

// The relay returns derived SQLite JSON columns as text. Decode only the
// outer arrays so settings containing JSON remain unchanged strings.
function decode<T>(value: T[]): T[] {
  const rows = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(rows)) throw Error("Invalid church login data");
  return rows;
}

async function snapshot(churchId: string, personId?: string, userId?: string) {
  const scope = demoStore()?.current();
  if (!scope?.owned || scope.church !== churchId) throw Error("Missing owned login scope");
  const keys = ["logoLight", "logoDark"];
  if (personId) keys.push(MembershipStatusHelper.SETTING_KEY);
  const settings = getDb().selectFrom("settings").select(["id", "churchId", sql.ref<string>("userId").as("userId"), "keyName", "value", "public"])
    .where("churchId", "=", churchId).where("keyName", "in", keys).where(sql.ref<boolean>("public"), "=", true);
  const row = await getDb().selectNoFrom([
    jsonArrayFrom(settings).as("logos"),
    (personId ? jsonArrayFrom(loginPersonQuery(churchId, personId)) : sql<never[]>`'[]'`).as("profile"),
    (personId ? jsonArrayFrom(actForQuery(churchId, personId)) : sql<never[]>`'[]'`).as("household"),
    (personId ? jsonArrayFrom(everyoneQuery([churchId])) : sql<never[]>`'[]'`).as("everyone"),
    (userId ? jsonArrayFrom(ownedPermissionsQuery(churchId, userId)) : sql<never[]>`'[]'`).as("grants")
  ]).executeTakeFirstOrThrow();
  const people = decode(row.profile);
  return {
    roles: decode(row.grants),
    everyone: groupEveryone(decode(row.everyone)),
    settings: SettingRepo.keepOnePerKey(decode(row.logos).map(s => ({ ...s, public: Boolean(s.public) }))),
    details: people.length ? {
      actFor: HouseholdActorHelper.children(decode(row.household) as ActForRow[]),
      person: { id: people[0].personId, membershipStatus: people[0].membershipStatus },
      groups: people.filter(g => g.groupId).map(g => ({ id: g.groupId, name: g.name, tags: g.tags, leader: g.leader == null ? g.leader : Boolean(g.leader) }))
    } : null
  };
}

// One instance per authenticated request. Never reuse roles across sign-ins.
export class LoginChurchReader {
  readonly results = new Map<string, Awaited<ReturnType<typeof snapshot>>>();

  constructor(private ready: Promise<unknown>, private links: Map<string, string>, private selected?: string) {}

  wants(churchId: string) {
    return this.selected === undefined || this.selected === churchId;
  }

  async roleLookups(ids: readonly string[]) {
    await this.ready;
    return ids.filter(id => this.wants(id) || !this.links.has(id));
  }

  async read(churchId: string, userId?: string) {
    const result = await snapshot(churchId, this.links.get(churchId), userId);
    this.results.set(churchId, result);
    return result;
  }
}
