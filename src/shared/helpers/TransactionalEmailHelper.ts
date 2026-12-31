import { EmailHelper } from "@churchapps/apihelper";
import { Environment } from "./Environment.js";

// Allowlist: auth codes, password resets, invites, receipts, security alerts ONLY — everything else goes through the notification funnel.
export class TransactionalEmailHelper {
  // `"Church Name" <support@…>` so inboxes show the church instead of "support". Same address, so SES identity/SPF/DKIM are unchanged.
  static fromAddress(displayName?: string | null, address: string = Environment.supportEmail || "support@churchapps.org"): string {
    const name = (displayName || "").replace(/[\x00-\x1f\x7f"\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64).trim();
    if (!name) return address;
    // SES Source must be ASCII; encode anything else as RFC 2047.
    const display = /^[\x20-\x7e]*$/.test(name) ? name : `=?UTF-8?B?${Buffer.from(name, "utf8").toString("base64")}?=`;
    return `"${display}" <${address}>`;
  }

  // A church's logoLight setting, when it is safe to put in an email (https only, so mail clients don't block it).
  static logoUrl(stored?: string | null): string | undefined {
    return typeof stored === "string" && /^https:\/\//i.test(stored) ? stored : undefined;
  }

  // A church's supportContact setting, when it is one email address. It may also be a link, and SES rejects the whole send on a bad Reply-To.
  static replyAddress(stored?: string | null): string | undefined {
    const address = (stored || "").trim();
    return /^[\w!#$%&'*+/=?^`{|}~-]+(\.[\w!#$%&'*+/=?^`{|}~-]+)*@([a-z\d]([a-z\d-]*[a-z\d])?\.)+[a-z]{2,}$/i.test(address) ? address : undefined;
  }

  static sendTransactional(
    from: string,
    to: string,
    appName: string,
    appUrl: string,
    subject: string,
    contents: string,
    template?: "EmailTemplate.html" | "ChurchEmailTemplate.html",
    replyTo?: string,
    logoUrl?: string,
    headers?: Record<string, string>
  ): Promise<void> {
    if (!headers) return EmailHelper.sendTemplatedEmail(from, to, appName, appUrl, subject, contents, template, replyTo, logoUrl);
    // apihelper before 1.3 takes no headers and ignores them.
    const send = EmailHelper.sendTemplatedEmail as (...args: unknown[]) => Promise<void>;
    return send.call(EmailHelper, from, to, appName, appUrl, subject, contents, template, replyTo, logoUrl, headers);
  }
}
