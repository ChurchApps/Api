import { Event, Registration, RegistrationMember, RegistrationPayment } from "../models/index.js";
import type { Repos } from "../repositories/Repos.js";
import { RegistrationHelper, RegistrationPaymentHelper, RegistrationPricingHelper } from "./index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";

export interface RegistrationCharge {
  registrationId: string;
  // "signup" pays what was due at sign-up (maybe only a deposit); "balance" pays the rest later.
  kind: "signup" | "balance";
  transactionId: string;
  amount: number;
  currency?: string;
  method?: string;
  provider?: string;
  gatewayId?: string;
}

// busy: another request is recording this payment right now. conflict: it already paid for a different registration.
export type RegistrationCreditResult = "credited" | "duplicate" | "busy" | "missing" | "conflict";

type CreditRepos = Pick<Repos, "registration" | "registrationPayment">;
type SignupRepos = Pick<Repos, "event" | "registrationMember">;

const num = (value: unknown) => RegistrationPricingHelper.num(value);
const round = (value: number) => RegistrationPricingHelper.round(value);

// Checkout and the gateway's webhook can both report the same charge; whichever comes first credits it.
export class RegistrationCreditHelper {
  // A pending ledger row this old was left by a request that died, and may be finished by another.
  static readonly STALE_MS = 2 * 60 * 1000;
  static waitMs = 400;

  static async credit(repos: CreditRepos, churchId: string, charge: RegistrationCharge): Promise<{ result: RegistrationCreditResult; registration?: Registration }> {
    const registration = await repos.registration.load(churchId, charge.registrationId);
    if (!registration) return { result: "missing" };

    let row = await repos.registrationPayment.loadCharge(churchId, charge.transactionId);
    let claimed = false;
    if (!row) {
      const pending: RegistrationPayment = {
        churchId,
        registrationId: registration.id,
        gatewayId: charge.gatewayId || null,
        provider: charge.provider,
        transactionId: charge.transactionId,
        method: charge.method || "card",
        amount: charge.amount,
        currency: (charge.currency || "usd").toLowerCase(),
        kind: "charge",
        status: "pending",
        personId: registration.personId || null
      };
      claimed = await repos.registrationPayment.claimCharge(pending);
      row = claimed ? pending : await repos.registrationPayment.loadCharge(churchId, charge.transactionId);
      if (!row) return { result: "busy" };
    }
    if (row.registrationId !== registration.id) return { result: "conflict" };

    for (let i = 0; !claimed && row?.status === "pending" && !this.isStale(row); i++) {
      if (i === 5) return { result: "busy" };
      await new Promise((resolve) => setTimeout(resolve, this.waitMs));
      row = await repos.registrationPayment.loadCharge(churchId, charge.transactionId);
    }
    if (!row) return { result: "busy" };
    if (!claimed && row.status !== "pending") return { result: "duplicate", registration: await repos.registration.load(churchId, registration.id) };

    const updated = await this.addToPaid(repos, churchId, registration, row, charge.kind, claimed);
    await repos.registrationPayment.save({ ...row, status: "succeeded" });
    return { result: "credited", registration: updated };
  }

  // What follows a paid (or free) sign-up: the registration.created event and the confirmation email.
  static async completeSignup(repos: SignupRepos, churchId: string, registration: Registration, known?: { event: Event; members: RegistrationMember[]; email: string }): Promise<void> {
    const members = known?.members ?? await repos.registrationMember.loadForRegistration(churchId, registration.id);
    await WebhookDispatcher.emit(churchId, "registration.created", { ...registration, members });
    try {
      const event = known?.event ?? await repos.event.load(churchId, registration.eventId);
      const email = known ? known.email : registration.personId ? (await getMembershipModuleGateway().loadPerson(churchId, registration.personId))?.email : null;
      const church = await getMembershipModuleGateway().loadChurch(churchId);
      await RegistrationHelper.sendConfirmationEmail(email, church?.name || "Church", event, registration, members, church?.timeZone);
    } catch (e) {
      console.error("Failed to send registration confirmation email", e);
    }
  }

  private static isStale(row: RegistrationPayment): boolean {
    return !row.createdDate || Date.now() - new Date(row.createdDate).getTime() > this.STALE_MS;
  }

  // The money has moved, so keep trying when another write changes the paid total first.
  private static async addToPaid(repos: CreditRepos, churchId: string, registration: Registration, row: RegistrationPayment, kind: RegistrationCharge["kind"], claimed: boolean): Promise<Registration> {
    let current = registration;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) current = await repos.registration.load(churchId, registration.id);
      if (!current) break;
      // Finishing for a request that died: it may have raised the paid total before it could mark the row.
      if (!claimed && await this.isAlreadyInPaid(repos, churchId, current, row)) return current;
      const amountPaid = round(num(current.amountPaid) + num(row.amount));
      // A sign-up is confirmed by its first payment, even a deposit. A cancelled registration stays cancelled.
      const status = kind === "signup" && current.status === "pending" ? "confirmed" : RegistrationPaymentHelper.statusAfterPayment(current, amountPaid);
      if (await repos.registration.updatePaidIfUnchanged(churchId, current.id, current, { amountPaid, status })) return { ...current, amountPaid, status };
    }
    throw new Error(`Registration payment ${row.transactionId} was charged but the paid total of ${registration.id} could not be updated`);
  }

  private static async isAlreadyInPaid(repos: CreditRepos, churchId: string, registration: Registration, row: RegistrationPayment): Promise<boolean> {
    const others = (await repos.registrationPayment.loadForRegistration(churchId, registration.id)).filter((p) => p.id !== row.id && (p.status || "succeeded") === "succeeded");
    const recorded = others.reduce((sum, p) => sum + (RegistrationPaymentHelper.isRefund(p) ? -num(p.amount) : num(p.amount)), 0);
    return round(num(registration.amountPaid)) >= round(recorded + num(row.amount));
  }
}
