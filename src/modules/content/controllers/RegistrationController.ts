import { controller, httpPost, httpGet, httpPut, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { ContentBaseController } from "./ContentBaseController.js";
import { Event, Registration, RegistrationMember, RegistrationType, RegistrationSelection, RegistrationSelectionChoice, RegistrationCoupon, RegistrationPayment } from "../models/index.js";
import { Permissions, RegistrationHelper, RegistrationPaymentHelper, RegistrationPricingHelper } from "../helpers/index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { GatewayService } from "../../../shared/helpers/GatewayService.js";
import type { ChargeResult, RegistrationChargeTag } from "../../../shared/helpers/gateways/index.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { RegistrationCreditHelper } from "../helpers/RegistrationCreditHelper.js";
import { ChurchCurrencyHelper } from "../helpers/ChurchCurrencyHelper.js";
import { AnonymousRateLimiter } from "../helpers/AnonymousRateLimiter.js";
import { CaptchaPass } from "../../../shared/helpers/CaptchaPass.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import { withChurchTransaction } from "../../../shared/infrastructure/ChurchTransaction.js";
import { registrationPeople } from "../helpers/registrationPeople.js";
import { CurrencyHelper, type AuthenticatedUser } from "@churchapps/apihelper";

interface RegisterMemberInput { personId?: string; firstName: string; lastName: string; registrationTypeId?: string }
interface RegisterSelectionInput { selectionId: string; quantity?: number; registrationMemberId?: string }

interface RegisterRequest {
  churchId: string;
  eventId: string;
  personId?: string;
  guestInfo?: { firstName: string; lastName: string; email: string; phone?: string };
  members?: RegisterMemberInput[];
  selections?: RegisterSelectionInput[];
  couponCode?: string;
  formSubmissionId?: string;
  provider?: string;
  gatewayId?: string;
  type?: string;
  token?: string;
  id?: string;
  customerId?: string;
  captchaPass?: string;
  paymentMethodId?: string;
  currency?: string;
  payLater?: boolean;
}

// Payment fields shared by POST /register and POST /:id/pay.
type ChargeRequestBody = Pick<RegisterRequest, "provider" | "gatewayId" | "type" | "token" | "id" | "customerId" | "paymentMethodId" | "currency">;

interface EditRegistrationBody {
  notes?: string;
  formSubmissionId?: string;
  members?: RegisterMemberInput[];
  selections?: RegisterSelectionInput[];
}

// Staff-keyed cash, check or other payment or refund; checkNumber is kept for checks only.
interface OfflinePaymentBody {
  amount?: number | string;
  method?: string;
  checkNumber?: string;
}

interface GatewayRefundBody {
  amount?: number | string;
}

type PaymentResult = { registration: Registration; payments: RegistrationPayment[] };

interface RegistrationChargeOutcome {
  ok: boolean;
  error?: string;
  requiresAction?: boolean;
  data?: ChargeResult["data"];
  transactionId?: string;
  provider?: string;
  gatewayId?: string;
  currency?: string;
}

// Registration as returned by GET /:id and GET /person/:personId, with its related records attached.
interface RegistrationDetail extends Registration {
  event?: Event & { currency?: string };
  selectionChoices?: RegistrationSelectionChoice[];
  payments?: RegistrationPayment[];
}

// The registration fee charge handed to GatewayService (a donation-style payment request with no funds).
interface RegistrationChargeData {
  amount: number;
  currency: string;
  type: string;
  id?: string;
  customerId?: string;
  paymentMethodId?: string;
  funds: { fundId?: string; amount?: number }[];
  person: { email?: string; name?: string };
  church: { churchURL?: string };
  // Tags the charge at the gateway so its webhook credits the registration instead of recording a gift.
  registration: RegistrationChargeTag;
  idempotencyKey: string;
}

// loadActiveWithUsage rows: the type/selection columns plus a computed usage count.
type WithUsage<T> = T & { used?: number | string };

@controller("/content/registrations")
export class RegistrationController extends ContentBaseController {

  @httpPost("/register")
  public async register(req: express.Request<{}, {}, RegisterRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const data = req.body;
      // authz-exempt: anonymous guest checkout — the public wizard runs logged out and posts churchId directly
      const churchId = data.churchId;

      const event = await this.repos.event.load(churchId, data.eventId);
      if (!event) return this.json({ error: "Event not found" }, 404);
      if (!event.registrationEnabled) return this.json({ error: "Registration is not enabled for this event" }, 400);

      const now = new Date();
      if (event.registrationOpenDate && new Date(event.registrationOpenDate) > now) return this.json({ error: "Registration has not opened yet" }, 400);
      if (event.registrationCloseDate && new Date(event.registrationCloseDate) < now) return this.json({ error: "Registration has closed" }, 400);

      const au = this.authUser();
      // Anyone can register a login or a church, so someone signed in elsewhere gets the same checks as a guest.
      const isGuest = !au?.id || au.churchId !== churchId;
      if (isGuest) {
        const allowed = await AnonymousRateLimiter.consume([
          AnonymousRateLimiter.ipBucket(req, "registration", 30),
          AnonymousRateLimiter.keyBucket("registration", data.guestInfo?.email, 5)
        ]);
        if (!allowed) return this.json({ error: "Too many registration attempts. Please try again later." }, 429);
      }
      // Staff with Registrations Edit may add any person in their church (Add Attendee); they're never charged here.
      const staffAdd = !data.guestInfo && !!data.personId && data.personId !== au?.personId && !!au?.churchId && au.churchId === churchId && au.checkAccess(Permissions.registrations.edit);
      let personId = staffAdd || (au?.personId && data.personId === au.personId) ? data.personId : null;
      const redact = <T extends Registration>(r: T): T => (au?.personId && au.churchId === churchId ? r : { ...r, personId: undefined, householdId: undefined });
      let householdId: string = null;
      let email: string = null;
      let name = "";
      if (data.guestInfo) {
        const guest = await getMembershipModuleGateway().getOrCreateGuestPerson(churchId, data.guestInfo);
        personId = guest.personId;
        householdId = guest.householdId;
        email = guest.email;
        name = `${data.guestInfo.firstName} ${data.guestInfo.lastName}`.trim();
      } else if (personId) {
        const person = await getMembershipModuleGateway().loadPerson(churchId, personId);
        if (person) {
          householdId = person.householdId;
          email = person.email;
        } else if (staffAdd) return this.json({ error: "Person not found" }, 404);
      }

      if (personId) {
        const existingRegs = await this.repos.registration.loadForEvent(churchId, data.eventId);
        const duplicate = existingRegs.find((r: Registration) => r.personId === personId && r.status !== "cancelled");
        if (duplicate) return this.json({ error: "Already registered for this event" }, 409);
      }

      // Validate attendee types + selection choices belong to this event
      const types = await this.repos.registrationType.loadForEvent(churchId, data.eventId);
      const activeTypes = types.filter((t: RegistrationType) => t.active !== false);
      const typeMap = new Map(activeTypes.map((t: RegistrationType) => [t.id, t]));
      // A guest's email may match an existing person; never let an anonymous caller link that person's household.
      const requestedMembers = data.guestInfo && !(au?.personId && au.churchId === churchId) ? (data.members || []).map((m) => ({ ...m, personId: undefined as string })) : (data.members || []);
      const members = staffAdd ? requestedMembers : await this.limitMemberPeople(churchId, personId, requestedMembers);
      for (const m of members) {
        if (m.registrationTypeId && !typeMap.has(m.registrationTypeId)) return this.json({ error: "Invalid attendee type" }, 400);
      }
      if (RegistrationPricingHelper.membersMissingPaidType(activeTypes, members)) return this.json({ error: "Attendee type required" }, 400);
      if (!data.guestInfo) {
        const alreadyRegistered = await this.repos.registration.loadRegisteredPersonIds(churchId, data.eventId, this.linkedPersonIds(members, personId));
        if (alreadyRegistered.length > 0) return this.json({ error: "Already registered for this event", status: "already-registered", personIds: alreadyRegistered }, 409);
      }

      const selections = await this.repos.registrationSelection.loadForEvent(churchId, data.eventId);
      const activeSelections = selections.filter((s: RegistrationSelection) => s.active !== false);
      const selMap = new Map(activeSelections.map((s: RegistrationSelection) => [s.id, s]));
      const choices = data.selections || [];
      for (const c of choices) {
        if (!selMap.has(c.selectionId)) return this.json({ error: "Invalid selection" }, 400);
        if (!RegistrationPricingHelper.isValidQuantity(c.quantity)) return this.json({ error: "Invalid quantity" }, 400);
      }

      // Server-authoritative pricing — client only sends ids/quantities
      let total = RegistrationPricingHelper.computeTotal(activeTypes, activeSelections, members, choices);

      let couponId: string = null;
      let coupon: RegistrationCoupon = null;
      if (data.couponCode) {
        coupon = await this.repos.registrationCoupon.loadByCode(churchId, data.eventId, data.couponCode);
        const uses = coupon?.id ? await this.repos.registration.countActiveForCoupon(churchId, coupon.id) : 0;
        const validation = RegistrationPricingHelper.validateCoupon(coupon, members.length, uses, now);
        if (!validation.valid) return this.json({ error: "Coupon not valid", reason: validation.reason }, 400);
        total = RegistrationPricingHelper.applyDiscount(total, coupon);
        couponId = coupon.id;
      }

      // Staff adds and churches with no online giving already skip the charge; otherwise a member may
      // skip it only when the event allows paying later.
      const takesPayment = total > 0 && !staffAdd && await this.hasGateway(churchId);
      if (takesPayment && data.payLater && !event.allowPayLater) return this.json({ error: "Pay later is not available for this event" }, 400);

      const registration: Registration = {
        churchId,
        eventId: data.eventId,
        personId,
        householdId,
        status: total > 0 ? "pending" : "confirmed",
        registeredDate: new Date(),
        formSubmissionId: data.formSubmissionId,
        totalAmount: total,
        amountPaid: 0,
        couponId
      };

      // One transaction: the attendee rows make up the count the next sign-up is checked against.
      const memberResult = await withChurchTransaction(async () => {
        const inserted = await this.repos.registration.atomicInsertWithCapacityCheck(registration, event.capacity ?? null, registrationPeople(personId, members));
        return inserted ? await this.insertMembers(churchId, registration.id, members, typeMap, false) : null;
      });
      if (!memberResult) {
        if (event.waitlistEnabled) {
          registration.status = "waitlisted";
          await this.repos.registration.save(registration);
          await this.insertMembers(churchId, registration.id, members, typeMap, true);
          try {
            const church = await getMembershipModuleGateway().loadChurch(churchId);
            await RegistrationHelper.sendConfirmationEmail(email, church?.name || "Church", event, registration, members, church?.timeZone);
          } catch (e) { console.error("Failed to send waitlist email", e); }
          return redact({ ...registration, members, status: "waitlisted" });
        }
        return this.json({ error: "Event is at capacity", status: "full" }, 409);
      }

      if (coupon?.maxUses != null && Number(await this.repos.registration.countActiveForCoupon(churchId, coupon.id)) > Number(coupon.maxUses)) {
        await this.deleteCascade(churchId, registration.id);
        return this.json({ error: "Coupon not valid", reason: "max-uses" }, 400);
      }

      if (!memberResult.ok) {
        await this.deleteCascade(churchId, registration.id);
        return this.json({ error: "Attendee type is at capacity", status: "type-full", registrationTypeId: memberResult.fullTypeId }, 409);
      }

      // Per-selection choice inserts with atomic quantity guards
      const choiceResult = await this.insertChoices(churchId, registration.id, choices, selMap);
      if (!choiceResult.ok) {
        await this.deleteCascade(churchId, registration.id);
        return this.json({ error: "Selection is at capacity", status: "selection-full", selectionId: choiceResult.fullSelectionId }, 409);
      }

      // Charge when priced; free registrations are already confirmed. Staff adds, churches with no online
      // giving and pay-later signups stay pending with a balance due, paid later from /mobile/registrations
      // or in person. A type with a deposit charges only the deposit and leaves the rest as that balance.
      if (takesPayment && !data.payLater) {
        if (isGuest && !CaptchaPass.verify(req, churchId)) {
          await this.deleteCascade(churchId, registration.id);
          return this.json({ error: "Captcha verification required" }, 403);
        }
        const declines = this.declineBucket(req, isGuest ? null : au);
        if (await AnonymousRateLimiter.isFull(declines)) {
          await this.deleteCascade(churchId, registration.id);
          return this.json({ error: "Too many payment attempts. Please try again later." }, 429);
        }
        const dueNow = RegistrationPricingHelper.computeDueNow(activeTypes, activeSelections, members, choices, total);
        const charge = await this.processRegistrationCharge(churchId, dueNow, data, { personId, email, name }, { id: registration.id, kind: "signup" }, `registration-signup-${registration.id}`, au);
        if (!charge.ok) {
          await AnonymousRateLimiter.consume([declines]);
          await this.deleteCascade(churchId, registration.id);
          return this.json({ error: charge.error || "Payment failed" }, 400);
        }
        if (charge.requiresAction) return redact({ ...registration, members: memberResult.members, payment: charge.data });
        const credit = await this.creditCharge(churchId, registration.id, "signup", charge, dueNow, data.type);
        if (credit.result === "conflict") {
          await this.deleteCascade(churchId, registration.id);
          return this.json({ error: "This payment was already used for another registration" }, 409);
        }
        // Another request (the gateway's webhook) is recording this payment, or already did, and finishes the sign-up.
        if (credit.result !== "credited") return redact({ ...registration, ...this.paidFields(credit.registration), members: memberResult.members });
        Object.assign(registration, this.paidFields(credit.registration));
      }

      await RegistrationCreditHelper.completeSignup(this.repos, churchId, registration, { event, members: memberResult.members, email });

      return redact({ ...registration, members: memberResult.members });
    });
  }

  @httpGet("/types/event/:eventId")
  public async getTypesForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public wizard needs attendee types for the church's public event
      const churchId = req.query.churchId?.toString();
      if (!churchId) return this.json({ error: "churchId required" }, 400);
      const rows: WithUsage<RegistrationType>[] = await this.repos.registrationType.loadActiveWithUsage(churchId, eventId);
      return rows.map((r) => {
        const capacity = r.capacity == null ? null : Number(r.capacity);
        const used = Number(r.used) || 0;
        return { ...r, price: r.price == null ? null : Number(r.price), depositAmount: r.depositAmount == null ? null : Number(r.depositAmount), remainingCapacity: capacity == null ? null : Math.max(0, capacity - used) };
      });
    });
  }

  @httpPost("/types")
  public async saveType(req: express.Request<{}, {}, RegistrationType[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      if (!Array.isArray(req.body)) return this.json({ error: "Expected an array of registration types" }, 400);
      if (req.body.some((t) => !RegistrationPricingHelper.isValidDeposit(t))) return this.json({ error: "Deposit must be more than 0 and no more than the price" }, 400);
      const result: RegistrationType[] = [];
      for (const t of req.body) {
        t.churchId = au.churchId;
        result.push(await this.repos.registrationType.save(t));
      }
      return result;
    });
  }

  @httpDelete("/types/:id")
  public async deleteType(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      await this.repos.registrationType.delete(au.churchId, id);
      return this.json({});
    });
  }

  @httpGet("/selections/event/:eventId")
  public async getSelectionsForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public wizard needs selections for the church's public event
      const churchId = req.query.churchId?.toString();
      if (!churchId) return this.json({ error: "churchId required" }, 400);
      const rows: WithUsage<RegistrationSelection>[] = await this.repos.registrationSelection.loadActiveWithUsage(churchId, eventId);
      return rows.map((r) => {
        const capacity = r.capacity == null ? null : Number(r.capacity);
        const used = Number(r.used) || 0;
        return { ...r, price: r.price == null ? null : Number(r.price), remainingCapacity: capacity == null ? null : Math.max(0, capacity - used) };
      });
    });
  }

  @httpPost("/selections")
  public async saveSelection(req: express.Request<{}, {}, RegistrationSelection[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const result: RegistrationSelection[] = [];
      for (const s of req.body) {
        s.churchId = au.churchId;
        result.push(await this.repos.registrationSelection.save(s));
      }
      return result;
    });
  }

  @httpDelete("/selections/:id")
  public async deleteSelection(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      await this.repos.registrationSelection.delete(au.churchId, id);
      return this.json({});
    });
  }

  @httpPost("/coupons/validate")
  public async validateCoupon(req: express.Request<{}, {}, { churchId?: string; eventId: string; code: string; memberCount?: number }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public wizard validates a discount code before checkout
      const churchId = req.body.churchId;
      if (!churchId) return this.json({ error: "churchId required" }, 400);
      if (!(await AnonymousRateLimiter.consume([AnonymousRateLimiter.ipBucket(req, "coupon", 30)]))) return this.json({ error: "Too many attempts. Please try again later." }, 429);
      const coupon = await this.repos.registrationCoupon.loadByCode(churchId, req.body.eventId, req.body.code);
      const uses = coupon?.id ? await this.repos.registration.countActiveForCoupon(churchId, coupon.id) : 0;
      return RegistrationPricingHelper.validateCoupon(coupon, req.body.memberCount ?? 1, uses);
    });
  }

  @httpGet("/coupons/event/:eventId")
  public async getCouponsForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const coupons: (RegistrationCoupon & { uses?: number })[] = await this.repos.registrationCoupon.loadForEvent(au.churchId, eventId);
      for (const c of coupons) c.uses = await this.repos.registration.countActiveForCoupon(au.churchId, c.id);
      return coupons;
    });
  }

  @httpPost("/coupons")
  public async saveCoupon(req: express.Request<{}, {}, RegistrationCoupon[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const result: RegistrationCoupon[] = [];
      for (const c of req.body) {
        c.churchId = au.churchId;
        result.push(await this.repos.registrationCoupon.save(c));
      }
      return result;
    });
  }

  @httpDelete("/coupons/:id")
  public async deleteCoupon(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      await this.repos.registrationCoupon.delete(au.churchId, id);
      return this.json({});
    });
  }

  @httpGet("/payments/:registrationId")
  public async getPayments(@requestParam("registrationId") registrationId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const registration = await this.repos.registration.load(au.churchId, registrationId);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      if (registration.personId !== au.personId && !au.checkAccess(Permissions.registrations.view)) return this.json({}, 401);
      return await this.repos.registrationPayment.loadForRegistration(au.churchId, registrationId);
    });
  }

  @httpGet("/event/:eventId")
  public async getForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.view)) {
        // Leaders of the event's group read its registrations, like its RSVPs.
        const event = await this.repos.event.load(au.churchId, eventId);
        if (!event?.groupId || !au.leaderGroupIds?.includes(event.groupId)) return this.json({}, 401);
      }
      const registrations: Registration[] = await this.repos.registration.loadForEvent(au.churchId, eventId);
      const membersByRegistration = new Map<string, RegistrationMember[]>(registrations.map((reg): [string, RegistrationMember[]] => [reg.id, []]));
      for (const member of await this.repos.registrationMember.loadForEvent(au.churchId, eventId)) membersByRegistration.get(member.registrationId)?.push(member);
      for (const reg of registrations) reg.members = membersByRegistration.get(reg.id);
      return registrations;
    });
  }

  @httpGet("/event/:eventId/count")
  public async getCountForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public count for the public event's church
      const churchId = req.query.churchId?.toString();
      if (!churchId) return this.json({ error: "churchId required" }, 400);
      const count = await this.repos.registration.countActiveForEvent(churchId, eventId);
      return { count };
    });
  }

  // Which of the caller's household members are already on an active registration for the event.
  @httpGet("/event/:eventId/household")
  public async getHouseholdRegisteredForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.personId) return { personIds: [] as string[] };
      const household = await getMembershipModuleGateway().loadHouseholdPeople(au.churchId, [au.personId]);
      const householdIds = [...new Set([au.personId, ...household.map((p) => p.id)])];
      const personIds = await this.repos.registration.loadRegisteredPersonIds(au.churchId, eventId, householdIds);
      return { personIds };
    });
  }

  // Emails each active registrant on the event who still owes money their total, paid, balance and the
  // My Registrations pay link. Waitlisted registrations can't be paid yet, so they're skipped with cancelled ones.
  @httpPost("/event/:eventId/balance-reminders")
  public async sendBalanceReminders(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const event = await this.repos.event.load(au.churchId, eventId);
      if (!event) return this.json({ error: "Event not found" }, 404);

      const registrations: Registration[] = await this.repos.registration.loadForEvent(au.churchId, eventId);
      const owing = registrations.filter((r) => (r.status === "pending" || r.status === "confirmed") && r.personId && RegistrationPaymentHelper.balanceDue(r) > 0);
      if (owing.length === 0) return { sent: 0 };

      const church = await getMembershipModuleGateway().loadChurch(au.churchId);
      const payUrl = this.payUrl(church);
      const currency = await ChurchCurrencyHelper.load(au.churchId);
      const money = (n: number) => CurrencyHelper.formatCurrencyWithLocale(n, currency);
      let sent = 0;
      for (const reg of owing) {
        try {
          const person = await getMembershipModuleGateway().loadPerson(au.churchId, reg.personId);
          if (!person?.email) continue;
          const total = RegistrationPricingHelper.num(reg.totalAmount);
          const paid = RegistrationPricingHelper.num(reg.amountPaid);
          await RegistrationHelper.sendBalanceReminderEmail(person.email, church?.name || "Church", event, { total: money(total), paid: money(paid), balance: money(RegistrationPaymentHelper.balanceDue(reg)) }, payUrl, church?.timeZone);
          sent++;
        } catch (e) {
          console.error("Failed to send balance reminder email", e);
        }
      }
      return { sent };
    });
  }

  @httpGet("/person/:personId")
  public async getForPerson(@requestParam("personId") personId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (au.personId !== personId && !au.checkAccess(Permissions.registrations.view)) return this.json({}, 401);
      const registrations: RegistrationDetail[] = await this.repos.registration.loadForPerson(au.churchId, personId);
      const currency = registrations.length > 0 ? await ChurchCurrencyHelper.load(au.churchId) : undefined;
      for (const reg of registrations) {
        const event = await this.repos.event.load(au.churchId, reg.eventId);
        reg.event = event && { ...event, currency };
        reg.members = await this.repos.registrationMember.loadForRegistration(au.churchId, reg.id);
      }
      return registrations;
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const registration: RegistrationDetail = await this.repos.registration.load(au.churchId, id);
      if (registration) {
        if (registration.personId !== au.personId && !au.checkAccess(Permissions.registrations.view)) return this.json({}, 401);
        registration.members = await this.repos.registrationMember.loadForRegistration(au.churchId, id);
        registration.selectionChoices = await this.repos.registrationSelectionChoice.loadForRegistration(au.churchId, id);
        registration.payments = await this.repos.registrationPayment.loadForRegistration(au.churchId, id);
        registration.event = await this.repos.event.load(au.churchId, registration.eventId);
      }
      return registration;
    });
  }

  @httpPut("/:id")
  public async edit(@requestParam("id") id: string, req: express.Request<{}, {}, EditRegistrationBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      const isSelf = registration.personId === au.personId;
      if (!isSelf && !au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);

      const body = req.body || {};
      if (body.notes !== undefined) registration.notes = body.notes;
      if (body.formSubmissionId !== undefined) registration.formSubmissionId = body.formSubmissionId;

      const types = await this.repos.registrationType.loadForEvent(au.churchId, registration.eventId);
      const activeTypes = types.filter((t: RegistrationType) => t.active !== false);
      const typeMap = new Map(activeTypes.map((t: RegistrationType) => [t.id, t]));
      const selections = await this.repos.registrationSelection.loadForEvent(au.churchId, registration.eventId);
      const activeSelections = selections.filter((s: RegistrationSelection) => s.active !== false);
      const selMap = new Map(activeSelections.map((s: RegistrationSelection) => [s.id, s]));

      const members: RegisterMemberInput[] = Array.isArray(body.members)
        ? (au.checkAccess(Permissions.registrations.edit) ? body.members : await this.limitMemberPeople(au.churchId, registration.personId, body.members))
        : null;
      const choices: RegisterSelectionInput[] = Array.isArray(body.selections) ? body.selections : null;
      if (members) for (const m of members) if (m.registrationTypeId && !typeMap.has(m.registrationTypeId)) return this.json({ error: "Invalid attendee type" }, 400);
      if (members && !au.checkAccess(Permissions.registrations.edit) && RegistrationPricingHelper.membersMissingPaidType(activeTypes, members)) return this.json({ error: "Attendee type required" }, 400);
      if (choices) {
        for (const c of choices) {
          if (!selMap.has(c.selectionId)) return this.json({ error: "Invalid selection" }, 400);
          if (!RegistrationPricingHelper.isValidQuantity(c.quantity)) return this.json({ error: "Invalid quantity" }, 400);
        }
      }
      if (members) {
        const alreadyRegistered = await this.repos.registration.loadRegisteredPersonIds(au.churchId, registration.eventId, this.linkedPersonIds(members), id);
        if (alreadyRegistered.length > 0) return this.json({ error: "Already registered for this event", status: "already-registered", personIds: alreadyRegistered }, 409);
      }

      const oldMembers = members ? await this.repos.registrationMember.loadForRegistration(au.churchId, id) : [];
      const oldChoices = choices ? await this.repos.registrationSelectionChoice.loadForRegistration(au.churchId, id) : [];
      const restore = async () => {
        if (members) {
          await this.repos.registrationMember.deleteForRegistration(au.churchId, id);
          for (const m of oldMembers) await this.repos.registrationMember.atomicInsertWithTypeCapacity(m, null);
        }
        if (choices) {
          await this.repos.registrationSelectionChoice.deleteForRegistration(au.churchId, id);
          for (const c of oldChoices) await this.repos.registrationSelectionChoice.atomicInsertWithCapacityCheck(c, null);
        }
      };

      const event = members ? await this.repos.event.load(au.churchId, registration.eventId) : null;
      // One transaction, so no one can take the places between removing the old rows and saving the new ones.
      const full = await withChurchTransaction(async () => {
        // Replace members (with atomic per-type capacity re-check on new type assignments)
        if (members) {
          await this.repos.registrationMember.deleteForRegistration(au.churchId, id);
          const memberResult = await this.insertMembers(au.churchId, id, members, typeMap, false);
          if (!memberResult.ok) {
            await restore();
            return this.json({ error: "Attendee type is at capacity", status: "type-full", registrationTypeId: memberResult.fullTypeId }, 409);
          }
          // Adding people needs room at the event. An event already over capacity still allows edits that add no one.
          if (event?.capacity != null && ["pending", "confirmed"].includes(registration.status)
            && registrationPeople(registration.personId, members) > registrationPeople(registration.personId, oldMembers)
            && await this.repos.registration.countActiveForEvent(au.churchId, registration.eventId) > event.capacity) {
            await restore();
            return this.json({ error: "Event is at capacity", status: "full" }, 409);
          }
        }

        // Replace selection choices (with atomic per-selection quantity re-check)
        if (choices) {
          await this.repos.registrationSelectionChoice.deleteForRegistration(au.churchId, id);
          const choiceResult = await this.insertChoices(au.churchId, id, choices, selMap);
          if (!choiceResult.ok) {
            await restore();
            return this.json({ error: "Selection is at capacity", status: "selection-full", selectionId: choiceResult.fullSelectionId }, 409);
          }
        }
        return null;
      });
      if (full) return full;

      // Recompute totalAmount from the current members/choices; do NOT auto-charge or refund.
      // A changed total surfaces as balance-due in admin (overpayment is handled by staff).
      // Notes or answers alone keep the price the registrant signed up at.
      if (members || choices) {
        const currentMembers = members || await this.repos.registrationMember.loadForRegistration(au.churchId, id);
        const currentChoices = choices || await this.repos.registrationSelectionChoice.loadForRegistration(au.churchId, id);
        let total = RegistrationPricingHelper.computeTotal(activeTypes, activeSelections, currentMembers, currentChoices);
        if (registration.couponId) {
          const coupon = await this.repos.registrationCoupon.load(au.churchId, registration.couponId);
          if (coupon?.minMembers == null || currentMembers.length >= coupon.minMembers) total = RegistrationPricingHelper.applyDiscount(total, coupon);
        }
        registration.totalAmount = total;
      }
      await this.repos.registration.save(registration);
      if (members && ["pending", "confirmed"].includes(registration.status)) {
        await this.fillFromWaitlist(au.churchId, registration.eventId, event, registrationPeople(registration.personId, oldMembers) - registrationPeople(registration.personId, members));
      }

      registration.members = await this.repos.registrationMember.loadForRegistration(au.churchId, id);
      return registration;
    });
  }

  @httpPost("/:id/pay")
  public async pay(@requestParam("id") id: string, req: express.Request<{}, {}, ChargeRequestBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      const isSelf = registration.personId === au.personId;
      if (!isSelf && !au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const refused = this.payRefusal(registration);
      if (refused) return refused;
      const declines = au.checkAccess(Permissions.registrations.edit) ? null : this.declineBucket(req, au);
      if (await AnonymousRateLimiter.isFull(declines)) return this.json({ error: "Too many payment attempts. Please try again later." }, 429);

      let email: string = null;
      if (registration.personId) {
        const person = await getMembershipModuleGateway().loadPerson(au.churchId, registration.personId);
        email = person?.email;
      }

      const hold = await this.repos.registrationPayment.reserveCharge(au.churchId, id, new Date(Date.now() - RegistrationCreditHelper.STALE_MS));
      if (!hold) return this.json({ error: "Another payment on this registration is in progress" }, 409);
      try {
        // Read again under the hold: a payment that just finished has changed the balance.
        const current = await this.repos.registration.load(au.churchId, id);
        const refusedNow = this.payRefusal(current);
        if (refusedNow) return refusedNow;
        const balance = RegistrationPaymentHelper.balanceDue(current);

        const charge = await this.processRegistrationCharge(au.churchId, balance, req.body, { personId: current.personId, email, name: "" }, { id, kind: "balance" }, `registration-balance-${id}-${hold.key}`, au);
        if (!charge.ok) {
          await AnonymousRateLimiter.consume([declines]);
          return this.json({ error: charge.error || "Payment failed" }, 400);
        }
        if (charge.requiresAction) return { ...current, payment: charge.data };

        const credit = await this.creditCharge(au.churchId, id, "balance", charge, balance, req.body?.type);
        if (credit.result === "conflict") return this.json({ error: "This payment was already used for another registration" }, 409);
        return { ...current, ...this.paidFields(credit.registration) };
      } finally {
        await this.repos.registrationPayment.delete(au.churchId, hold.id);
      }
    });
  }

  // Card-testing brake: failed charges per hour. A member is counted by login, since a whole congregation can share one address.
  private declineBucket(req: express.Request, member: AuthenticatedUser | null) {
    return member?.id
      ? AnonymousRateLimiter.keyBucket("registration-decline", member.id, 15)
      : AnonymousRateLimiter.ipBucket(req, "registration-decline", 15);
  }

  private payRefusal(registration: Registration | null | undefined) {
    if (!registration) return this.json({ error: "Registration not found" }, 404);
    if (registration.status === "waitlisted" || registration.status === "cancelled") return this.json({ error: `Registration is ${registration.status}` }, 409);
    if (RegistrationPaymentHelper.balanceDue(registration) <= 0) return this.json({ error: "No balance due" }, 400);
    return null;
  }

  @httpPost("/:id/payments")
  public async recordOfflinePayment(@requestParam("id") id: string, req: express.Request<{}, {}, OfflinePaymentBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      if (registration.status === "cancelled" || registration.status === "waitlisted") return this.json({ error: `Registration is ${registration.status}` }, 409);

      const amount = RegistrationPaymentHelper.parseAmount(req.body?.amount);
      if (amount === null) return this.json({ error: "Amount must be greater than zero" }, 400);
      const method = RegistrationPaymentHelper.parseOfflineMethod(req.body?.method);
      if (!method) return this.json({ error: "Method must be cash, check or other" }, 400);
      // Overpayment is never recorded; an edited total that drops below what was paid is settled with a refund.
      if (amount > RegistrationPaymentHelper.balanceDue(registration)) return this.json({ error: "Amount is more than the balance due" }, 400);

      const payment: RegistrationPayment = {
        churchId: au.churchId,
        registrationId: id,
        transactionId: RegistrationPaymentHelper.checkReference(method, req.body?.checkNumber),
        method,
        amount,
        kind: "payment",
        status: "succeeded",
        personId: registration.personId || null
      };
      const payments = await this.repos.registrationPayment.loadForRegistration(au.churchId, id);
      if (RegistrationPaymentHelper.hasRecentDuplicate(payments, payment)) return this.json({ error: "This payment was just recorded" }, 409);

      const newPaid = RegistrationPricingHelper.round(RegistrationPricingHelper.num(registration.amountPaid) + amount);
      return this.applyLedgerRow(au.churchId, registration, payment, { amountPaid: newPaid, status: RegistrationPaymentHelper.statusAfterPayment(registration, newPaid) });
    });
  }

  @httpPost("/:id/refunds")
  public async recordOfflineRefund(@requestParam("id") id: string, req: express.Request<{}, {}, OfflinePaymentBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);

      const amount = RegistrationPaymentHelper.parseAmount(req.body?.amount);
      if (amount === null) return this.json({ error: "Amount must be greater than zero" }, 400);
      const method = RegistrationPaymentHelper.parseOfflineMethod(req.body?.method);
      if (!method) return this.json({ error: "Method must be cash, check or other" }, 400);
      if (amount > RegistrationPricingHelper.num(registration.amountPaid)) return this.json({ error: "Amount is more than has been paid" }, 400);

      const refund: RegistrationPayment = {
        churchId: au.churchId,
        registrationId: id,
        transactionId: RegistrationPaymentHelper.checkReference(method, req.body?.checkNumber),
        method,
        amount,
        kind: "refund",
        status: "succeeded",
        personId: registration.personId || null
      };
      const payments = await this.repos.registrationPayment.loadForRegistration(au.churchId, id);
      if (RegistrationPaymentHelper.hasRecentDuplicate(payments, refund)) return this.json({ error: "This refund was just recorded" }, 409);

      // A refund gives money back; it never changes the registration's status.
      const newPaid = RegistrationPricingHelper.round(RegistrationPricingHelper.num(registration.amountPaid) - amount);
      return this.applyLedgerRow(au.churchId, registration, refund, { amountPaid: newPaid, status: registration.status });
    });
  }

  @httpPost("/payments/:paymentId/refund")
  public async refundGatewayPayment(@requestParam("paymentId") paymentId: string, req: express.Request<{}, {}, GatewayRefundBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const payment = await this.repos.registrationPayment.load(au.churchId, paymentId);
      if (!payment) return this.json({ error: "Payment not found" }, 404);
      if (!RegistrationPaymentHelper.isGatewayPayment(payment)) return this.json({ error: "Only online payments can be refunded through the gateway" }, 400);
      const registration = await this.repos.registration.load(au.churchId, payment.registrationId);
      if (!registration) return this.json({ error: "Registration not found" }, 404);

      const payments = await this.repos.registrationPayment.loadForRegistration(au.churchId, registration.id);
      const refundable = RegistrationPaymentHelper.refundableForPayment(payment, payments, registration.amountPaid);
      const amount = RegistrationPaymentHelper.parseAmount(req.body?.amount);
      if (amount === null) return this.json({ error: "Amount must be greater than zero" }, 400);
      if (amount > refundable) return this.json({ error: "Amount is more than is left to refund on this payment" }, 400);

      const gateway = await this.loadRefundGateway(au.churchId, payment.provider);
      if (!gateway) return this.json({ error: "This payment's gateway does not support refunds" }, 400);

      const refund: RegistrationPayment = {
        churchId: au.churchId,
        registrationId: registration.id,
        provider: payment.provider,
        transactionId: payment.transactionId,
        method: payment.method,
        amount,
        currency: payment.currency,
        personId: registration.personId || null
      };
      const reserved = await this.repos.registrationPayment.reservePendingRefund(refund, RegistrationPricingHelper.num(payment.amount), new Date(Date.now() - RegistrationPaymentHelper.PENDING_REFUND_BLOCK_MS));
      if (!reserved) return this.json({ error: "Another refund on this registration is in progress, or the amount is no longer available" }, 409);

      let result: { success: boolean; refundId?: string; error?: string };
      try {
        result = await GatewayService.refundDonation(gateway, payment.transactionId, { amount, currency: payment.currency || gateway.currency, idempotencyKey: `registration-refund-${refund.id}` });
      } catch (e) {
        result = { success: false, error: (e as { message?: string } | undefined)?.message };
      }
      if (!result?.success) {
        await this.repos.registrationPayment.delete(au.churchId, refund.id);
        return this.json({ error: result?.error || "Refund failed" }, 400);
      }

      refund.status = "succeeded";
      await this.repos.registrationPayment.save(refund);
      // The money has moved, so the paid total must follow even if another write raced this one.
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = attempt === 0 ? registration : await this.repos.registration.load(au.churchId, registration.id);
        if (!current) break;
        const newPaid = Math.max(0, RegistrationPricingHelper.round(RegistrationPricingHelper.num(current.amountPaid) - amount));
        if (await this.repos.registration.updatePaidIfUnchanged(au.churchId, current.id, current, { amountPaid: newPaid, status: current.status })) {
          return this.paymentResult(au.churchId, { ...current, amountPaid: newPaid });
        }
      }
      console.error(`Registration refund ${refund.id} succeeded at the gateway but amountPaid on ${registration.id} could not be updated`);
      return this.json({ error: "The refund went through, but the paid total could not be updated. Reload and check the payments." }, 500);
    });
  }

  @httpPost("/:id/promote")
  public async promote(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      const event = await this.repos.event.load(au.churchId, registration.eventId);
      const promoted = await this.repos.registration.promoteFromWaitlist(au.churchId, registration.eventId, event?.capacity ?? null, id);
      if (promoted) await this.notifyPromotion(au.churchId, promoted, event);
      return promoted || this.json({ error: "No spot available to promote" }, 409);
    });
  }

  @httpPost("/:id/cancel")
  public async cancel(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      const isStaff = au.checkAccess(Permissions.registrations.edit);
      if (registration.personId !== au.personId && !isStaff) return this.json({}, 401);
      if (registration.status === "cancelled") return this.json({ error: "Already cancelled" }, 400);
      const event = await this.repos.event.load(au.churchId, registration.eventId);
      if (!isStaff && event?.allowSelfCancel === false) return this.json({ error: "This event does not allow cancelling online. Please contact the church." }, 403);

      registration.status = "cancelled";
      registration.cancelledDate = new Date();
      const updated = await this.repos.registration.save(registration);
      // Same shape as registration.created, fired only on the transition (an already-cancelled registration returned above).
      await WebhookDispatcher.emit(au.churchId, "registration.cancelled", { ...updated, members: await this.repos.registrationMember.loadForRegistration(au.churchId, id) });

      try {
        const person = registration.personId ? await getMembershipModuleGateway().loadPerson(au.churchId, registration.personId) : null;
        if (person?.email) {
          const church = await getMembershipModuleGateway().loadChurch(au.churchId);
          await RegistrationHelper.sendCancellationEmail(person.email, church?.name || "Church", event);
        }
      } catch (e) {
        console.error("Failed to send cancellation email", e);
      }

      await this.fillFromWaitlist(au.churchId, registration.eventId, event, await this.repos.registration.countPeople(au.churchId, id));

      return updated;
    });
  }

  @httpPost("/:id/restore")
  public async restore(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const registration = await this.repos.registration.load(au.churchId, id);
      if (!registration) return this.json({ error: "Registration not found" }, 404);
      if (registration.status !== "cancelled") return this.json({ error: "Registration is not cancelled" }, 400);

      // Neither the registrant nor anyone on it may have signed up again on another registration since.
      const members = await this.repos.registrationMember.loadForRegistration(au.churchId, id);
      const alreadyRegistered = await this.repos.registration.loadRegisteredPersonIds(au.churchId, registration.eventId, this.linkedPersonIds(members, registration.personId), id);
      if (alreadyRegistered.length > 0) return this.json({ error: "Already registered for this event", code: "already-registered", personIds: alreadyRegistered }, 409);

      const event = await this.repos.event.load(au.churchId, registration.eventId);
      const balance = RegistrationPricingHelper.num(registration.totalAmount) - RegistrationPricingHelper.num(registration.amountPaid);
      const status = balance > 0 ? "pending" : "confirmed";
      const restored = await this.repos.registration.restoreWithCapacityCheck(au.churchId, id, registration.eventId, status, event?.capacity ?? null);
      if (!restored) return this.json({ error: "Event is at capacity", code: "event-full" }, 409);

      const undo = async () => {
        registration.status = "cancelled";
        await this.repos.registration.save(registration);
      };

      // The members count toward type capacity again now that the registration is active.
      const types = await this.repos.registrationType.loadForEvent(au.churchId, registration.eventId);
      for (const typeId of new Set(members.map((m: RegistrationMember) => m.registrationTypeId).filter(Boolean))) {
        const type = types.find((t: RegistrationType) => t.id === typeId);
        if (type?.capacity == null) continue;
        if (Number(await this.repos.registrationMember.countActiveForType(au.churchId, typeId)) > Number(type.capacity)) {
          await undo();
          return this.json({ error: "Attendee type is at capacity", code: "type-full", registrationTypeId: typeId }, 409);
        }
      }

      if (registration.couponId) {
        const coupon = await this.repos.registrationCoupon.load(au.churchId, registration.couponId);
        if (coupon?.maxUses != null && Number(await this.repos.registration.countActiveForCoupon(au.churchId, coupon.id)) > Number(coupon.maxUses)) {
          await undo();
          return this.json({ error: "Discount code has no uses left", code: "coupon-max-uses" }, 409);
        }
      }

      registration.status = status;
      registration.cancelledDate = null;
      registration.members = members;
      return registration;
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.registrations.edit)) return this.json({}, 401);
      const registration = await this.repos.registration.load(au.churchId, id);
      if (registration) {
        // Deleting would erase the payment records; staff cancel a paid registration instead.
        const payments = await this.repos.registrationPayment.loadForRegistration(au.churchId, id);
        if (payments.length > 0) return this.json({ error: "This registration has payments. Cancel it instead of deleting it.", code: "registration-has-payments" }, 409);
      }
      const people = registration ? await this.repos.registration.countPeople(au.churchId, id) : 0;
      await this.deleteCascade(au.churchId, id);
      if (registration) {
        const event = await this.repos.event.load(au.churchId, registration.eventId);
        await this.fillFromWaitlist(au.churchId, registration.eventId, event, people);
      }
      return this.json({});
    });
  }

  // A family leaving can make room for several waiting sign-ups. Stops once as many people have come in as left.
  private async fillFromWaitlist(churchId: string, eventId: string, event: Event, freed: number): Promise<void> {
    while (freed > 0) {
      const promoted = await this.repos.registration.promoteFromWaitlist(churchId, eventId, event?.capacity ?? null);
      if (!promoted) return;
      freed -= await this.repos.registration.countPeople(churchId, promoted.id);
      await this.notifyPromotion(churchId, promoted, event);
    }
  }

  private linkedPersonIds(members: { personId?: string }[], registrantPersonId?: string): string[] {
    return [...new Set([registrantPersonId, ...members.map((m) => m.personId)].filter((id): id is string => !!id))];
  }

  // Attendees may only be linked to people in the registrant's household.
  private async limitMemberPeople(churchId: string, registrantPersonId: string, members: RegisterMemberInput[]): Promise<RegisterMemberInput[]> {
    if (!members.some((m) => m.personId)) return members;
    const household = registrantPersonId ? await getMembershipModuleGateway().loadHouseholdPeople(churchId, [registrantPersonId]) : [];
    const allowed = new Set(household.map((p) => p.id));
    return members.map((m) => (m.personId && !allowed.has(m.personId) ? { ...m, personId: undefined } : m));
  }

  private async insertMembers(churchId: string, registrationId: string, members: RegisterMemberInput[], typeMap: Map<string, RegistrationType>, waitlisted: boolean): Promise<{ ok: boolean; members: RegistrationMember[]; fullTypeId?: string }> {
    const saved: RegistrationMember[] = [];
    for (const m of members) {
      const member: RegistrationMember = { churchId, registrationId, personId: m.personId || null, firstName: m.firstName, lastName: m.lastName, registrationTypeId: m.registrationTypeId || null };
      const type = m.registrationTypeId ? typeMap.get(m.registrationTypeId) : undefined;
      const capacity = waitlisted ? null : (type?.capacity ?? null);
      const ok = await this.repos.registrationMember.atomicInsertWithTypeCapacity(member, capacity);
      if (!ok) return { ok: false, members: saved, fullTypeId: m.registrationTypeId };
      saved.push(member);
    }
    return { ok: true, members: saved };
  }

  private async insertChoices(churchId: string, registrationId: string, choices: RegisterSelectionInput[], selMap: Map<string, RegistrationSelection>): Promise<{ ok: boolean; fullSelectionId?: string }> {
    for (const c of choices) {
      const selection = selMap.get(c.selectionId);
      const capacity = selection?.capacity ?? null;
      const ok = await this.repos.registrationSelectionChoice.atomicInsertWithCapacityCheck({ churchId, registrationId, selectionId: c.selectionId, registrationMemberId: c.registrationMemberId || null, quantity: c.quantity ?? 1 }, capacity);
      if (!ok) return { ok: false, fullSelectionId: c.selectionId };
    }
    return { ok: true };
  }

  private async deleteCascade(churchId: string, registrationId: string): Promise<void> {
    await this.repos.registrationSelectionChoice.deleteForRegistration(churchId, registrationId);
    await this.repos.registrationPayment.deleteForRegistration(churchId, registrationId);
    await this.repos.registrationMember.deleteForRegistration(churchId, registrationId);
    await this.repos.registration.delete(churchId, registrationId);
  }

  private async hasGateway(churchId: string): Promise<boolean> {
    const givingRepos = await RepoManager.getRepos<{ gateway: { loadAll(churchId: string): Promise<unknown> } }>("giving");
    const gateways = await givingRepos.gateway.loadAll(churchId);
    return Array.isArray(gateways) && gateways.length > 0;
  }

  private async processRegistrationCharge(
    churchId: string,
    amount: number,
    body: ChargeRequestBody,
    person: { personId?: string; email?: string; name?: string },
    registration: RegistrationChargeTag,
    idempotencyKey: string,
    au: AuthenticatedUser | null
  ): Promise<RegistrationChargeOutcome> {
    if (!body.provider && !body.gatewayId) return { ok: false, error: "Either provider or gatewayId is required" };
    let gateway;
    // content may not import the giving module's Repos (module-boundaries/no-cross-module-import), so take the type from GatewayService.
    const givingRepos = await RepoManager.getRepos<Parameters<typeof GatewayService.prepareCharge>[2]>("giving");
    try {
      gateway = await GatewayService.getGatewayForChurch(churchId, { provider: body.provider, gatewayId: body.gatewayId }, givingRepos.gateway);
    } catch (e) {
      return { ok: false, error: (e as { message?: string } | undefined)?.message || "Gateway not found" };
    }
    if (!gateway) return { ok: false, error: "Gateway not found" };

    const chargeData: RegistrationChargeData = {
      amount,
      // Prices are in the church's currency; the client has no say in it.
      currency: (gateway.currency || await ChurchCurrencyHelper.load(churchId)).toLowerCase(),
      type: body.type || "card",
      id: body.token || body.id,
      customerId: body.customerId,
      paymentMethodId: body.paymentMethodId,
      funds: [],
      person: { email: person.email, name: person.name },
      church: { churchURL: Environment.b1AdminRoot },
      registration,
      idempotencyKey
    };
    const payer = au?.id && au.churchId === churchId ? au : null;
    let chargeResult: ChargeResult;
    try {
      const canEditDonations = !!payer?.checkAccess(Permissions.donations.edit);
      if (!(await GatewayService.allowsPaymentMethod(gateway, chargeData, payer || {}, canEditDonations, givingRepos))) return { ok: false, error: "Payment method not found" };
      // Provider-specific request prep (e.g. saved-method id shaping).
      await GatewayService.prepareCharge(gateway, chargeData, givingRepos);
      chargeResult = await GatewayService.processCharge(gateway, chargeData);
    } catch (e) {
      return { ok: false, error: (e as { message?: string } | undefined)?.message || "Payment processing failed" };
    }
    if (!chargeResult?.success) return { ok: false, error: chargeResult?.data?.error || chargeResult?.error || "Payment failed" };
    if (chargeResult.data?.status === "requires_action") return { ok: true, requiresAction: true, data: chargeResult.data };
    return { ok: true, data: chargeResult.data, transactionId: chargeResult.transactionId, provider: gateway.provider, gatewayId: gateway.id, currency: chargeData.currency };
  }

  private async creditCharge(churchId: string, registrationId: string, kind: RegistrationChargeTag["kind"], charge: RegistrationChargeOutcome, amount: number, method: string) {
    return RegistrationCreditHelper.credit(this.repos, churchId, {
      registrationId,
      kind,
      // The ledger is keyed on the transaction, so a gateway that names none still needs a value of its own.
      transactionId: charge.transactionId || charge.data?.id || `none-${registrationId}-${Date.now()}`,
      amount,
      currency: charge.currency,
      method,
      provider: charge.provider,
      gatewayId: charge.gatewayId
    });
  }

  private paidFields(registration: Registration | undefined): Partial<Registration> {
    return registration ? { amountPaid: RegistrationPricingHelper.num(registration.amountPaid), status: registration.status } : {};
  }

  // The member site's My Registrations page, where a registrant pays a balance.
  private payUrl(church: { subDomain?: string } | null): string | undefined {
    return church?.subDomain ? AppUrlHelper.b1AppUrl(church.subDomain) + "/mobile/registrations" : undefined;
  }

  // Writes the ledger row, then moves amountPaid/status only if nobody changed them since they were read;
  // if they did, the row is removed again so the ledger and the paid total never disagree.
  private async applyLedgerRow(churchId: string, registration: Registration, row: RegistrationPayment, next: Pick<Registration, "amountPaid" | "status">): Promise<unknown> {
    await this.repos.registrationPayment.save(row);
    const updated = await this.repos.registration.updatePaidIfUnchanged(churchId, registration.id, registration, next);
    if (!updated) {
      await this.repos.registrationPayment.delete(churchId, row.id);
      return this.json({ error: "This registration changed while saving. Reload and try again." }, 409);
    }
    return this.paymentResult(churchId, { ...registration, ...next });
  }

  private async paymentResult(churchId: string, registration: Registration): Promise<PaymentResult> {
    return { registration, payments: await this.repos.registrationPayment.loadForRegistration(churchId, registration.id) };
  }

  private async loadRefundGateway(churchId: string, provider: string) {
    const givingRepos = await RepoManager.getRepos<Parameters<typeof GatewayService.prepareCharge>[2]>("giving");
    const gateways = await givingRepos.gateway.loadAll(churchId);
    return (gateways || []).find((g) => (g.provider || "").toLowerCase() === (provider || "").toLowerCase() && GatewayService.supportsRefund(g)) || null;
  }

  private async notifyPromotion(churchId: string, promoted: Registration, event: Event): Promise<void> {
    try {
      if (!promoted.personId) return;
      const person = await getMembershipModuleGateway().loadPerson(churchId, promoted.personId);
      if (!person?.email) return;
      const church = await getMembershipModuleGateway().loadChurch(churchId);
      const priced = RegistrationPricingHelper.num(promoted.totalAmount) - RegistrationPricingHelper.num(promoted.amountPaid) > 0;
      const payUrl = priced ? this.payUrl(church) : undefined;
      await RegistrationHelper.sendWaitlistAvailabilityEmail(person.email, church?.name || "Church", event, payUrl);
    } catch (e) {
      console.error("Failed to send waitlist promotion email", e);
    }
  }
}
