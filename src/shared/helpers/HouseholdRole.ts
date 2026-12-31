interface HouseholdMember {
  householdRole?: string | null;
  birthDate?: Date | string | null;
}

const ADULT_AGE = 18;
const role = (p: HouseholdMember) => (p?.householdRole || "").trim().toLowerCase();

// The one rule for who may act for whom in a household. Roles are kept by church staff; a missing birth date is
// taken at the word of the role.
export class HouseholdRole {
  public static age(birthDate: Date | string | null | undefined, now = new Date()): number | null {
    if (!birthDate) return null;
    const d = new Date(birthDate);
    if (isNaN(d.getTime())) return null;
    let age = now.getUTCFullYear() - d.getUTCFullYear();
    if (now.getUTCMonth() < d.getUTCMonth() || (now.getUTCMonth() === d.getUTCMonth() && now.getUTCDate() < d.getUTCDate())) age--;
    return age;
  }

  /** Head or Spouse, and not known to be under 18. */
  public static isAdult(p: HouseholdMember, now = new Date()): boolean {
    const age = this.age(p?.birthDate, now);
    return ["head", "spouse"].includes(role(p)) && !(age !== null && age < ADULT_AGE);
  }

  /** Child, and not known to be 18 or older. */
  public static isChild(p: HouseholdMember, now = new Date()): boolean {
    const age = this.age(p?.birthDate, now);
    return role(p) === "child" && !(age !== null && age >= ADULT_AGE);
  }
}
