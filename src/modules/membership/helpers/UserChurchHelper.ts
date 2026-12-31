import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { sql } from "kysely";
import { Repos } from "../repositories/index.js";
import { RepoManager } from "../../../shared/infrastructure/index.js";
import { getDb } from "../db/index.js";
import { Person, User } from "../models/index.js";
import { PersonEmailMatcher } from "./PersonEmailMatcher.js";

export class UserChurchHelper {
  private static async repos(): Promise<Repos> {
    return await RepoManager.getRepos<Repos>("membership");
  }

  // People can share an email, so the login only goes to the person it fits best.
  private static async isBestMatch(repos: Repos, churchId: string, personId: string, user: User): Promise<boolean> {
    const email = (user.email || "").trim().toLowerCase();
    const people = (await repos.person.searchEmail(churchId, email)).filter((p) => (p.email || "").trim().toLowerCase() === email);
    return people.length < 2 || PersonEmailMatcher.pick(people, user.firstName, user.lastName)?.id === personId;
  }

  // Scenario 1: When a person is added to a group, create userChurch if matching user exists
  public static async createForGroupMember(churchId: string, personId: string): Promise<void> {
    const repos = await this.repos();
    const person: Person = await repos.person.load(churchId, personId);
    if (!person?.email) return;
    const user = await repos.user.loadByEmail(person.email);
    if (!user) return;
    const existing = await repos.userChurch.loadByUserId(user.id, churchId);
    if (!existing && await this.isBestMatch(repos, churchId, personId, user)) await repos.userChurch.save({ userId: user.id, churchId, personId });
  }

  // Never enumerate other churches by email. Anonymous registration has no
  // ambient scope, so validate its explicit church against the live directory.
  public static async createForNewUser(userId: string, email: string, preferredChurchId?: string): Promise<boolean> {
    const store = demoStore();
    const current = store?.current()?.church;
    const churchId = preferredChurchId || current;
    if (!email || typeof churchId !== "string" || !churchId || churchId === "0" ||
      (current && current !== "0" && current !== churchId)) return true;
    const { rows } = await sql<{ id: string }>`SELECT c.id FROM churches c
      WHERE c.id=${churchId} AND c.archivedDate IS NULL
      AND NOT EXISTS (SELECT 1 FROM userChurches WHERE userId=${userId} AND churchId=c.id)
      AND EXISTS (SELECT 1 FROM users WHERE id=${userId} AND LOWER(email)=LOWER(${email}))`.execute(getDb());
    if (rows.length !== 1 || rows[0].id !== churchId) return true;
    const lookup = () => sql<{ personId: string }>`SELECT id AS personId FROM people
      WHERE churchId=${churchId} AND LOWER(email)=LOWER(${email}) AND removed=0 LIMIT 2`.execute(getDb());
    try {
      const matches = store ? await store.run(churchId, lookup) : await lookup();
      if (matches.rows.length === 1) {
        const repos = await this.repos();
        await repos.userChurch.save({ userId, churchId, personId: matches.rows[0].personId });
      }
      return true;
    } catch (error) {
      if (!store) throw error;
      // The account already exists. Allow sign-in and an explicit join on retry.
      console.warn("Selected church membership lookup unavailable");
      return false;
    }
  }

  // Scenario 3: When person email is updated, create userChurch if matching user exists and person is in groups
  public static async createForPersonEmailUpdate(churchId: string, personId: string, email: string): Promise<void> {
    if (!email) return;
    const repos = await this.repos();
    const groups = await repos.groupMember.loadForPerson(churchId, personId);
    if (!groups?.length) return;
    const user = await repos.user.loadByEmail(email);
    if (!user || await repos.userChurch.loadByUserId(user.id, churchId)) return;
    if (!await this.isBestMatch(repos, churchId, personId, user)) return;
    await repos.userChurch.save({ userId: user.id, churchId, personId });
  }
}
