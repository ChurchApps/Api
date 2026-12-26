import express from "express";
import Axios from "axios";
import crypto from "crypto";
import { ChurchDateHelper } from "../ChurchDateHelper.js";
import { Environment } from "../Environment.js";
import { paymentOutcomeUnknown } from "../paymentOutcomeUnknown.js";
import { Donation, DonationBatch, EventLog, FundDonation } from "../../../modules/giving/models/index.js";
import {
  IGatewayProvider, WebhookResult, ChargeResult, SubscriptionResult, GatewayConfig, ProviderCapabilities, WebhookEventClassification, GatewayPaymentRequest,
  GivingRepos, GatewayObject, GatewayWebhookData, GatewayRegistrationPayment, GatewayRefund, RefundOptions, RefundResult, FundAllocation,
  MobileNetwork, MobilePaymentRequest, MobilePaymentStatus, MobilePaymentIntent
} from "./IGatewayProvider.js";

interface PawaPayFailure {
  failureCode?: string;
  failureMessage?: string;
  rejectionCode?: string;
  rejectionMessage?: string;
}

// The answer to starting a deposit or refund. The refund guide names the reason rejectionReason, the API reference failureReason.
interface PawaPayInitiation {
  status?: "ACCEPTED" | "REJECTED" | "DUPLICATE_IGNORED";
  failureReason?: PawaPayFailure;
  rejectionReason?: PawaPayFailure;
}

// A deposit or refund as PawaPay reports it. Amounts are strings in major units.
interface PawaPayPayment {
  depositId?: string;
  refundId?: string;
  status?: string;
  amount?: string;
  currency?: string;
  payer?: { accountDetails?: { phoneNumber?: string; provider?: string } };
  created?: string;
  providerTransactionId?: string;
  authorizationUrl?: string;
  failureReason?: PawaPayFailure;
  metadata?: Record<string, string>;
}

interface PawaPaySearch {
  status?: "FOUND" | "NOT_FOUND";
  data?: PawaPayPayment;
}

// What the charge route and the webhook hand to logDonation.
interface PawaPayEventData extends GatewayWebhookData {
  amount?: number | string;
  currency?: string;
  network?: string;
  phoneLast4?: string;
  receipt?: string;
  paidAt?: string;
  purpose?: MobilePaymentIntent["purpose"];
  refundId?: string;
  person?: { id?: string };
  funds?: FundAllocation[];
  notes?: string;
  anonymous?: boolean;
}

interface PawaPayInstructions {
  channels?: { instructions?: Record<string, { text?: string }[]> }[];
}

interface PawaPayOperation {
  operationType?: string;
  authType?: MobileNetwork["authType"];
  pinPromptInstructions?: PawaPayInstructions;
  authTokenInstructions?: PawaPayInstructions;
  minAmount?: string;
  maxAmount?: string;
  minTransactionLimit?: string;
  maxTransactionLimit?: string;
  decimalsInAmount?: "TWO_PLACES" | "NONE";
  status?: string;
}

interface PawaPayActiveConf {
  signatureConfiguration?: { signedRequestsOnly?: boolean };
  countries?: {
    country?: string;
    displayName?: { en?: string };
    prefix?: string;
    providers?: {
      provider?: string;
      displayName?: string;
      currencies?: { currency?: string; operationTypes?: Record<string, PawaPayOperation> | PawaPayOperation[] }[];
    }[];
  }[];
}

interface PawaPayError {
  message?: string;
  response?: { status?: number; data?: { failureReason?: PawaPayFailure } };
}

const LIVE_API = "https://api.pawapay.io";
const SANDBOX_API = "https://api.sandbox.pawapay.io";
const TIMEOUT_MS = 20000;
const NETWORK_CACHE_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// In these countries a local number keeps its leading 0 after the country code.
const KEEPS_LEADING_ZERO = ["BEN", "BFA", "CIV", "COG"];

// Currencies where at least one network refuses decimals, so a covered fee is rounded up to a whole amount.
const WHOLE_AMOUNT_CURRENCIES = [
  "xof", "xaf", "rwf", "ugx", "kes", "tzs", "mzn", "cdf", "ngn"
];

// What the donor is told; PawaPay's own messages are written for developers.
const FAILURES: Record<string, string> = {
  PAYER_NOT_FOUND: "This phone number has no mobile money account on that network. Check the number and the network.",
  PAYMENT_NOT_APPROVED: "The payment was not approved on the phone.",
  PAYER_LIMIT_REACHED: "This mobile money account has reached its limit.",
  WALLET_LIMIT_REACHED: "This mobile money account has reached its limit.",
  PAYMENT_IN_PROGRESS: "Another payment is waiting on this phone. Finish it or wait a few minutes, then try again.",
  INSUFFICIENT_BALANCE: "There is not enough money in this mobile money account.",
  CUSTOMER_NOT_ELIGIBLE: "This mobile money account cannot make payments. Please contact the network.",
  INVALID_PHONE_NUMBER: "This phone number is not valid for that network.",
  AMOUNT_OUT_OF_BOUNDS: "This amount is outside the limits of that network.",
  INVALID_AMOUNT: "That network only accepts whole amounts.",
  PROVIDER_TEMPORARILY_UNAVAILABLE: "That network is not available right now. Please try again later.",
  DEPOSITS_NOT_ALLOWED: "This church cannot receive payments from that network.",
  PAWAPAY_WALLET_OUT_OF_FUNDS: "Your PawaPay wallet does not have enough money for this refund.",
  RECIPIENT_NOT_FOUND: "The mobile money account this gift came from no longer exists.",
  REFUND_IN_PROGRESS: "A refund of this payment is already being processed.",
  DEPOSIT_ALREADY_REFUNDED: "This payment was already refunded.",
  // The sandbox's word for the same thing.
  INVALID_STATE: "This payment was already refunded.",
  AMOUNT_TOO_LARGE: "Part of this payment was already refunded. Refund the rest in your PawaPay dashboard."
};

/**
 * Mobile money (M-Pesa, MTN MoMo, Airtel Money, Orange Money, Wave and others) through PawaPay.
 *
 * startMobilePayment sends a PIN prompt to the donor's phone and the form waits for the answer. The form then reports the
 * deposit id to the charge route, which looks it up at PawaPay. The callback does the same for a donor who closed the page.
 * Neither the browser nor the callback body is ever believed: what was paid comes from PawaPay, read with the church's token.
 */
export class PawaPayGatewayProvider implements IGatewayProvider {
  readonly name = "pawapay";
  // The donor has paid before /donate/charge is called; processCharge confirms it.
  readonly logsDonationsImmediately = true;

  readonly capabilities: ProviderCapabilities = {
    supportsOneTimePayments: true,
    supportsSubscriptions: false,
    supportsVault: false,
    supportsACH: false,
    supportsRefunds: true,
    supportsPartialRefunds: true,
    supportsWebhooks: true,
    supportsOrders: false,
    supportsInstantCapture: true,
    supportsManualCapture: false,
    supportsSCA: true,
    supportsMobileMoney: true,
    requiresPlansForSubscriptions: false,
    requiresCustomerForSubscription: false,
    supportedPaymentMethods: ["mobile_money"],
    supportedCurrencies: [
      "zmw", "ugx", "tzs", "rwf", "kes", "ghs", "ngn", "mwk", "mzn", "xof", "xaf", "cdf", "etb", "lsl", "sle", "usd"
    ],
    notes: ["The callback URL must be pasted into the PawaPay dashboard", "Mobile money has no recurring payments"]
  };

  private static networkCache = new Map<string, { at: number; networks: MobileNetwork[] }>();
  // Overridden in tests.
  static refundPollMs = 1500;
  static refundPolls = 8;

  static isDepositId(id: unknown): id is string {
    return typeof id === "string" && UUID.test(id);
  }

  private async api<T>(config: GatewayConfig, method: "get" | "post", path: string, body?: unknown): Promise<T> {
    // PAWAPAY_API_URL lets a local test harness stand in for PawaPay.
    const base = process.env.PAWAPAY_API_URL || (config.environment === "sandbox" ? SANDBOX_API : LIVE_API);
    const resp = await Axios.request({
      method,
      url: `${base}/v2${path}`,
      data: body,
      timeout: TIMEOUT_MS,
      headers: { Authorization: `Bearer ${config.privateKey}`, "Content-Type": "application/json" }
    });
    return resp.data;
  }

  private failureText(reason: PawaPayFailure | undefined, fallback: string): string {
    return FAILURES[reason?.failureCode || reason?.rejectionCode || ""] || fallback;
  }

  // Only codes and statuses: the request carries the donor's phone number and the church's token.
  private describeError(e: unknown): string {
    const err = e as PawaPayError;
    const reason = err?.response?.data?.failureReason;
    return reason?.failureCode ? `${reason.failureCode}: ${reason.failureMessage || ""}` : err?.message || "PawaPay request failed";
  }

  // PawaPay refuses trailing zeros after the point: "15.5", never "15.50".
  private toAmount(amount: number): string {
    return String(Math.round(Number(amount) * 100) / 100);
  }

  private sameMoney(payment: PawaPayPayment, amount: number, currency?: string): boolean {
    return Math.round(Number(payment.amount) * 100) === Math.round(Number(amount) * 100)
      && (!currency || String(payment.currency).toLowerCase() === currency.toLowerCase());
  }

  // Null when PawaPay has never heard of it. Any other trouble throws, so nothing is decided on a guess.
  private async loadPayment(config: GatewayConfig, kind: "deposits" | "refunds", id: string): Promise<PawaPayPayment | null> {
    const found = await this.api<PawaPaySearch>(config, "get", `/${kind}/${encodeURIComponent(id)}`);
    if (found?.status === "NOT_FOUND") return null;
    if (found?.status !== "FOUND" || !found.data?.status) throw new Error("PawaPay gave an unexpected answer");
    return found.data;
  }

  async validateCredentials(config: GatewayConfig): Promise<void> {
    let conf: PawaPayActiveConf;
    try {
      conf = await this.api<PawaPayActiveConf>(config, "get", "/active-conf?operationType=DEPOSIT");
    } catch (e) {
      const status = (e as PawaPayError)?.response?.status;
      if (status === 401 || status === 403) {
        const [side, other] = config.environment === "sandbox" ? ["sandbox", "live"] : ["live", "sandbox"];
        throw new Error(`PawaPay did not accept this API token. Check that it comes from your ${side} dashboard, not the ${other} one.`);
      }
      console.error("PawaPay validateCredentials error:", this.describeError(e));
      throw new Error("PawaPay could not be reached to check this API token. Please try again.");
    }
    if (conf?.signatureConfiguration?.signedRequestsOnly) throw new Error("Your PawaPay account only accepts signed requests, which B1 does not send. Turn off \"Only accept signed requests\" in the PawaPay dashboard.");
    if (this.readNetworks(conf, config.currency || "").length === 0) throw new Error(`Your PawaPay account cannot receive ${(config.currency || "").toUpperCase()}. Choose a currency that is active on your account.`);
  }

  private readNetworks(conf: PawaPayActiveConf, currency: string): MobileNetwork[] {
    const networks: MobileNetwork[] = [];
    for (const country of conf?.countries || []) {
      for (const p of country.providers || []) {
        const match = (p.currencies || []).find((c) => c.currency?.toLowerCase() === currency.toLowerCase());
        const types = match?.operationTypes;
        const deposit = Array.isArray(types) ? types.find((t) => t.operationType === "DEPOSIT") : types?.DEPOSIT;
        if (!p.provider || !country.country || !deposit) continue;
        const authType = deposit.authType || "PROVIDER_AUTH";
        const steps = authType === "PREAUTH" ? deposit.authTokenInstructions : deposit.pinPromptInstructions;
        const instructions: Record<string, string[]> = {};
        for (const [language, lines] of Object.entries(steps?.channels?.[0]?.instructions || {})) {
          instructions[language] = (lines || []).map((l) => l.text || "").filter((text) => text);
        }
        networks.push({
          code: p.provider,
          name: p.displayName || p.provider,
          country: country.country,
          countryName: country.displayName?.en || country.country,
          prefix: String(country.prefix || "").replace(/\D/g, ""),
          authType,
          decimals: deposit.decimalsInAmount === "TWO_PLACES" ? 2 : 0,
          min: Number(deposit.minAmount ?? deposit.minTransactionLimit) || 0,
          max: Number(deposit.maxAmount ?? deposit.maxTransactionLimit) || 0,
          available: (deposit.status || "OPERATIONAL") !== "CLOSED",
          instructions
        });
      }
    }
    return networks;
  }

  // The networks this church's account can collect from in its currency.
  async listMobileNetworks(config: GatewayConfig): Promise<MobileNetwork[]> {
    const key = [config.gatewayId, config.environment, config.currency, crypto.createHash("sha256").update(config.privateKey).digest("hex")].join("|");
    const cached = PawaPayGatewayProvider.networkCache.get(key);
    if (cached && Date.now() - cached.at < NETWORK_CACHE_MS) return cached.networks;
    const networks = this.readNetworks(await this.api<PawaPayActiveConf>(config, "get", "/active-conf?operationType=DEPOSIT"), config.currency || "");
    PawaPayGatewayProvider.networkCache.set(key, { at: Date.now(), networks });
    return networks;
  }

  // Donors type their number the way they say it: 0763 456 789, +260 763 456 789 or 00260...
  static toMsisdn(phone: string, network: Pick<MobileNetwork, "country" | "prefix">): string {
    const text = String(phone || "").trim();
    let digits = text.replace(/\D/g, "");
    if (text.startsWith("+")) return digits;
    if (digits.startsWith("00")) return digits.slice(2);
    // Local numbers are at most 10 digits, so a longer one already carries the country code.
    if (digits.startsWith(network.prefix) && digits.length > 10) return digits;
    if (digits.startsWith("0") && !KEEPS_LEADING_ZERO.includes(network.country)) digits = digits.replace(/^0+/, "");
    return network.prefix + digits;
  }

  // PawaPay checks the number and returns it the way the network wants it.
  private async checkPhone(config: GatewayConfig, msisdn: string): Promise<string | null> {
    if (!/^\d{9,15}$/.test(msisdn)) return null;
    try {
      const predicted = await this.api<{ phoneNumber?: string }>(config, "post", "/predict-provider", { phoneNumber: msisdn });
      return predicted?.phoneNumber || msisdn;
    } catch (e) {
      if ((e as PawaPayError)?.response?.status === 400) {
        // Benin put 01 in front of every number; PawaPay still lists the older form.
        return /^22901\d{8}$/.test(msisdn) ? this.checkPhone(config, "229" + msisdn.slice(5)) : null;
      }
      // Only a check: the deposit itself refuses a bad number too.
      console.warn("PawaPay predict-provider failed:", this.describeError(e));
      return msisdn;
    }
  }

  async startMobilePayment(config: GatewayConfig, request: MobilePaymentRequest, repos: GivingRepos): Promise<MobilePaymentStatus> {
    const refuse = (error: string): MobilePaymentStatus => ({ status: "failed", error });
    const network = (await this.listMobileNetworks(config)).find((n) => n.code === request.network);
    if (!network) return refuse("Choose a mobile money network.");
    if (!network.available) return refuse(FAILURES.PROVIDER_TEMPORARILY_UNAVAILABLE);
    if (network.decimals === 0 && !Number.isInteger(Number(this.toAmount(request.amount)))) return refuse(`${network.name} only accepts whole amounts.`);
    if (request.amount < network.min || (network.max > 0 && request.amount > network.max)) {
      return refuse(`${network.name} accepts amounts from ${network.min} to ${network.max} ${(config.currency || "").toUpperCase()}.`);
    }
    const code = String(request.code || "").trim();
    if (network.authType === "PREAUTH" && !/^[a-zA-Z0-9]{1,36}$/.test(code)) return refuse("Enter the code from your network.");
    const phoneNumber = await this.checkPhone(config, PawaPayGatewayProvider.toMsisdn(request.phone, network));
    if (!phoneNumber) return refuse(FAILURES.INVALID_PHONE_NUMBER);

    // Saved before PawaPay is asked, so the callback always knows whose gift this is and for which funds.
    if (!(await repos.eventLog.startMobilePayment(config.churchId, request.id, request.intent))) return this.getMobilePayment(config, request.id, repos);

    const message = String(request.message || "").replace(/[^a-zA-Z0-9 ]/g, "").replace(/ +/g, " ").trim().slice(0, 22).trim();
    try {
      const started = await this.api<PawaPayInitiation>(config, "post", "/deposits", {
        depositId: request.id,
        payer: { type: "MMO", accountDetails: { phoneNumber, provider: network.code } },
        amount: this.toAmount(request.amount),
        currency: (config.currency || "").toUpperCase(),
        ...(message.length >= 4 ? { customerMessage: message } : {}),
        ...(network.authType === "PREAUTH" ? { preAuthorisationCode: code } : {}),
        ...(network.authType === "REDIRECT_AUTH" ? { successfulUrl: request.returnUrl, failedUrl: request.returnUrl } : {}),
        // The callback of a shared PawaPay account may reach another church, or bring payments that have nothing to do with B1.
        metadata: [{ purpose: request.intent.purpose }, { churchId: config.churchId }]
      });
      if (started?.status !== "REJECTED") return { status: "pending" };
      console.warn("PawaPay refused a deposit:", started.failureReason?.failureCode);
      await repos.eventLog.clearMobilePayment(config.churchId, request.id);
      return refuse(this.failureText(started.failureReason, "The payment could not be started. Please try again."));
    } catch (e) {
      console.error("PawaPay startMobilePayment error:", this.describeError(e));
      // No clear answer: the prompt may be on the phone already, so the form keeps asking what became of it.
      if (paymentOutcomeUnknown(e)) return { status: "pending" };
      await repos.eventLog.clearMobilePayment(config.churchId, request.id);
      return refuse(this.failureText((e as PawaPayError)?.response?.data?.failureReason, "The payment could not be started. Please contact the church."));
    }
  }

  async getMobilePayment(config: GatewayConfig, id: string, repos: GivingRepos): Promise<MobilePaymentStatus> {
    const intent = await repos.eventLog.loadMobilePayment(config.churchId, id);
    if (!intent) return { status: "failed", error: "This payment was not found." };
    const deposit = await this.loadPayment(config, "deposits", id);
    // A deposit that never reached PawaPay cannot be approved any more; give a slow start a minute first.
    if (!deposit) return Date.now() - new Date(intent.started).getTime() < 60000 ? { status: "pending" } : { status: "failed", error: "The payment could not be started. Please try again." };
    if (deposit.status === "COMPLETED") return { status: "complete", used: !!intent.finished };
    if (deposit.status === "FAILED") return { status: "failed", error: this.failureText(deposit.failureReason, "The payment did not go through. Please try again.") };
    return { status: "pending", authorizationUrl: /^https:\/\//i.test(deposit.authorizationUrl || "") ? deposit.authorizationUrl : undefined };
  }

  isAlreadyPaid(): boolean {
    return true;
  }

  async prepareCharge(config: GatewayConfig, donationData: GatewayPaymentRequest, repos: GivingRepos): Promise<void> {
    const id = String(donationData.id || donationData.paymentMethodId || "");
    donationData.id = id;
    // Always replaced, so a request cannot bring its own.
    donationData.mobilePayment = PawaPayGatewayProvider.isDepositId(id) ? await repos.eventLog.loadMobilePayment(config.churchId, id) : null;
    donationData.alreadyRecorded = !!donationData.mobilePayment && !!(await repos.donation.loadByTransactionId(config.churchId, id));
  }

  // The donor already paid on the phone; the deposit id is looked up to prove it.
  async processCharge(config: GatewayConfig, donationData: GatewayPaymentRequest): Promise<ChargeResult> {
    const refuse = (error: string): ChargeResult => ({ success: false, transactionId: "", data: { error } });
    const intent = donationData.mobilePayment;
    if (!intent) return refuse("This payment was not found.");
    // A gift must not pay for a registration too, nor the other way around.
    if ((intent.purpose === "registration") !== !!donationData.registration) return refuse("This payment was made for something else.");
    try {
      const deposit = await this.loadPayment(config, "deposits", String(donationData.id));
      if (deposit?.status !== "COMPLETED") return refuse(this.failureText(deposit?.failureReason, "The payment was not completed."));
      if (!this.sameMoney(deposit, Number(donationData.amount), donationData.currency)) return refuse("The payment does not match this amount.");
      const data: PawaPayEventData = { ...this.toEventData(deposit), status: "succeeded", alreadyRecorded: !!donationData.alreadyRecorded };
      return { success: true, transactionId: deposit.depositId || String(donationData.id), data };
    } catch (e) {
      console.error("PawaPay processCharge error:", this.describeError(e));
      return { ...refuse("The payment could not be checked. Please try again."), outcomeUnknown: paymentOutcomeUnknown(e) };
    }
  }

  // The callback usually records the gift before the form reports it, so "already recorded" does not mean "already thanked".
  async claimReceipt(config: GatewayConfig, transactionId: string, repos: GivingRepos): Promise<boolean> {
    return repos.eventLog.finishMobilePayment(config.churchId, transactionId);
  }

  private toEventData(deposit: PawaPayPayment): PawaPayEventData {
    return {
      id: deposit.depositId,
      status: deposit.status,
      amount: Number(deposit.amount),
      currency: deposit.currency,
      network: deposit.payer?.accountDetails?.provider,
      phoneLast4: String(deposit.payer?.accountDetails?.phoneNumber || "").slice(-4),
      receipt: deposit.providerTransactionId,
      paidAt: deposit.created,
      purpose: deposit.metadata?.purpose as PawaPayEventData["purpose"]
    };
  }

  // PawaPay has no API for this; the church pastes the URL into its dashboard.
  async createWebhookEndpoint(_config: GatewayConfig, _webhookUrl: string): Promise<{ id: string }> {
    return { id: "" };
  }

  async deleteWebhooksByChurchId(_config: GatewayConfig, _churchId: string): Promise<void> {}

  // Signed callbacks are optional at PawaPay, and a valid signature does not say whose payment it is. So the body is only a
  // hint to look the payment up with the church's own token; what PawaPay answers is what counts.
  async verifyWebhookSignature(config: GatewayConfig, _headers: express.Request["headers"], body: unknown): Promise<WebhookResult> {
    let hint: PawaPayPayment;
    try {
      hint = (typeof body === "string" ? JSON.parse(body) : Buffer.isBuffer(body) ? JSON.parse(body.toString("utf8")) : body) || {};
    } catch {
      return { success: false, shouldProcess: false };
    }
    const isRefund = !!hint.refundId;
    const id = isRefund ? hint.refundId : hint.depositId;
    if (!config.privateKey || !PawaPayGatewayProvider.isDepositId(id)) return { success: false, shouldProcess: false };

    const payment = await this.loadPayment(config, isRefund ? "refunds" : "deposits", id);
    if (!payment) return { success: false, shouldProcess: false };
    const nothing: WebhookResult = { success: true, shouldProcess: false };

    if (payment.metadata?.churchId !== config.churchId) {
      console.warn(`PawaPay ${isRefund ? "refund" : "payment"} ${id} sent to church ${config.churchId} was not made there; ignored.`);
      return nothing;
    }

    if (!isRefund) {
      // A declined prompt is no gift, and Wave's "PROCESSING" callback only brings its approval link.
      if (payment.status !== "COMPLETED") return nothing;
      return { success: true, shouldProcess: true, eventType: "deposit.completed", eventId: `deposit:${id}`, eventData: { ...this.toEventData(payment), id } as PawaPayEventData };
    }

    if (payment.status !== "COMPLETED" && payment.status !== "FAILED") return nothing;
    const depositId = payment.metadata?.depositId;
    if (!depositId) return nothing;
    const eventData: PawaPayEventData = { id: depositId, refundId: id, amount: Number(payment.amount), currency: payment.currency, status: payment.status === "FAILED" ? "failed" : "refunded" };
    if (payment.status === "FAILED") eventData.error = this.failureText(payment.failureReason, "The refund failed.");
    return { success: true, shouldProcess: true, eventType: payment.status === "FAILED" ? "refund.failed" : "refund.completed", eventId: `refund:${id}`, eventData };
  }

  classifyWebhookEvent(eventType: string): WebhookEventClassification {
    if (eventType === "deposit.completed") return { action: "donation", status: "complete" };
    if (eventType === "refund.completed") return { action: "donation", status: "refunded" };
    return { action: "ignore" };
  }

  getRefund(eventData: PawaPayEventData): GatewayRefund | null {
    const amount = Number(eventData.amount);
    if (!eventData.refundId || !(amount > 0)) throw new Error(`PawaPay refund on ${eventData.id} has no amount`);
    return { id: eventData.refundId, amount };
  }

  // The registration does not exist until checkout has the payment, so there is no id here; checkout credits it.
  getRegistrationPayment(eventData: PawaPayEventData): GatewayRegistrationPayment | null {
    if (eventData.purpose !== "registration") return null;
    return { transactionId: String(eventData.id || ""), amount: Number(eventData.amount), currency: eventData.currency, method: "mobile_money" };
  }

  async logEvent(churchId: string, _event: unknown, eventData: PawaPayEventData, repos: GivingRepos): Promise<void> {
    const log: EventLog = {
      id: "",
      churchId,
      provider: "PawaPay",
      providerId: eventData.refundId ? `refund:${eventData.refundId}` : `deposit:${eventData.id}`,
      eventType: eventData.refundId ? (eventData.status === "failed" ? "refund.failed" : "refund.completed") : "deposit.completed",
      status: eventData.status || "",
      message: eventData.error || "",
      created: new Date(eventData.paidAt || Date.now()),
      resolved: false
    };
    await repos.eventLog.save(log);
  }

  async logDonation(_config: GatewayConfig, churchId: string, eventData: PawaPayEventData, repos: GivingRepos, status: "pending" | "complete" | "failed" = "complete") {
    const transactionId = String(eventData.id || "");
    // What the donor chose when the payment started; the callback itself carries none of it.
    const intent = await repos.eventLog.loadMobilePayment(churchId, transactionId);
    const amount = Number(eventData.amount);
    const anonymous = intent ? intent.anonymous : eventData.anonymous;
    let funds: FundAllocation[] = intent?.funds?.length ? intent.funds : eventData.funds || [];
    if (!funds.length) {
      const general = await repos.fund.getOrCreateGeneral(churchId);
      funds = general?.id ? [{ id: general.id, amount }] : [];
    }

    const donationDate = await ChurchDateHelper.toChurchDate(churchId, new Date(eventData.paidAt || Date.now()));
    const batch: DonationBatch = await repos.donationBatch.getOrCreateCurrent(churchId, donationDate);
    const donation: Donation = {
      churchId,
      batchId: batch.id,
      personId: anonymous ? undefined : intent?.personId || eventData.person?.id || undefined,
      transactionId,
      donationDate,
      amount,
      currency: eventData.currency?.toLowerCase(),
      method: "Mobile Money",
      methodDetails: `${this.networkLabel(eventData.network)} ****${eventData.phoneLast4 || ""}`,
      memo: intent?.notes || eventData.notes || undefined,
      notes: `PawaPay ref: ${transactionId}${eventData.receipt ? `, network ref: ${eventData.receipt}` : ""}`,
      status
    };
    const fundDonations = funds
      .filter((f) => f.fundId || f.id)
      .map((f) => ({ churchId, fundId: f.fundId || f.id, amount: Number(f.amount || 0) } as FundDonation));
    return await repos.donation.saveOnce(donation, fundDonations);
  }

  // MTN_MOMO_ZMB -> MTN MOMO
  private networkLabel(code?: string): string {
    return String(code || "Mobile Money").replace(/_[A-Z]{3}$/, "").replace(/_OAPI$/, "").replace(/_/g, " ");
  }

  async updateDonationStatus(churchId: string, transactionId: string, status: "pending" | "complete" | "failed" | "refunded", repos: GivingRepos): Promise<void> {
    await repos.donation.updateStatus(churchId, transactionId, status);
  }

  // Refunds run in the background. Most finish within seconds, so wait a little; a slower one is marked when its callback arrives.
  async refundCharge(config: GatewayConfig, transactionId: string, options?: RefundOptions): Promise<RefundResult> {
    const refundId = options?.idempotencyKey ? this.uuidFrom(options.idempotencyKey) : crypto.randomUUID();
    try {
      // PawaPay must be told the amount, and in the deposit's own currency: the church may have changed its setting since.
      const deposit = await this.loadPayment(config, "deposits", transactionId);
      if (!deposit) return { success: false, error: "This payment was not found at PawaPay." };
      const started = await this.api<PawaPayInitiation>(config, "post", "/refunds", {
        refundId,
        depositId: transactionId,
        amount: this.toAmount(options?.amount || Number(deposit.amount)),
        currency: deposit.currency,
        metadata: [{ depositId: transactionId }, { churchId: config.churchId }]
      });
      if (started?.status === "REJECTED") {
        const reason = started.failureReason || started.rejectionReason;
        // The guide calls this AMOUNT_TOO_LARGE, but PawaPay answers INVALID_AMOUNT.
        const tooMuch = !options?.amount && reason?.failureCode === "INVALID_AMOUNT";
        return { success: false, error: this.failureText(tooMuch ? { failureCode: "AMOUNT_TOO_LARGE" } : reason, "PawaPay refused this refund. Check the payment in your PawaPay dashboard.") };
      }
    } catch (e) {
      console.error("PawaPay refundCharge error:", this.describeError(e));
      if (!paymentOutcomeUnknown(e)) return { success: false, error: this.failureText((e as PawaPayError)?.response?.data?.failureReason, "PawaPay refused this refund.") };
      // It may have arrived; ask below before saying anything.
    }
    let known = false;
    for (let i = 0; i < PawaPayGatewayProvider.refundPolls; i++) {
      await new Promise((resolve) => setTimeout(resolve, PawaPayGatewayProvider.refundPollMs));
      const refund = await this.loadPayment(config, "refunds", refundId).catch((): undefined => undefined);
      if (refund) known = true;
      if (refund?.status === "COMPLETED") return { success: true, refundId };
      if (refund?.status === "FAILED") return { success: false, error: this.failureText(refund.failureReason, "The refund failed. Please check your PawaPay dashboard.") };
      if (refund === null && !known && i >= 2) return { success: false, error: "The refund did not reach PawaPay. Please try again." };
    }
    return { success: true, pending: true, refundId };
  }

  // The same key always names the same refund, so a repeat is ignored by PawaPay.
  private uuidFrom(key: string): string {
    const h = crypto.createHash("sha256").update(key).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  // PawaPay publishes no rates and agrees them per church, so the default is no fee until the church enters its own.
  async calculateFees(amount: number, churchId: string, currency?: string): Promise<number> {
    let percent = 0;
    let fixed = 0;
    if (churchId) {
      try {
        const { data } = await Axios.get(Environment.membershipApi + "/settings/public/" + churchId);
        percent = Number(data?.transFeeMobile) / 100 || 0;
        fixed = Number(data?.flatRateMobile) || 0;
      } catch { /* no fee */ }
    }
    percent = Math.min(Math.max(percent, 0), 0.99);
    const fee = Math.round(((amount + fixed) / (1 - percent) - amount) * 100) / 100;
    return WHOLE_AMOUNT_CURRENCIES.includes((currency || "").toLowerCase()) ? Math.ceil(fee) : fee;
  }

  async createSubscription(): Promise<SubscriptionResult> {
    throw new Error("PawaPay does not support recurring gifts");
  }

  async updateSubscription(): Promise<SubscriptionResult> {
    throw new Error("PawaPay does not support recurring gifts");
  }

  async cancelSubscription(): Promise<void> {
    throw new Error("PawaPay does not support recurring gifts");
  }

  async pauseSubscription(): Promise<void> {
    throw new Error("PawaPay does not support recurring gifts");
  }

  async resumeSubscription(): Promise<void> {
    throw new Error("PawaPay does not support recurring gifts");
  }

  async getCustomerPaymentMethods(): Promise<GatewayObject[]> {
    return [];
  }
}
