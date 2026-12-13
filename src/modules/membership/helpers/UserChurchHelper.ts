import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { sql } from "kysely";
import { Repos } from "../repositories/index.js";
import { RepoManager } from "../../../shared/infrastructure/index.js";
import { getDb } from "../db/index.js";
import { UserChurch, Person } from "../models/index.js";

export class UserChurchHelper {

  private static async repos(): Promise<Repos> {
    return await RepoManager.getRepos<Repos>("membership");
  }

  // Scenario 1: When a person is added to a group, create userChurch if matching user exists
  public static async createForGroupMember(churchId: string, personId: string): Promise<void> {
    const repos = await this.repos();
    const person: Person = await repos.person.load(churchId, personId);
    if (!person?.email) return;

    const user = await repos.user.loadByEmail(person.email);
    if (!user) return;

    const existing = await repos.userChurch.loadByUserId(user.id, churchId);
    if (existing) return;

    const userChurch: UserChurch = { userId: user.id, churchId, personId };
    await repos.userChurch.save(userChurch);
  }

  // Scenario 2: When user is created, find all matching people across non-archived churches
  public static async createForNewUser(userId: string, email: string): Promise<void> {
    if (!email) return;
    const repos = await this.repos();

    // Find people with exact email match in non-archived churches,
    // excluding churches where a userChurch already exists.
    const directory = () => sql<{ personId: string; churchId: string }>`
      SELECT p.id as personId, p.churchId
      FROM people p
      INNER JOIN churches c ON c.id = p.churchId AND c.archivedDate IS NULL
      LEFT JOIN userChurches uc ON uc.userId = ${userId} AND uc.churchId = p.churchId
      WHERE LOWER(p.email) = LOWER(${email}) AND p.removed = 0 AND uc.id IS NULL
      GROUP BY p.churchId, p.id
    `.execute(getDb());
    const store = demoStore();
    const matches = (await (store ? store.run("", directory) : directory())).rows;
    if (store) {
      // New user discovery is global. Never join the shared directory inside a church file,
      // or use a stale MySQL person for an assigned church.
      const { rows } = await sql<{ churchId: string; eligible: number }>`
        SELECT s.churchId, (c.id IS NOT NULL AND c.archivedDate IS NULL AND uc.id IS NULL) AS eligible
        FROM demoChurchStorage s
        LEFT JOIN churches c ON c.id = s.churchId
        LEFT JOIN userChurches uc ON uc.churchId = s.churchId AND uc.userId = ${userId}
        WHERE s.engine = 'sqlite'`.execute(getDb());
      const assigned = new Set(rows.map((row) => row.churchId));
      for (let i = matches.length - 1; i >= 0; i--) if (assigned.has(matches[i].churchId)) matches.splice(i, 1);
      for (const { churchId, eligible } of rows) {
        if (!eligible) continue;
        const local = await store.run(churchId, () => sql<{ personId: string; churchId: string }>`
          SELECT id AS personId, churchId FROM people
          WHERE churchId = ${churchId} AND LOWER(email) = LOWER(${email}) AND removed = 0 LIMIT 2`.execute(getDb()));
        matches.push(...local.rows);
      }
    }

    // Link only when the email identifies exactly one person in the church. When several people
    // share it, don't guess - the caller (e.g. B1Admin adding a person to a role) links the right one.
    const matchCounts = new Map<string, number>();
    for (const match of matches) matchCounts.set(match.churchId, (matchCounts.get(match.churchId) || 0) + 1);
    const savePromises: Promise<UserChurch>[] = [];
    for (const match of matches) {
      if (matchCounts.get(match.churchId) !== 1) continue;
      savePromises.push(repos.userChurch.save({ userId, churchId: match.churchId, personId: match.personId }));
    }
    if (savePromises.length > 0) await Promise.all(savePromises);
  }

  // Scenario 3: When person email is updated, create userChurch if matching user exists and person is in groups
  public static async createForPersonEmailUpdate(churchId: string, personId: string, email: string): Promise<void> {
    if (!email) return;
    const repos = await this.repos();

    const groups = await repos.groupMember.loadForPerson(churchId, personId);
    if (!groups || groups.length === 0) return;

    const user = await repos.user.loadByEmail(email);
    if (!user) return;

    const existing = await repos.userChurch.loadByUserId(user.id, churchId);
    if (existing) return;

    const userChurch: UserChurch = { userId: user.id, churchId, personId };
    await repos.userChurch.save(userChurch);
  }
}
