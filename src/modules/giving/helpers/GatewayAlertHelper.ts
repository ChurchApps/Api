import { EncryptionHelper } from "@churchapps/apihelper";
import { Environment } from "../../../shared/helpers/Environment.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import type { Gateway } from "../models/index.js";

// Emails a church's administrators when a change could alter where its gifts go.
export class GatewayAlertHelper {
  // B1Admin saves the gateway with every giving setting, so only real differences count. Fees and currency don't move
  // money elsewhere, and the webhook key is renewed on every save.
  static describe(before: Partial<Gateway> | null, after: Partial<Gateway> | null): string[] {
    if (!before && !after) return [];
    if (!before) return [`Online giving was set up with ${this.name(after)}.`];
    if (!after) return [`Online giving with ${this.name(before)} was removed.`];
    const changes: string[] = [];
    if ((before.provider || "").toLowerCase() !== (after.provider || "").toLowerCase()) changes.push(`The payment provider changed from ${this.name(before)} to ${this.name(after)}.`);
    if ((before.publicKey || "") !== (after.publicKey || "") || this.secret(before.privateKey) !== this.secret(after.privateKey)) changes.push(`The ${this.name(after)} account keys changed. Gifts may now go to a different account.`);
    if ((before.environment || "production") !== (after.environment || "production")) changes.push(`The account mode changed from ${before.environment || "production"} to ${after.environment || "production"}.`);
    if (this.canonical(before.settings) !== this.canonical(after.settings)) changes.push(`Other ${this.name(after)} settings changed.`);
    return changes;
  }

  // The change is already saved, so a mail problem is logged and never fails the request.
  static async notify(churchId: string, changedBy: string | undefined, before: Partial<Gateway> | null, after: Partial<Gateway> | null): Promise<void> {
    try {
      const changes = this.describe(before, after);
      if (changes.length === 0) return;
      const membership = getMembershipModuleGateway();
      const [emails, church] = await Promise.all([membership.loadSettingsAdminEmails(churchId), membership.loadChurch(churchId)]);
      const name = church?.name || "your church";
      const root = Environment.b1AdminRoot ?? "";
      const contents = `
        <h3 style="font-size: 20px;">Online giving settings changed</h3>
        <p style="font-size: 15px;">${this.escapeHtml(changedBy || "Someone")} changed how ${this.escapeHtml(name)} receives online gifts.</p>
        <ul style="font-size: 15px;">${changes.map((c) => `<li>${this.escapeHtml(c)}</li>`).join("")}</ul>
        <p style="font-size: 15px;">If you expected this, there is nothing to do. If you didn't, check the settings now and ask whoever made the change.</p>
        <h4 style="font-size: 14px;">
          <a href="${root}/settings" target="_blank" rel="noreferrer noopener">Check giving settings</a>
        </h4>
      `;
      const results = await Promise.allSettled(emails.map((email) =>
        TransactionalEmailHelper.sendTransactional(TransactionalEmailHelper.fromAddress(church?.name), email, name, root, "Your online giving settings changed", contents, "ChurchEmailTemplate.html")));
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed || emails.length === 0) console.error(`[GatewayAlertHelper] Church ${churchId}: ${failed} of ${emails.length} alerts failed`);
    } catch (e) {
      console.error(`[GatewayAlertHelper] Alert failed for church ${churchId}:`, e);
    }
  }

  private static name(gateway: Partial<Gateway>): string {
    return gateway.provider || "an unknown provider";
  }

  // Encrypting the same key twice gives different text.
  private static secret(encrypted?: string): string {
    if (!encrypted) return "";
    try { return EncryptionHelper.decrypt(encrypted) || ""; } catch { return encrypted; }
  }

  // Some databases return stored settings as JSON text.
  private static canonical(settings?: Record<string, unknown> | string | null): string {
    let value = settings;
    if (typeof value === "string") {
      try { value = JSON.parse(value) as Record<string, unknown> | null; } catch { return value as string; }
    }
    return JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  }

  private static escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
}
