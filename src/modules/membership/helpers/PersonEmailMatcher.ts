interface EmailMatch {
  id?: string;
  firstName?: string;
  lastName?: string;
  householdRole?: string;
  removed?: boolean | number;
}

const clean = (value: string | null | undefined) => (value || "").trim().toLowerCase();

// Families often share one email. Picks the record a login belongs to: the same name first, then a
// household adult, and a child only when nobody else fits. People already opened by another login are
// skipped unless the first name matches, so a second login can't take over a relative's record.
export class PersonEmailMatcher {
  public static pick<T extends EmailMatch>(people: T[], firstName?: string, lastName?: string, linkedElsewhere: ReadonlySet<string> = new Set()): T | null {
    const first = clean(firstName);
    const last = clean(lastName);
    const sameFirst = (p: T) => !!first && clean(p.firstName) === first;
    const score = (p: T) => {
      const role = clean(p.householdRole);
      return (p.removed ? 0 : 100) + (sameFirst(p) ? 20 : 0) + (sameFirst(p) && clean(p.lastName) === last ? 10 : 0)
        + (role === "head" ? 3 : role === "spouse" ? 2 : role === "child" ? 0 : 1);
    };
    const open = people.filter((p) => sameFirst(p) || !linkedElsewhere.has(p.id));
    return open.reduce<T | null>((best, p) => (!best || score(p) > score(best) ? p : best), null);
  }
}
