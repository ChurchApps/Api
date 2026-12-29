import type { Repos } from "../../modules/membership/repositories/index.js";

const DAY = 24 * 60 * 60;

/** Tells support when one login that is not a server admin uses the Api for more than MAX_CHURCHES churches in a day, from any app or script. */
export class ManyChurchesWatch {
  static readonly MAX_CHURCHES = 5;

  // Pairs this process has already stored, so most requests cost no query. The database holds the real count.
  private static seen = new Map<string, number>();

  /** True the first time this process sees the login at the church in a day. */
  static isNew(userId: string, churchId: string, now = Date.now()): boolean {
    const key = `${userId}|${churchId}`;
    const since = this.seen.get(key);
    if (since !== undefined && now - since < DAY * 1000) return false;
    if (this.seen.size >= 10000) this.seen.clear();
    this.seen.set(key, now);
    return true;
  }

  // Not kept in userChurches: a row there gives access, so a visit must never create one.
  // Counts live in loginAttempts, which every server process shares and the nightly job empties after a day.
  static async record(repos: Repos, userId: string, email: string | undefined, churchId: string): Promise<void> {
    const prefix = `churches|${userId}|`;
    await repos.loginAttempt.increment(prefix + churchId, DAY);
    const churchIds = (await repos.loginAttempt.loadKeys(prefix, DAY)).map((key) => key.slice(prefix.length));
    if (churchIds.length <= this.MAX_CHURCHES) return;

    const alertKey = `churchesAlert|${userId}`;
    if (await repos.loginAttempt.loadCount(alertKey, DAY)) return;
    // Not every token a server admin uses carries the permission, so check the role itself.
    if (await repos.rolePermission.isServerAdmin(userId)) return;
    // A self-hosted install that never set its support address would mail its churches' details to ChurchApps.
    if ((process.env.SELF_HOSTED || process.env.RAILWAY_ENVIRONMENT) && !process.env.SUPPORT_EMAIL) {
      console.warn(`[ManyChurchesWatch] User ${userId} used ${churchIds.length} churches in a day`);
    } else {
      const { Environment } = await import("../helpers/Environment.js");
      const { TransactionalEmailHelper } = await import("../helpers/TransactionalEmailHelper.js");
      const churches = await repos.church.loadByIds(churchIds);
      const names = churches.map((c) => `${this.escapeHtml(c.name || "")} (${this.escapeHtml(c.id)})`);
      const contents = `
        <h3 style="font-size: 20px;">One login used ${churchIds.length} churches in a day</h3>
        <p style="font-size: 15px;">${this.escapeHtml(email || "Unknown email")} (user ${this.escapeHtml(userId)}) is not a server admin, and used these churches:</p>
        <p style="font-size: 15px;">${names.join("<br />")}</p>
        <p style="font-size: 15px;">It may be someone who helps several churches. If you don't recognize them, check how they got access.</p>
      `;
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, "B1", Environment.b1AdminRoot ?? "", "One login used many churches", contents);
    }
    // Marked after sending, so a failed email is tried again at the next church.
    await repos.loginAttempt.increment(alertKey, DAY);
  }

  private static escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
}
