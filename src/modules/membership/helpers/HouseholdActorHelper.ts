import { getDb } from "../db/index.js";
import { HouseholdRole } from "../../../shared/helpers/HouseholdRole.js";

type HouseholdDate = Date | string | null;

export interface ActForPerson {
  id: string;
  name: string;
}

export interface ActForRow {
  id: string;
  firstName?: string;
  displayName?: string;
  role?: string;
  birthDate?: HouseholdDate;
  adultRole?: string;
  adultBirthDate?: HouseholdDate;
}

/** A child's parent, with what is needed to reach them. */
export interface ChildParent {
  childId: string;
  childName: string;
  childEmail: string;
  childMobilePhone: string;
  personId: string;
  email: string;
  mobilePhone: string;
  smsOptedOut: boolean;
  firstName: string;
  lastName: string;
  displayName: string;
}

const shortName = (p: { firstName?: string; displayName?: string }) => (p.firstName || p.displayName || "").trim();

function pairs(churchId: string) {
  return getDb().selectFrom("people as adult")
    .innerJoin("people as child", (join) => join.onRef("child.churchId", "=", "adult.churchId").onRef("child.householdId", "=", "adult.householdId").onRef("child.id", "!=", "adult.id"))
    .where("adult.churchId", "=", churchId)
    .where("adult.householdId", "!=", "")
    .where("adult.removed", "=", false)
    .where("child.removed", "=", false);
}

/** Everyone sharing a household with this person, for HouseholdActorHelper.children to narrow. */
export function actForQuery(churchId: string, personId: string) {
  return pairs(churchId)
    .select(["child.id", "child.firstName", "child.displayName", "child.householdRole as role", "child.birthDate", "adult.householdRole as adultRole", "adult.birthDate as adultBirthDate"])
    .where("adult.id", "=", personId)
    .orderBy("child.displayName");
}

// Who a signed-in person may act for in their own household. Sign-in and every write go through the same rule.
export class HouseholdActorHelper {
  public static children(rows: ActForRow[]): ActForPerson[] {
    return rows
      .filter((r) => HouseholdRole.isAdult({ householdRole: r.adultRole, birthDate: r.adultBirthDate }) && HouseholdRole.isChild({ householdRole: r.role, birthDate: r.birthDate }))
      .map((r) => ({ id: r.id, name: shortName(r) }));
  }

  public static async loadActFor(churchId: string, personId: string): Promise<ActForPerson[]> {
    if (!churchId || !personId) return [];
    return this.children(await actForQuery(churchId, personId).execute() as ActForRow[]);
  }

  public static async loadParents(churchId: string, personIds: string[]): Promise<ChildParent[]> {
    if (!personIds.length) return [];
    const rows = await pairs(churchId)
      .select([
        "child.id as childId",
        "child.firstName as childFirstName",
        "child.displayName as childDisplayName",
        "child.email as childEmail",
        "child.mobilePhone as childMobilePhone",
        "child.householdRole as childRole",
        "child.birthDate as childBirthDate",
        "adult.id as personId",
        "adult.email",
        "adult.mobilePhone",
        "adult.smsOptedOut",
        "adult.firstName",
        "adult.lastName",
        "adult.displayName",
        "adult.householdRole",
        "adult.birthDate"
      ])
      .where("child.id", "in", personIds)
      .orderBy("adult.id")
      .execute();
    return rows
      .filter((r) => HouseholdRole.isAdult(r) && HouseholdRole.isChild({ householdRole: r.childRole, birthDate: r.childBirthDate }))
      .map((r) => ({
        childId: r.childId,
        childName: shortName({ firstName: r.childFirstName, displayName: r.childDisplayName }),
        childEmail: r.childEmail || "",
        childMobilePhone: r.childMobilePhone || "",
        personId: r.personId,
        email: r.email || "",
        mobilePhone: r.mobilePhone || "",
        smsOptedOut: !!r.smsOptedOut,
        firstName: r.firstName || "",
        lastName: r.lastName || "",
        displayName: r.displayName || ""
      }));
  }
}
