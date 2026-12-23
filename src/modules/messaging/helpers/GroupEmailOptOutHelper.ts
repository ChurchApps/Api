import crypto from "crypto";
import { Environment } from "../../../shared/helpers/Environment.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { Repos } from "../repositories/index.js";
import { MembershipRepos } from "./ForeignRepos.js";

const CATEGORY = "group_email";
const CHANNEL = "email";

// The Unsubscribe link in email staff write to a group or list. The choice is per church and is the same
// "Group Email" switch the member sees in the app. Password resets, receipts and reminders never read it.
// The token has no expiry, because unsubscribe links must keep working; it can only change this one switch.
export class GroupEmailOptOutHelper {
  static token(churchId: string, personId: string): string {
    if (!Environment.jwtSecret) throw new Error("jwtSecret is not configured");
    return crypto.createHmac("sha256", Environment.jwtSecret).update(`group-email:${churchId}:${personId}`).digest("base64url");
  }

  static verify(churchId: string, personId: string, token: string | undefined): boolean {
    if (!churchId || !personId || typeof token !== "string" || !Environment.jwtSecret) return false;
    const actual = Buffer.from(token);
    const expected = Buffer.from(this.token(churchId, personId));
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  static url(churchId: string, personId: string): string {
    return `${Environment.messagingApi}/unsubscribe/${encodeURIComponent(churchId)}/${encodeURIComponent(personId)}/${this.token(churchId, personId)}`;
  }

  // RFC 8058: mail apps show their own Unsubscribe button and POST to the link.
  static headers(url: string): Record<string, string> {
    return { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  }

  static loadOptedOut(repos: Repos, churchId: string): Promise<Set<string>> {
    return repos.notificationPreferenceOverride.loadOptedOutPersonIds(churchId, CATEGORY, CHANNEL);
  }

  // Family members can share an address; whoever reads that inbox answers for all of them. False when the person is gone.
  static async set(churchId: string, personId: string, optedIn: boolean): Promise<boolean> {
    const membership = await RepoManager.getRepos<MembershipRepos>("membership");
    const messaging = await RepoManager.getRepos<Repos>("messaging");
    const person = (await membership.person.loadByIds(churchId, [personId]))[0];
    if (!person) return false;
    const email = (person.email || "").trim().toLowerCase();
    const sameInbox = email ? (await membership.person.searchEmail(churchId, email)).filter((p) => (p.email || "").trim().toLowerCase() === email) : [];
    for (const id of new Set([personId, ...sameInbox.map((p) => p.id)])) {
      await messaging.notificationPreferenceOverride.save({ churchId, personId: id, categoryKey: CATEGORY, channel: CHANNEL, optedIn });
    }
    return true;
  }
}
