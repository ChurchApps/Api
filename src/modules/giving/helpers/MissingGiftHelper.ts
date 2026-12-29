import { Environment } from "../../../shared/helpers/Environment.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { AwaitedGifts, type AwaitedGift, type TakenPayment } from "../repositories/AwaitedGifts.js";

// Gateways send a failed webhook again within the first hours, so newer payments are left for the next night.
const HOUR = 60 * 60 * 1000;
const CARD_MS = 2 * HOUR;
// Webhooks set up before 2026 only hear of a bank gift once it clears, days later.
const BANK_MS = 8 * 24 * HOUR;

/** Tells support about payments we took whose gift was never saved. Opens no church file and calls no gateway. */
export class MissingGiftHelper {
  /** Call when a payment succeeded and its gift is still to be saved. `clearing` is a bank gift on its way; `isSaved` looks for a gift that got there first. */
  static async expect(payment: Omit<TakenPayment, "dueAt">, clearing: boolean, isSaved: () => Promise<boolean>): Promise<void> {
    if (!payment.transactionId || !this.isWatched()) return;
    try {
      await AwaitedGifts.add({ ...payment, amount: Number(payment.amount), dueAt: Date.now() + (clearing ? BANK_MS : CARD_MS) });
      // The webhook can save the gift before the row above exists, and then nothing would remove it.
      if (await isSaved()) await AwaitedGifts.clear(payment.churchId, payment.transactionId);
    } catch (e) {
      // The donor has paid; watching the payment must never fail it.
      console.error(`[MissingGiftHelper] Could not watch ${payment.provider} payment ${payment.transactionId} for church ${payment.churchId}:`, (e as Error).message);
    }
  }

  /** Emails support one list of the payments still without a gift. Each is reported once. */
  static async report(now = Date.now()): Promise<{ churches: number; gifts: number } | undefined> {
    if (!this.isWatched()) return undefined;
    const missing = await AwaitedGifts.loadOverdue(now);
    if (missing.length === 0) return { churches: 0, gifts: 0 };
    const churches = await this.sendAlert(missing);
    // Only once the email is out, so a failed email is tried again the next night.
    await AwaitedGifts.remove(missing);
    return { churches, gifts: missing.length };
  }

  // Demo data is reset every hour, which would look like missing gifts. A self-hosted install that never set its support
  // address would mail its church's details to ChurchApps.
  private static isWatched(): boolean {
    if (process.env.SELF_HOSTED || process.env.RAILWAY_ENVIRONMENT) return !!process.env.SUPPORT_EMAIL;
    return Environment.currentEnvironment?.toLowerCase() === "prod";
  }

  // Names churches and totals only: who gave stays out of email.
  private static async sendAlert(missing: AwaitedGift[]): Promise<number> {
    const churches = new Map<string, { name: string; gifts: number; sums: Map<string, number> }>();
    for (const { churchId, churchName, provider, amount, currency } of missing) {
      const church = churches.get(churchId) ?? { name: churchName || churchId, gifts: 0, sums: new Map<string, number>() };
      const unit = `${currency.toUpperCase()} through ${provider}`;
      church.gifts++;
      church.sums.set(unit, (church.sums.get(unit) ?? 0) + amount);
      churches.set(churchId, church);
    }
    const items = [...churches].map(([id, { name, gifts, sums }]) => {
      const totals = [...sums].map(([unit, sum]) => `${sum.toFixed(2)} ${unit}`).join(" and ");
      return `<li>${this.escapeHtml(`${name} (${id}): ${gifts} ${gifts === 1 ? "gift" : "gifts"}, ${totals}`)}</li>`;
    });
    const contents = `
      <h3 style="font-size: 20px;">Payments without a recorded gift</h3>
      <p style="font-size: 15px;">Donors at these churches paid, but we never saved the gift:</p>
      <ul style="font-size: 15px; text-align: left;">${items.join("")}</ul>
      <p style="font-size: 15px;">If several churches are listed, recording gifts is probably broken for everyone. If it is one church, its webhook may be off.</p>
      <p style="font-size: 15px;">Once the cause is fixed, Import Missing Gifts in B1 Admin, under Donations, adds Stripe and Kingdom Funding gifts. Each payment is reported once.</p>
    `;
    await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, "B1", Environment.b1AdminRoot ?? "", "Payments without a recorded gift", contents);
    return churches.size;
  }

  private static escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
}
