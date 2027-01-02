import { controller, httpPost, httpGet } from "inversify-express-utils";
import express from "express";
import { GivingBaseController } from "./GivingBaseController.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { GatewayService } from "../../../shared/helpers/GatewayService.js";
import { Donation, FundDonation, DonationBatch, Subscription, SubscriptionFund, Gateway, Customer, Fund } from "../models/index.js";
import { ReceiptFund } from "../helpers/ReceiptHelper.js";
import { ChargeRequest, DonationFundInput, DonationInterval, GatewayError, GatewayPaymentData, MembershipLookupRepos, MembershipSettingRow, MobilePaymentStart, SubscribeRequest } from "./types.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { DunningHelper } from "../helpers/DunningHelper.js";
import { MissingGiftHelper } from "../helpers/MissingGiftHelper.js";
import { ReceiptHelper } from "../helpers/ReceiptHelper.js";
import { DonationRequestGuard } from "../helpers/DonationRequestGuard.js";
import { PawaPayGatewayProvider } from "../../../shared/helpers/gateways/PawaPayGatewayProvider.js";
import { DonationRateLimiter } from "../helpers/DonationRateLimiter.js";
import { paymentOutcomeUnknown } from "../../../shared/helpers/paymentOutcomeUnknown.js";
import { CaptchaPass } from "../../../shared/helpers/CaptchaPass.js";
import { isDuplicateKeyError } from "../repositories/EventLogRepo.js";
import { getContentModuleGateway } from "../../../shared/modules/index.js";
import { ChurchDateHelper } from "../../../shared/helpers/ChurchDateHelper.js";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";
import type { GatewayRegistrationPayment, GatewayWebhookData, ReplayEvent, StripeEventObject } from "../../../shared/helpers/gateways/index.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import Axios from "axios";

const TOO_MANY = "Too many requests. Please try again later.";
const CAPTCHA_REQUIRED = "Captcha verification required";
const UNCERTAIN = "We could not confirm whether this gift went through. Please check your email or bank account before trying again. To start over, reload the page.";
const RECURRING_CANCELED = "We could not finish setting up your recurring gift, so it was canceled and nothing more will be charged. Your first payment may have gone through. Please check your email or bank account before trying again. To start over, reload the page.";

@controller("/giving/donate")
export class DonateController extends GivingBaseController {

  /**
   * Get available payment gateways for a church
   */
  @httpGet("/gateways/:churchId")
  public async getGateways(req: express.Request<{ churchId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public donation widget keyed by the public churchId in the URL
      const churchId = req.params.churchId;
      if (!churchId) return this.json({ error: "Missing churchId" }, 400);

      const gateways: Gateway[] = await this.repos.gateway.loadAll(churchId);

      const publicGateways = gateways.map(gateway => GivingBaseController.toPublicGateway(gateway));

      return { gateways: publicGateways };
    });
  }

  @httpPost("/client-token")
  public async clientToken(req: express.Request<{}, {}, { churchId?: string; provider?: string; gatewayId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      try {
        // authz-exempt: public donate flow; cross-checked against au.churchId with a 403 on mismatch
        const churchId = req.body.churchId || au.churchId;
        if (!churchId) return this.json({ error: "Missing churchId" }, 400);
        if (au.churchId && au.churchId !== churchId) return this.json({ error: "Forbidden" }, 403);

        const gateway = await this.getGateway(churchId, req.body.provider, req.body.gatewayId);
        if (!gateway) return this.json({ error: "Gateway not found" }, 404);

        try {
          const clientToken = await GatewayService.generateClientToken(gateway);
          return { clientToken, provider: gateway.provider };
        } catch (e) {
          console.error("Client token error", e);
          return this.json({ error: "Failed to generate client token" }, 502);
        }
      } catch (e) {
        console.error(e);
        return this.json({ error: "Unexpected error" }, 500);
      }
    });
  }

  @httpPost("/create-order")
  public async createOrder(
    req: express.Request<{}, {}, {
      churchId?: string;
      provider?: string;
      gatewayId?: string;
      amount?: number;
      currency?: string;
      funds?: DonationFundInput[];
      notes?: string;
      description?: string
    }>,
    res: express.Response
  ): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      try {
        // authz-exempt: public donate flow; cross-checked against au.churchId with a 403 on mismatch
        const churchId = req.body.churchId || au.churchId;
        const amount = Number(req.body.amount);
        const requestedCurrency = (req.body.currency || "USD").toUpperCase();
        if (!churchId) return this.json({ error: "Missing churchId" }, 400);
        if (au.churchId && au.churchId !== churchId) return this.json({ error: "Forbidden" }, 403);
        if (!amount || amount <= 0 || !/^[A-Z]{3}$/.test(requestedCurrency)) return this.json({ error: "Invalid amount or currency" }, 400);
        const isGuest = DonationRequestGuard.isGuest(au);
        if (!(await DonationRateLimiter.allow(req, churchId, isGuest ? undefined : au))) return this.json({ error: TOO_MANY }, 429);
        if (isGuest && !CaptchaPass.verify(req, churchId)) return this.json({ error: CAPTCHA_REQUIRED }, 403);

        const gateway = await this.getGateway(churchId, req.body.provider, req.body.gatewayId);
        if (!gateway) return this.json({ error: "Gateway not found" }, 404);

        const capabilities = GatewayService.getProviderCapabilities(gateway);
        if (!capabilities?.supportsOrders) {
          return this.json({ error: `${gateway.provider} does not support order-based checkout` }, 400);
        }

        const funds = Array.isArray(req.body.funds) ? req.body.funds : [];
        // Only a registration has no funds, and its price is in the gateway's currency whatever the client says.
        const currency = funds.length > 0 && req.body.currency ? requestedCurrency : (gateway.currency || requestedCurrency).toUpperCase();
        // PayPal custom_id limited (~127 chars); keep compact.
        let customId = "";
        try {
          const minimalFunds = funds.map((f) => ({ id: f.id, amount: f.amount }));
          const encoded = JSON.stringify(minimalFunds);
          customId = encoded.length <= 120 ? encoded : ""; // avoid exceeding limit
        } catch {
          customId = "";
        }

        try {
          const order = await GatewayService.createOrder(gateway, {
            amount,
            currency,
            description: req.body.description || "Donation",
            customId: customId || undefined
          });
          return { id: order.id, status: order.status, provider: gateway.provider };
        } catch (e) {
          console.error("Create order error", e);
          return this.json({ error: "Failed to create order" }, 502);
        }
      } catch (e) {
        console.error(e);
        return this.json({ error: "Unexpected error" }, 500);
      }
    });
  }

  // The networks donors can pay with on the church's mobile money gateway.
  @httpGet("/mobile-money/networks/:churchId")
  public async mobileNetworks(req: express.Request<{ churchId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public donation widget keyed by the public churchId in the URL
      const gateway = await this.getMobileGateway(req.params.churchId, req.query.gatewayId?.toString());
      if (!gateway) return this.json({ error: "Gateway not found" }, 404);
      try {
        return { networks: await GatewayService.listMobileNetworks(gateway), currency: gateway.currency };
      } catch (e) {
        console.error(`Could not load mobile money networks for church ${gateway.churchId}:`, (e as Error)?.message);
        return this.json({ error: "Mobile money is not available right now. Please try again later." }, 502);
      }
    });
  }

  // Sends the payment prompt to the donor's phone. The form then asks for its status until it ends, and reports it to /charge.
  @httpPost("/mobile-money/start")
  public async startMobilePayment(req: express.Request<{}, {}, MobilePaymentStart>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { id, network, phone, code, purpose, funds, person, notes, anonymous, returnUrl, gatewayId } = req.body;
      // authz-exempt: public donate flow; cross-checked against au.churchId with a 403 on mismatch
      const churchId = req.body.churchId || au.churchId;
      const amount = Number(req.body.amount);
      if (!churchId) return this.json({ error: "Missing churchId" }, 400);
      if (au.churchId && au.churchId !== churchId) return this.json({ error: "Forbidden" }, 403);
      if (!PawaPayGatewayProvider.isDepositId(id) || typeof network !== "string" || typeof phone !== "string") return this.json({ error: "Invalid payment" }, 400);
      if (!Number.isFinite(amount) || amount <= 0) return this.json({ error: "Invalid amount" }, 400);
      const isRegistration = purpose === "registration";
      const fundError = isRegistration ? null : DonationRequestGuard.validateFunds(amount, funds) || await this.validateFundIds(churchId, funds!);
      if (fundError) return this.json({ error: fundError }, 400);
      const isGuest = DonationRequestGuard.isGuest(au);
      if (!(await DonationRateLimiter.allow(req, churchId, isGuest ? undefined : au))) return this.json({ error: TOO_MANY }, 429);
      if (isGuest && !CaptchaPass.verify(req, churchId)) return this.json({ error: CAPTCHA_REQUIRED }, 403);

      const gateway = await this.getMobileGateway(churchId, gatewayId);
      if (!gateway) return this.json({ error: "Gateway not found" }, 404);
      const canEdit = !isGuest && au.checkAccess(Permissions.donations.edit);
      const church = await (await RepoManager.getRepos<MembershipLookupRepos>("membership")).church.loadById(churchId).catch((): null => null);
      try {
        return await GatewayService.startMobilePayment(gateway, {
          id,
          network,
          phone,
          amount,
          code: typeof code === "string" ? code : undefined,
          message: church?.name,
          returnUrl: typeof returnUrl === "string" && /^https?:\/\//i.test(returnUrl) ? returnUrl : undefined,
          intent: {
            purpose: isRegistration ? "registration" : "gift",
            personId: anonymous || isRegistration ? undefined : DonationRequestGuard.resolvePersonId(person?.id, isGuest ? {} : au, canEdit) || undefined,
            funds: isRegistration ? undefined : funds!.map((f) => ({ id: f.id, amount: Number(f.amount) })),
            notes: typeof notes === "string" ? notes.slice(0, 1000) : undefined,
            anonymous: !!anonymous,
            started: new Date().toISOString()
          }
        }, this.repos);
      } catch (e) {
        console.error(`Could not start a mobile money payment for church ${churchId}:`, (e as Error)?.message);
        return this.json({ error: "The payment could not be started. Please try again." }, 502);
      }
    });
  }

  @httpGet("/mobile-money/status/:churchId/:id")
  public async mobilePaymentStatus(req: express.Request<{ churchId: string; id: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public donate flow; the random payment id is known only to the donor's form
      const { churchId, id } = req.params;
      if (!PawaPayGatewayProvider.isDepositId(id)) return this.json({ error: "Invalid payment" }, 400);
      const gateway = await this.getMobileGateway(churchId, req.query.gatewayId?.toString());
      if (!gateway) return this.json({ error: "Gateway not found" }, 404);
      try {
        const result = await GatewayService.getMobilePayment(gateway, id, this.repos);
        if (result.status !== "complete") return result;
        // Approving on the phone can outlast the pass a guest got before paying; paying proves as much, for a while.
        const intent = await this.repos.eventLog.loadMobilePayment(churchId, id);
        const recent = !!intent && Date.now() - new Date(intent.started).getTime() < 60 * 60 * 1000;
        return recent ? { ...result, pass: CaptchaPass.create(churchId) } : result;
      } catch (e) {
        // No answer is not a failed payment, so the form asks again.
        console.error(`Could not check mobile money payment ${id} for church ${churchId}:`, (e as Error)?.message);
        return { status: "pending" };
      }
    });
  }

  private async getMobileGateway(churchId: string, gatewayId?: string): Promise<Gateway | null> {
    return GatewayService.getGatewayForChurch(churchId, { gatewayId, requiredCapability: "supportsMobileMoney" }, this.repos.gateway).catch((): null => null);
  }

  @httpPost("/log")
  public async log(req: express.Request<{}, {}, { donation: Donation; fundData: { id: string; amount: number } }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.edit)) return this.json({}, 401);
      const { donation, fundData } = req.body;
      donation.churchId = au.churchId;
      return this.logDonation(donation, [fundData]);
    });
  }

  @httpPost("/webhook/:provider")
  public async webhook(req: express.Request<{ provider: string }, {}, unknown>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: provider webhook; churchId from query, request authenticated by gateway signature
      const churchId = req.query.churchId?.toString();
      if (!churchId) return this.json({ error: "Missing churchId parameter" }, 400);

      const gateways: Gateway[] = await this.repos.gateway.loadAll(churchId);
      if (!gateways.length) return this.json({ error: "No gateway configured" }, 401);

      const provider = req.params.provider?.toLowerCase();
      const gateway = gateways.find(g => g.provider.toLowerCase() === provider);

      if (!gateway) {
        return this.json({ error: `No ${provider} gateway configured` }, 404);
      }

      const capabilities = GatewayService.getProviderFromGateway(gateway).capabilities;
      if (!capabilities.supportsWebhooks) return this.json({ error: "Webhooks not supported" }, 401);

      try {
        const proto = (req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
        const notificationUrl = `${proto}://${req.hostname}/giving/donate/webhook/${provider}?churchId=${churchId}`;
        const webhookResult = await GatewayService.verifyWebhook(gateway, req.headers, req.body, { notificationUrl });

        if (!webhookResult.success) {
          console.error(`${provider} webhook verification failed for church ${churchId}`, { churchId, provider, gatewayId: gateway.id });
          return this.json({ error: `Invalid ${provider} webhook signature` }, 401);
        }

        if (!webhookResult.shouldProcess) {
          return this.json({}, 200);
        }

        // The event is logged only after its work is done, so a delivery that failed or died part way is done again.
        // Deliveries running side by side are kept apart by the ids of the rows they write (DonationRepo.saveOnce).
        if (await this.repos.eventLog.loadByProviderId(churchId, webhookResult.eventId!)) return this.json({}, 200);

        const { eventData } = webhookResult;
        const classification = GatewayService.classifyWebhookEvent(gateway, webhookResult.eventType!);
        let notify: (() => Promise<unknown>) | null = null;
        if (classification.action === "donation") {
          const failed = await this.processDonationEvent(gateway, churchId, eventData, classification.status || "complete", classification.pendingOnly);
          if (failed) notify = () => DunningHelper.notify(churchId, failed, 0, this.repos);
        } else if (classification.action === "cancel-subscription") {
          const subscription = await this.repos.subscription.load(churchId, eventData.id);
          await this.repos.subscription.delete(churchId, eventData.id);
          // Stripe sets this when it gives up after failed retries; donor- or admin-initiated cancels stay silent.
          if (subscription && eventData.cancellation_details?.reason === "payment_failed") {
            notify = () => DunningHelper.notifyCanceled(churchId, subscription, this.repos);
          }
        }

        try {
          await GatewayService.logEvent(gateway, churchId, req.body, eventData, this.repos);
        } catch (error) {
          // A concurrent delivery of the same event finished first; it sends the emails.
          if (isDuplicateKeyError(error)) return this.json({}, 200);
          throw error;
        }

        if (notify) await notify().catch((e: unknown) => console.error(`Webhook email failed for church ${churchId}:`, e));
      } catch (error) {
        console.error(`Webhook processing failed for ${provider}:`, error);
        return this.json({ error: "Webhook processing failed" }, 500);
      }

      return this.json({}, 200);
    });
  }

  // Applies a payment event to the church's records; running it again changes nothing. Returns a newly failed gift whose donor must be told.
  private async processDonationEvent(gateway: Gateway, churchId: string, eventData: GatewayWebhookData, status: "pending" | "complete" | "failed" | "refunded", pendingOnly = false): Promise<Donation | null> {
    const registrationPayment = GatewayService.getRegistrationPayment(gateway, eventData);
    if (registrationPayment) {
      if (status === "complete") await this.creditRegistration(gateway, churchId, registrationPayment);
      return null;
    }

    // Some providers put the transaction ID at reference_number or transaction.id, not at
    // the top-level id. Check every candidate so the idempotency match is reliable even if
    // the webhook surfaces the id under a different field than the /charge response stored.
    const candidateIds = [
      eventData?.id,
      eventData?.payment_intent,
      // A PaymentIntent event must also find a gift already stored under its charge id.
      eventData?.latest_charge?.id ?? eventData?.latest_charge,
      eventData?.charge,
      // A recurring gift is stored under its invoice; its refund names the charge.
      eventData?.invoice,
      eventData?.reference_number,
      eventData?.transaction?.id
    ].map((v) => (v == null ? "" : String(v))).filter((v) => v !== "");

    // The gift may already be here: recorded by /donate/charge, by an earlier event for the same
    // payment (ACH pending, then settled), or by an attempt at this event that did not finish.
    let existingDonation: Donation | null = null;
    let transactionId: string | undefined = candidateIds[0];
    for (const cid of candidateIds) {
      const found = await this.repos.donation.loadByTransactionId(churchId, cid);
      if (found) { existingDonation = found; transactionId = cid; break; }
    }

    if (pendingOnly) {
      if (!existingDonation) return null;
      // A repeated delivery still reports the gift, in case the first died before telling the donor; DunningHelper tells them once.
      const failed = await this.repos.donation.failPending(churchId, transactionId!);
      return failed || existingDonation.status === "failed" ? existingDonation : null;
    }

    if (existingDonation) {
      const current = existingDonation.status || "complete";
      if (status === "refunded") {
        const refund = GatewayService.getRefund(gateway, eventData);
        if (refund) await this.repos.donation.applyRefund(churchId, existingDonation.id!, refund);
        else await this.repos.donation.updateStatus(churchId, transactionId!, "refunded");
        return null;
      }
      // An event delivered late must not undo what came after it.
      if (current === "refunded" || (status === "failed" && current === "complete")) return null;
      // An attempt that died after the gift but before its funds left it unallocated; saving again adds them.
      // A Stripe charge is saved under its PaymentIntent id, not its own.
      const savesSameGift = transactionId === candidateIds[0] || ((eventData as StripeEventObject)?.object === "charge" && transactionId === eventData.payment_intent);
      if (savesSameGift && (await this.repos.fundDonation.loadByDonationId(churchId, existingDonation.id!)).length === 0) {
        await GatewayService.logDonation(gateway, churchId, eventData, this.repos, status);
      }
      if (status !== "pending") await GatewayService.updateDonationStatus(gateway, churchId, transactionId!, status, this.repos);
    } else if (status !== "refunded") {
      // Registration charges made before they were tagged are only known by the payment already on the registration.
      if (await getContentModuleGateway().hasRegistrationPayment(churchId, candidateIds)) return null;
      // A retry sale carries the retried gift's id as its order id; its webhook can beat the retry's own update.
      const orderId = status === "complete" ? eventData?.order_id : undefined;
      const retried = orderId ? await this.repos.donation.load(churchId, String(orderId)) : null;
      if (retried && transactionId && (retried.status === "failed" || retried.status === "pending")) {
        await this.repos.donation.completeRetry(churchId, retried.id!, transactionId);
      } else {
        // A refund for a transaction we never recorded has nothing to update; never create a row for it.
        await GatewayService.logDonation(gateway, churchId, eventData, this.repos, status);
      }
    }

    return status === "failed" && transactionId ? await this.repos.donation.loadByTransactionId(churchId, transactionId) : null;
  }

  // The money is for an event registration: credit it there (once), never as a gift.
  private async creditRegistration(gateway: Gateway, churchId: string, payment: GatewayRegistrationPayment): Promise<void> {
    if (!payment.registrationId) {
      console.warn(`${gateway.provider} registration payment ${payment.transactionId} for church ${churchId} names no registration; checkout records it.`);
      return;
    }
    const outcome = await getContentModuleGateway().creditRegistrationPayment(churchId, {
      registrationId: payment.registrationId,
      kind: payment.kind || "balance",
      transactionId: payment.transactionId,
      amount: payment.amount,
      currency: payment.currency || gateway.currency,
      method: payment.method || "card",
      provider: gateway.provider,
      gatewayId: gateway.id
    });
    // Checkout is recording the same payment right now. Fail so the gateway delivers again, in case checkout does not finish.
    if (outcome === "busy") throw new Error(`Registration payment ${payment.transactionId} is still being recorded`);
    if (outcome === "missing" || outcome === "conflict") {
      console.error(`${gateway.provider} payment ${payment.transactionId} for church ${churchId} could not be credited to registration ${payment.registrationId}: ${outcome}`);
    }
  }

  @httpPost("/retry/:donationId")
  public async retry(req: express.Request<{ donationId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.edit)) return this.json({ error: "Unauthorized" }, 401);

      const donation = await this.repos.donation.load(au.churchId, req.params.donationId);
      if (!donation) return this.json({ error: "Donation not found" }, 404);
      if (donation.status !== "failed") return this.json({ error: "Only failed donations can be retried" }, 400);
      if (!donation.transactionId) return this.json({ error: "This donation has no gateway transaction to retry" }, 400);

      const gateways: Gateway[] = await this.repos.gateway.loadAll(au.churchId);
      const gateway = gateways.find((g) => GatewayService.supportsRetry(g));
      if (!gateway) return this.json({ error: "This gateway does not support retrying failed payments" }, 400);

      // The lock: only the request that moves the row failed -> pending may charge. A second click finds it pending.
      const claimed = await this.repos.donation.claimRetry(au.churchId, donation.id!);
      if (!claimed) return this.json({ error: "This gift is already being retried" }, 400);

      let result: { success: boolean; error?: string; transactionId?: string };
      try {
        result = await GatewayService.retryFailedPayment(gateway, donation, this.repos);
      } catch (err) {
        console.error("Retry failed:", err);
        result = { success: false, error: (err as Error)?.message || "Retry failed" };
      }
      if (!result.success) {
        await this.repos.donation.releaseRetry(au.churchId, donation.id!);
        return this.json({ error: result.error || "Retry failed" }, 400);
      }

      if (result.transactionId) {
        // A new charge (Kingdom Funding): the row takes its id so the sale's webhook finds this gift instead of adding one.
        const completed = await this.repos.donation.completeRetry(au.churchId, donation.id!, result.transactionId);
        if (!completed) {
          // The sale's webhook may have completed the row first; never charge again from here.
          const current = await this.repos.donation.load(au.churchId, donation.id!);
          if (current?.status !== "complete") return this.json({ error: "The retry charged but the gift could not be updated" }, 500);
        }
      } else {
        // The gateway's invoice.paid webhook also promotes this row; updating here keeps the UI honest.
        await this.repos.donation.updateStatus(au.churchId, donation.transactionId, "complete");
      }
      return { success: true };
    });
  }

  @httpPost("/refund/:donationId")
  public async refund(req: express.Request<{ donationId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.edit)) return this.json({ error: "Unauthorized" }, 401);

      const donation = (await this.repos.donation.load(au.churchId, req.params.donationId)) as Donation | null;
      if (!donation) return this.json({ error: "Donation not found" }, 404);
      if ((donation.status || "complete") !== "complete") return this.json({ error: "Only completed donations can be refunded" }, 400);
      if (!donation.transactionId) return this.json({ error: "This donation has no gateway transaction to refund" }, 400);

      const gateways: Gateway[] = await this.repos.gateway.loadAll(au.churchId);
      const refundable = gateways.filter((g) => GatewayService.supportsRefund(g));
      // A church can have PawaPay beside a card gateway; only PawaPay's payment ids are UUIDs.
      const isMobileMoney = PawaPayGatewayProvider.isDepositId(donation.transactionId);
      const gateway = refundable.find((g) => (g.provider?.toLowerCase() === "pawapay") === isMobileMoney) ?? refundable[0];
      if (!gateway) return this.json({ error: "This gateway does not support refunds" }, 400);

      // Refunds whatever is left of the gift. A partial refund is made in the gateway and arrives through its webhook.
      const result = await GatewayService.refundDonation(gateway, donation.transactionId);
      if (!result.success) return this.json({ error: result.error || "Refund failed" }, 400);

      // Still being sent back: the gift is marked when the gateway confirms it, so a refund that fails is not shown as done.
      if (result.pending) return { success: true, pending: true, refundId: result.refundId };

      // The gateway's charge.refunded webhook also flips this row; updating here keeps the UI honest.
      await this.repos.donation.updateStatus(au.churchId, donation.transactionId, "refunded");
      return { success: true, refundId: result.refundId };
    });
  }

  @httpPost("/replay-stripe-events")
  public async replayStripeEvents(
    req: express.Request<{}, {}, { startDate: string; endDate: string; dryRun?: boolean }>,
    res: express.Response
  ): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.edit)) return this.json({ error: "Unauthorized" }, 401);

      const { startDate, endDate, dryRun = true } = req.body;
      if (!startDate || !endDate) {
        return this.json({ error: "startDate and endDate are required" }, 400);
      }

      const startTimestamp = Math.floor(new Date(startDate).getTime() / 1000);
      const endTimestamp = Math.floor(new Date(endDate).getTime() / 1000);

      if (isNaN(startTimestamp) || isNaN(endTimestamp)) {
        return this.json({ error: "Invalid date format" }, 400);
      }

      // Whichever gateway can list its past transactions (Stripe, Kingdom Funding). Route name kept for B1Admin.
      const gateways: Gateway[] = await this.repos.gateway.loadAll(au.churchId);
      const gateway = gateways.find((g) => GatewayService.supportsReplayEvents(g));
      if (!gateway) {
        return this.json({ error: "No gateway that supports importing missing gifts is configured" }, 404);
      }

      try {
        const events = await GatewayService.listReplayEvents(gateway, startTimestamp, endTimestamp);

        const results: {
          eventId: string;
          type: string;
          amount: number;
          created: Date;
          customer: string;
          status: "new" | "already_imported" | "imported" | "skipped" | "error";
          error?: string;
        }[] = [];
        const listed = new Set<string>();
        const replayIds = (event: ReplayEvent): string[] => {
          const obj = event.raw?.data?.object || {};
          return [...new Set([event.id, obj.id, obj.payment_intent, obj.invoice, obj.latest_charge].filter((v): v is string => typeof v === "string" && !!v))];
        };
        const recorded = await this.repos.donation.loadRecordedTransactionIds(au.churchId, events.filter((e) => !e.skipReason).flatMap(replayIds));

        for (const event of events) {
          const base = { eventId: event.id, type: event.type, amount: event.amount, created: event.created, customer: event.customerId };

          // Skip subscription events (they're handled separately)
          if (event.skipReason) {
            results.push({ ...base, status: "skipped", error: event.skipReason });
            continue;
          }

          // ACH settles days after the donation date, so the amount/date match below misses it; the transaction ids don't.
          const txnIds = replayIds(event);
          if (txnIds.some((id) => recorded.has(id))) {
            results.push({ ...base, status: "already_imported", error: "Matched existing donation by transaction id" });
            continue;
          }

          const source: GatewayWebhookData = event.raw?.data?.object || event.eventData || {};
          if (GatewayService.getRegistrationPayment(gateway, source) || await getContentModuleGateway().hasRegistrationPayment(au.churchId, txnIds)) {
            results.push({ ...base, status: "skipped", error: "Event registration payment" });
            continue;
          }

          // Secondary check: look for matching donation by amount, date, and person
          const customerData: Customer | null = event.customerId ? await this.repos.customer.load(au.churchId, event.customerId) : null;
          const personId = customerData?.personId || null;
          // An event on file without its gift was received but never recorded, so on its own it does not count as imported.
          const existingEvent = await this.repos.eventLog.loadByProviderId(au.churchId, event.id);
          if (await this.findReplayedGift(au.churchId, event, txnIds, personId, !!existingEvent)) {
            results.push({ ...base, status: "already_imported", error: "Matched existing donation by amount/date/person" });
            continue;
          }

          // A gift can be listed as both its charge and its PaymentIntent.
          if (txnIds.some((id) => listed.has(id))) {
            results.push({ ...base, status: "skipped", error: "Same payment as another event in this list" });
            continue;
          }
          txnIds.forEach((id) => listed.add(id));

          if (dryRun) {
            results.push({ ...base, status: "new" });
          } else {
            try {
              await GatewayService.importReplayEvent(gateway, au.churchId, event, this.repos);
              results.push({ ...base, status: "imported" });
            } catch (err) {
              results.push({ ...base, status: "error", error: (err as GatewayError).message || "Unknown error" });
            }
          }
        }

        const summary = {
          total: results.length,
          new: results.filter((r) => r.status === "new").length,
          alreadyImported: results.filter((r) => r.status === "already_imported").length,
          imported: results.filter((r) => r.status === "imported").length,
          skipped: results.filter((r) => r.status === "skipped").length,
          errors: results.filter((r) => r.status === "error").length
        };

        return { dryRun, summary, results };
      } catch (err) {
        // The gateway refused the lookup (bad key, missing permission): show its words, not a server error.
        if ((err as { statusCode?: number }).statusCode === 400) {
          console.warn("Gateway refused the import missing gifts lookup:", (err as Error).message);
          return this.json({ error: (err as Error).message }, 400);
        }
        console.error("Error replaying gateway events:", err);
        return this.json({ error: (err as GatewayError).message || "Failed to fetch gateway transactions" }, 500);
      }
    });
  }

  // A gift that looks like the replayed payment but was not saved under any of its ids. Gifts were dated by the server's
  // (UTC) day before they were dated by the church's own, so both days count.
  private async findReplayedGift(churchId: string, event: ReplayEvent, txnIds: string[], personId: string | null, eventReceived: boolean): Promise<boolean> {
    const dates = [await ChurchDateHelper.toChurchDate(churchId, event.created), DateHelper.toMysqlDateOnly(event.created)!];
    const family = (id: string) => (id.includes("_") ? id.split("_")[0] : "");
    const families = new Set(txnIds.map(family));
    const gifts = await this.repos.donation.loadByAmountAndDates(churchId, event.amount, dates);
    return gifts.some((gift) => {
      // The same kind of id with another value is another payment.
      if (gift.transactionId && families.has(family(gift.transactionId))) return false;
      // An event received back when gifts carried no transaction id was recorded, even if staff moved the gift to another person since.
      return (gift.personId || null) === personId || (eventReceived && !gift.transactionId);
    });
  }

  // authz-exempt: self-service — donor charges their own supplied payment token, scoped to au.churchId (body churchId only a fallback)
  @httpPost("/charge")
  public async charge(req: express.Request<{}, {}, ChargeRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const donationData = req.body;
      const churchId = au.churchId || donationData.churchId;

      // Validate required parameters
      if (!donationData.provider && !donationData.gatewayId) {
        return this.json({ error: "Either provider or gatewayId is required" }, 400);
      }

      const gateway = await this.getGateway(churchId, donationData.provider, donationData.gatewayId);
      if (!gateway) return this.json({ error: "Gateway not found" }, 404);

      // Only checkout for an event registration may mark a charge as one.
      delete donationData.registration;
      // Only a retry of a failed gift sends an order id, and that never comes through here.
      delete donationData.orderId;

      const isGuest = DonationRequestGuard.isGuest(au);
      const donor = isGuest ? {} : au;
      const canEdit = !isGuest && au.checkAccess(Permissions.donations.edit);
      // Anonymous is enforced here, not on the client: the email is kept for the receipt, everything identifying is dropped.
      if (donationData.anonymous) donationData.person = { id: "", email: donationData.person?.email || "", name: "" };
      else if (donationData.person) donationData.person.id = DonationRequestGuard.resolvePersonId(donationData.person.id, donor, canEdit);
      const fundError = DonationRequestGuard.validateFunds(donationData.amount, donationData.funds) || await this.validateFundIds(churchId, donationData.funds);
      if (fundError) return this.json({ error: fundError }, 400);
      if (isGuest && !DonationRequestGuard.stripGuestSavedMethod(donationData, gateway.provider)) return this.json({ error: "Saved payment methods require login" }, 401);
      if (!canEdit && !(await DonationRateLimiter.allow(req, churchId, isGuest ? undefined : au))) return this.json({ error: TOO_MANY }, 429);
      if (isGuest && !CaptchaPass.verify(req, churchId)) return this.json({ error: CAPTCHA_REQUIRED }, 403);
      delete donationData.captchaPass;
      if (!(await this.savedMethodAllowed(donationData, gateway, donor, canEdit))) return this.json({ error: "Payment method not found" }, 403);

      const rawCurrency: string = donationData?.currency || gateway?.currency || "USD";
      const normalizedCurrency = rawCurrency.toLowerCase();
      donationData.currency = normalizedCurrency;

      const attempt = await this.startAttempt(churchId, gateway, donationData, donationData.idempotencyKey);
      if (attempt.response) return attempt.response;
      donationData.idempotencyKey = attempt.gatewayKey;
      let charging = false;

      try {
        // Provider-specific request prep (e.g. charge-time vaulting, saved-method id shaping).
        await GatewayService.prepareCharge(gateway, donationData, this.repos);

        charging = true;
        const chargeResult = await GatewayService.processCharge(gateway, donationData);

        if (!chargeResult.success) {
          if (chargeResult.outcomeUnknown) return this.uncertain();
          await this.clearAttempt(churchId, attempt.key);
          if (!canEdit && !chargeResult.needsVerification) await DonationRateLimiter.recordDecline(req, isGuest ? undefined : au);
          return this.json({ error: chargeResult.data?.error || chargeResult.error || "Charge processing failed" }, 400);
        }

        // A bank's extra check leaves the payment unfinished, so a lost answer may be asked for again.
        let repeated = false;
        if (chargeResult.data?.status === "requires_action") await this.clearAttempt(churchId, attempt.key);
        else repeated = !(await this.finishAttempt(churchId, attempt.key, chargeResult.transactionId, chargeResult.data?.status));

        // Providers without a webhook confirmation flow log the donation immediately.
        let awaitsGift = !GatewayService.logsDonationsImmediately(gateway) && chargeResult.data?.status !== "requires_action";
        if (GatewayService.logsDonationsImmediately(gateway) && !chargeResult.data?.alreadyRecorded) {
          try {
            const logData = {
              ...chargeResult.data,
              amount: donationData.amount,
              funds: donationData.funds,
              person: donationData.person,
              notes: donationData.notes,
              anonymous: donationData.anonymous
            };
            await GatewayService.logDonation(gateway, churchId, logData, this.repos, "complete");
            // Last, because some webhooks share this event's id: logged without the gift, it would stop them from recording it.
            await GatewayService.logEvent(gateway, churchId, chargeResult.data, chargeResult.data, this.repos);
          } catch (logErr) {
            const err = logErr as Error | null;
            console.error("Charge: Failed to log donation:", err?.message || logErr, err?.stack);
            awaitsGift = true;
          }
        }
        if (awaitsGift) {
          const { transactionId } = chargeResult;
          await MissingGiftHelper.expect({ churchId, transactionId, provider: gateway.provider, amount: donationData.amount, currency: normalizedCurrency }, chargeResult.data?.status === "processing", async () => !!(await this.repos.donation.loadByTransactionId(churchId, transactionId)));
        }

        try {
          // A replayed reference (already recorded) must not become a way to mail receipts to arbitrary addresses.
          const sendReceipt = !repeated && await GatewayService.claimReceipt(gateway, chargeResult.transactionId, !!chargeResult.data?.alreadyRecorded, this.repos);
          const receipt = !sendReceipt ? null : await this.receiptContext(churchId, donationData.funds);
          if (receipt) await this.sendEmails(donationData.person?.email, receipt.church, receipt.funds, donationData?.amount, donationData?.interval, donationData?.billing_cycle_anchor, "one-time", normalizedCurrency);
        } catch (emailErr) {
          console.warn("Charge: Failed to send confirmation email (non-fatal)", emailErr);
        }

        return { ...chargeResult.data, provider: gateway.provider };
      } catch (error) {
        console.error("Charge processing failed:", error);
        if (charging && paymentOutcomeUnknown(error)) return this.uncertain();
        await this.clearAttempt(churchId, attempt.key);
        return this.json({ error: "Charge processing failed" }, 500);
      }
    });
  }

  @httpPost("/subscribe")
  public async subscribe(req: express.Request<{}, {}, SubscribeRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // authz-exempt: public donate flow; churchId prefers au.churchId, body value only a fallback
      const {
        id, amount, customerId, type, billing_cycle_anchor, proration_behavior, interval, funds, person, notes,
        churchId: CHURCH_ID, provider, gatewayId, currency, expiry_month, expiry_year, routing_number,
        account_number, account_type, sec_code, name: bankName, idempotencyKey
      } = req.body;
      const churchId = au.churchId || CHURCH_ID;

      if (!provider && !gatewayId) {
        return this.json({ error: "Either provider or gatewayId is required" }, 400);
      }

      if (!person) return this.json({ error: "person is required" }, 400);
      const isGuest = DonationRequestGuard.isGuest(au);
      const donor = isGuest ? {} : au;
      const canEdit = !isGuest && au.checkAccess(Permissions.donations.edit);
      person.id = DonationRequestGuard.resolvePersonId(person.id, donor, canEdit);
      const fundError = DonationRequestGuard.validateFunds(amount, funds) || await this.validateFundIds(churchId, funds);
      if (fundError) return this.json({ error: fundError }, 400);

      const gateway = await this.getGateway(churchId, provider, gatewayId);
      if (!gateway) return this.json({ error: "Gateway not found" }, 404);

      const capabilities = GatewayService.getProviderCapabilities(gateway);
      if (!capabilities?.supportsSubscriptions) {
        return this.json({ error: `${gateway.provider} does not support recurring subscriptions` }, 400);
      }

      const rawCurrency: string = currency || gateway?.currency || "USD";
      const normalizedCurrency = rawCurrency.toLowerCase();
      let attemptKey: string | undefined;
      let creating = false;

      try {
        const subscriptionData: GatewayPaymentData = {
          id,
          amount,
          currency: normalizedCurrency,
          customerId,
          type,
          billing_cycle_anchor,
          proration_behavior,
          interval,
          notes,
          person,
          name: bankName || (person?.name as { display?: string } | undefined)?.display || person?.name || "",
          email: person?.email || "",
          expiry_month,
          expiry_year,
          // ACH/bank fields for KingdomFunding recurring donations
          routing_number,
          account_number,
          account_type,
          sec_code
        };

        if (isGuest && !DonationRequestGuard.stripGuestSavedMethod(subscriptionData, gateway.provider)) return this.json({ error: "Saved payment methods require login" }, 401);
        if (!canEdit && !(await DonationRateLimiter.allow(req, churchId, isGuest ? undefined : au))) return this.json({ error: TOO_MANY }, 429);
        if (isGuest && !CaptchaPass.verify(req, churchId)) return this.json({ error: CAPTCHA_REQUIRED }, 403);
        if (!(await this.savedMethodAllowed(subscriptionData, gateway, donor, canEdit))) return this.json({ error: "Payment method not found" }, 403);
        // Provider-specific prep (e.g. reuse the person's existing vault customer). Never for guests: person.id is client-supplied.
        if (!isGuest) await GatewayService.prepareSubscription(gateway, subscriptionData, person, this.repos);

        const attempt = await this.startAttempt(churchId, gateway, subscriptionData, idempotencyKey);
        if (attempt.response) return attempt.response;
        attemptKey = attempt.key;
        subscriptionData.idempotencyKey = attempt.gatewayKey;

        creating = true;
        const subscriptionResult = await GatewayService.createSubscription(gateway, subscriptionData);

        if (!subscriptionResult.success) {
          if (subscriptionResult.outcomeUnknown) return this.uncertain();
          await this.clearAttempt(churchId, attemptKey);
          if (!canEdit && !subscriptionResult.needsVerification) await DonationRateLimiter.recordDecline(req, isGuest ? undefined : au);
          return this.json({ error: subscriptionResult.error || "Subscription creation failed" }, 400);
        }

        // The gift is live at the gateway from here on, so it is either saved or canceled, never left charging unseen.
        const save = async () => {
          // Provider-specific persistence (e.g. store the gateway-created customer).
          const providerCustomerId = await GatewayService.finalizeSubscription(gateway, subscriptionResult, subscriptionData, person, this.repos, isGuest);

          const subscription: Subscription = {
            id: subscriptionResult.subscriptionId,
            churchId,
            personId: person.id,
            customerId: providerCustomerId || subscriptionData.customerId,
            currency: normalizedCurrency,
            amount,
            interval
          };

          const subscriptionFunds: SubscriptionFund[] = funds.map((fund: FundDonation) => ({ fundId: fund.id, amount: fund.amount }));
          await this.repos.subscription.save(subscription, subscriptionFunds);
        };
        const outcome = await this.saveOrCancelSubscription(gateway, churchId, subscriptionResult.subscriptionId, person.id, save);
        if (outcome === "canceled") return this.json({ error: RECURRING_CANCELED, uncertain: true }, 409);
        if (outcome === "unsaved") return this.uncertain();
        const repeated = !(await this.finishAttempt(churchId, attemptKey, subscriptionResult.subscriptionId, (subscriptionResult.data?.status || "active").toLowerCase()));

        try {
          const receipt = repeated ? null : await this.receiptContext(churchId, funds);
          if (receipt) await this.sendEmails(person.email, receipt.church, receipt.funds, amount, interval, billing_cycle_anchor, "recurring", normalizedCurrency);
        } catch (emailErr) {
          console.warn("Subscribe: Failed to send confirmation email (non-fatal)", emailErr);
        }

        // Normalize status for frontend compatibility
        const normalizedStatus = (subscriptionResult.data?.status || "active").toLowerCase();
        return { ...subscriptionResult.data, provider: gateway.provider, status: normalizedStatus };
      } catch (error) {
        console.error("Subscription creation failed:", error);
        if (creating && paymentOutcomeUnknown(error)) return this.uncertain();
        await this.clearAttempt(churchId, attemptKey);
        return this.json({ error: "Subscription creation failed" }, 500);
      }
    });
  }

  // Money may have moved. The form keeps the same key after this answer, so pressing Give again cannot charge twice.
  private uncertain() {
    return this.json({ error: UNCERTAIN, uncertain: true }, 409);
  }

  // Lets one request per press of Give reach the gateway. A repeat gets the first one's result, or is passed on with the same
  // key where the gateway itself recognizes it. Forms that send no key work as before.
  private async startAttempt(churchId: string, gateway: Gateway, donationData: GatewayPaymentData, key: unknown): Promise<{ key?: string; gatewayKey?: string; response?: unknown }> {
    if (typeof key !== "string" || !/^[\w-]{16,64}$/.test(key) || GatewayService.isAlreadyPaid(gateway, donationData)) return {};
    if (!(await this.repos.eventLog.startAttempt(churchId, key))) {
      const result = await this.repos.eventLog.loadAttemptResult(churchId, key);
      if (result) return { response: { ...result, provider: gateway.provider } };
      if (!GatewayService.getProviderCapabilities(gateway)?.supportsIdempotencyKeys) return { response: this.uncertain() };
    }
    return { key, gatewayKey: `donate-${churchId}-${key}` };
  }

  // False only when another request already finished this attempt. The money has moved, so a failure here must not fail the gift.
  private async finishAttempt(churchId: string, key: string | undefined, id: string, status?: string): Promise<boolean> {
    if (!key) return true;
    try {
      return await this.repos.eventLog.finishAttempt(churchId, key, { id, status: status || "succeeded" });
    } catch (e) {
      console.error(`Could not record the result of donation attempt for ${id}:`, e);
      return true;
    }
  }

  private async clearAttempt(churchId: string, key: string | undefined): Promise<void> {
    if (key) await this.repos.eventLog.clearAttempt(churchId, key).catch((e: unknown) => console.error("Could not clear a donation attempt:", e));
  }

  private async saveOrCancelSubscription(gateway: Gateway, churchId: string, subscriptionId: string, personId: string | undefined, save: () => Promise<void>): Promise<"saved" | "canceled" | "unsaved"> {
    let failure: unknown;
    for (let i = 0; i < 2; i++) {
      try {
        await save();
        return "saved";
      } catch (e) {
        failure = e;
        // A repeat of a gift that is already here. One that belongs to someone else must not be canceled from this request.
        const existing = await this.repos.subscription.load(churchId, subscriptionId).catch((): null => null);
        if (existing) {
          if ((existing.personId || "") === (personId || "")) return "saved";
          throw e;
        }
      }
    }
    console.error(`${gateway.provider} subscription ${subscriptionId} for church ${churchId} could not be saved; canceling it:`, failure);
    try {
      await GatewayService.cancelSubscription(gateway, subscriptionId);
      return "canceled";
    } catch (e) {
      console.error(`${gateway.provider} subscription ${subscriptionId} for church ${churchId} is live but neither saved nor canceled:`, e);
      return "unsaved";
    }
  }

  @httpPost("/fee")
  public async calculateFee(req: express.Request<{}, {}, { type?: string; provider?: string; gatewayId?: string; amount: number; currency?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const { type, provider, gatewayId, amount, currency } = req.body;
      // authz-exempt: public donate widget; fee calc keyed by public churchId.
      const churchId = req.query.churchId?.toString();

      if (!churchId) {
        return this.json({ error: "Missing churchId parameter" }, 400);
      }

      try {
        let calculatedFee = 0;
        let gatewayProvider = null;
        const currencyToUse = (currency || "USD").toUpperCase();

        if (provider || gatewayId) {
          const gateway = await this.getGateway(churchId, provider, gatewayId);

          if (!gateway) {
            return this.json({ error: "Gateway not found" }, 404);
          }

          calculatedFee = await GatewayService.calculateFees(gateway, amount, churchId, currencyToUse, type === "ach" ? "bank" : "card");
          gatewayProvider = gateway.provider;
        } else {
          // Legacy type-based calculation for backward compatibility.
          if (type === "creditCard") {
            calculatedFee = await this.getCreditCardFees(amount, churchId, currencyToUse);
          } else if (type === "ach") {
            calculatedFee = await this.getACHFees(amount, churchId);
          }
        }

        return { calculatedFee, provider: gatewayProvider, currency: currencyToUse };
      } catch (error) {
        console.error("Fee calculation failed:", error);
        return { calculatedFee: 0 };
      }
    });
  }

  private sendEmails = async (
    to: string,
    church: { name?: string; subDomain?: string; churchURL?: string; logo?: string },
    funds: ReceiptFund[],
    amount?: number,
    interval?: DonationInterval,
    billingCycleAnchor?: number,
    donationType: "recurring" | "one-time" = "recurring",
    currency: string = "USD"
  ) => {
    if (!to) return;

    const domain = Environment.appEnv === "staging" ? `${church.subDomain}.staging.b1.church` : `${church.subDomain}.b1.church`;

    const recurringDonationContent =
      `
      <h3 style="font-size: 20px;">Your recurring donation has been confirmed!</h3>
      ` +
      ReceiptHelper.recurringTable(funds, amount!, currency, interval, billingCycleAnchor) +
      `
      <br />
      <h4 style="font-size: 14px;">
        <a href="https://${domain}/mobile/donate" target="_blank" rel="noreferrer noopener">Modify your subscription here!</a>
      </h4>
    `;
    const oneTimeDonationContent =
      `
      <h3 style="font-size: 20px;">Your donation has been confirmed!</h3>
      ` +
      ReceiptHelper.oneTimeTable(funds, amount!, currency) +
      `
    `;

    const contents = donationType === "recurring" ? recurringDonationContent : oneTimeDonationContent;

    await TransactionalEmailHelper.sendTransactional(TransactionalEmailHelper.fromAddress(church.name), to, church.name as string, `https://${domain}`, "Thank You For Donating", contents, "ChurchEmailTemplate.html", undefined, church.logo || undefined);
  };

  // The receipt names the church, logo and funds from our records, never from the request body.
  private async receiptContext(churchId: string, funds: DonationFundInput[]) {
    if (!churchId) return null;
    const membershipRepos = await RepoManager.getRepos<MembershipLookupRepos>("membership");
    const church = await membershipRepos.church.loadById(churchId);
    if (!church) return null;
    const named = await Promise.all((funds || []).map(async (f) => ({ ...f, name: ((await this.repos.fund.load(churchId, f.id)) as Fund | null)?.name || "" })));
    const settings: MembershipSettingRow[] = await membershipRepos.setting.loadMulipleChurches(["logoLight"], [churchId]).catch((): MembershipSettingRow[] => []);
    const storedLogo = settings?.[0]?.value;
    const logo = typeof storedLogo === "string" && /^https:\/\//i.test(storedLogo) ? storedLogo : undefined;
    return { church: { name: church.name, subDomain: church.subDomain, logo }, funds: named };
  }

  // Funds must exist in this church; hidden funds stay allowed because giving links can target them.
  private async validateFundIds(churchId: string, funds: DonationFundInput[]): Promise<string | null> {
    for (const f of funds || []) {
      for (const id of [f?.id, (f as { fundId?: string } | null)?.fundId]) {
        if (id && !(await this.repos.fund.load(churchId, String(id)))) return "Invalid fund";
      }
    }
    return null;
  }

  private savedMethodAllowed(data: GatewayPaymentData, gateway: Gateway, au: { id?: string; personId?: string }, canEdit: boolean): Promise<boolean> {
    return DonationRequestGuard.savedMethodAllowed(data, gateway, au, canEdit, this.repos, (customerId) => GatewayService.getCustomerCreatedAt(gateway, customerId));
  }

  private logDonation = async (donationData: Donation, fundData: FundDonation[]) => {
    const batch: DonationBatch = await this.repos.donationBatch.getOrCreateCurrent(donationData.churchId as string, donationData.donationDate);
    donationData.batchId = batch.id;
    // Fund rows go in with the donation so a donation trigger sees them.
    const fundDonations: FundDonation[] = fundData.map((fund: FundDonation) => ({ amount: fund.amount, fundId: fund.id }));
    await this.repos.donation.save(donationData, fundDonations);
    return fundDonations;
  };


  // Legacy fee calculation methods for backward compatibility
  private getCreditCardFees = async (amount: number, churchId: string, currency: string = "USD") => {
    const gateway = await GatewayService.getGatewayForChurch(churchId, { requiredCapability: "supportsOneTimePayments" }, this.repos.gateway).catch((): null => null);
    if (gateway) {
      return await GatewayService.calculateFees(gateway, amount, churchId, currency);
    }

    let customFixedFee: number | null = null;
    let customPercentFee: number | null = null;
    if (churchId) {
      const response = await Axios.get(Environment.membershipApi + "/settings/public/" + churchId);
      const data = response.data;
      if (data?.flatRateCC && data.flatRateCC !== null && data.flatRateCC !== undefined && data.flatRateCC !== "") customFixedFee = +data.flatRateCC;
      if (data?.transFeeCC && data.transFeeCC !== null && data.transFeeCC !== undefined && data.transFeeCC !== "") customPercentFee = +data.transFeeCC / 100;
    }
    const fixedFee = customFixedFee ?? 0.3;
    // Clamp [0, 0.99] to avoid divide by zero or negative fees.
    const fixedPercent = Math.min(Math.max(customPercentFee ?? 0.029, 0), 0.99);
    return Math.round(((amount + fixedFee) / (1 - fixedPercent) - amount) * 100) / 100;
  };

  private getACHFees = async (amount: number, churchId: string) => {
    const gateway = await GatewayService.getGatewayForChurch(churchId, { requiredCapability: "supportsACH" }, this.repos.gateway).catch((): null => null);
    if (gateway) {
      return await GatewayService.calculateFees(gateway, amount, churchId, undefined, "bank");
    }

    let customPercentFee: number | null = null;
    let customMaxFee: number | null = null;
    if (churchId) {
      const response = await Axios.get(Environment.membershipApi + "/settings/public/" + churchId);
      const data = response.data;
      if (data?.flatRateACH && data.flatRateACH !== null && data.flatRateACH !== undefined && data.flatRateACH !== "") customPercentFee = +data.flatRateACH / 100;
      if (data?.hardLimitACH && data.hardLimitACH !== null && data.hardLimitACH !== undefined && data.hardLimitACH !== "") customMaxFee = +data.hardLimitACH;
    }
    // Clamp [0, 0.99] to avoid divide by zero or negative fees.
    const fixedPercent = Math.min(Math.max(customPercentFee ?? 0.008, 0), 0.99);
    const fixedMaxFee = customMaxFee ?? 5.0;
    const fee = Math.round((amount / (1 - fixedPercent) - amount) * 100) / 100;
    return Math.min(fee, fixedMaxFee);
  };

  @httpPost("/captcha-verify")
  public async captchaVerify(req: express.Request<{}, {}, { token: string; churchId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        // authz-exempt: anonymous captcha check; churchId only narrows which church the issued pass is good for
        const { token, churchId } = req.body;
        const human = () => ({ response: "human", pass: CaptchaPass.create(typeof churchId === "string" ? churchId : undefined) });
        if (typeof token !== "string") return { response: "robot" };
        const response = await Axios.post(`https://www.google.com/recaptcha/api/siteverify?secret=${encodeURIComponent(Environment.googleRecaptchaSecretKey)}&response=${encodeURIComponent(token)}`);
        const data = response.data;

        if (!data.success) {
          return { response: "robot" };
        }

        // if google's response already includes b1.church in hostname property, no need to check in the DB then
        if (data.hostname === "b1.church" || data.hostname.endsWith(".b1.church")) {
          return human();
        }

        // if its a custom domain, verify the domain exist in the DB
        const domainData = await Axios.get(`${Environment.membershipApi}/domains/public/lookup/${data.hostname.replace(".localhost", "")}`);
        const domain: unknown = await domainData.data;

        if (domain) {
          return human();
        }

        // localhost subdomains only count on dev-like servers, since the answer now unlocks guest giving
        if (data.hostname.includes(".localhost") && Environment.isDevLikeEnvironment()) {
          return human();
        }

        return { response: "" };
      } catch {
        return this.json({ message: "Error verifying reCAPTCHA" }, 400);
      }
    });
  }


  @httpPost("/register-domain")
  public async registerDomain(req: express.Request<{}, {}, { churchId?: string; domain?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: public donate widget; the domain itself has to prove it belongs to the posted churchId
      const churchId = (req.body?.churchId || "").trim();
      const domain = DonateController.normalizeDomain(req.body?.domain);
      if (!churchId || !domain) return this.json({ error: "Missing churchId or domain" }, 400);

      // Doubles as the rate limit: an unauthenticated caller can only reach Stripe once an hour per church+domain.
      const cacheKey = churchId + "|" + domain;
      const registeredAt = DonateController.registeredDomains.get(cacheKey);
      if (registeredAt && Date.now() - registeredAt < 3600000) return { registered: true, created: false };

      if (!(await this.domainBelongsToChurch(churchId, domain))) return this.json({ error: "Domain does not belong to this church" }, 400);

      // Apple Pay verification only means anything on a public host, so local dev stops here.
      if (DonateController.isLocalHost(domain)) return { registered: false, reason: "local" };

      const gateway = await this.getGateway(churchId, "stripe");
      if (!gateway) return this.json({ error: "Gateway not found" }, 404);

      try {
        const result = await GatewayService.registerPaymentMethodDomain(gateway, domain);
        if (!result) return { registered: false, reason: "unsupported" };
        DonateController.registeredDomains.set(cacheKey, Date.now());
        return { registered: true, created: result.created };
      } catch (e) {
        console.error("Payment method domain registration failed", e);
        return this.json({ error: "Domain registration failed" }, 502);
      }
    });
  }

  private static registeredDomains = new Map<string, number>();

  private static normalizeDomain(raw?: string): string {
    const host = (raw || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
    return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host) ? host : "";
  }

  private static isLocalHost(domain: string): boolean {
    return domain === "localhost" || domain.endsWith(".localhost") || domain === "localtest.me" || domain.endsWith(".localtest.me");
  }

  private async domainBelongsToChurch(churchId: string, domain: string): Promise<boolean> {
    if (DonateController.isLocalHost(domain)) return true;
    try {
      const church = (await Axios.get(Environment.membershipApi + "/churches/lookup/?id=" + churchId)).data;
      if (church?.subDomain && domain === church.subDomain.toLowerCase() + ".b1.church") return true;
    } catch (e) {
      console.error("Church lookup failed during domain registration", e);
      return false;
    }
    try {
      const owner = (await Axios.get(`${Environment.membershipApi}/domains/public/owner/${domain}?churchId=${encodeURIComponent(churchId)}`)).data;
      return owner?.owned === true;
    } catch {
      return false;
    }
  }

  /**
   * Get gateway by provider name or ID using the centralized helper
   */
  private async getGateway(churchId: string, provider?: string, gatewayId?: string): Promise<Gateway | null> {
    try {
      return await GatewayService.getGatewayForChurch(churchId, {
        provider,
        gatewayId
      }, this.repos.gateway);
    } catch {
      return null;
    }
  }
}
