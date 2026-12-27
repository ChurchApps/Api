import express from "express";
import Axios from "axios";
import { PayPalHelper, PayPalEventData, PayPalMoney, PayPalVaultToken, PayPalWebhookBody } from "../PayPalHelper.js";
import { Environment } from "../Environment.js";
import type { Customer } from "../../../modules/giving/models/index.js";
import {
  IGatewayProvider, WebhookResult, ChargeResult, SubscriptionResult, GatewayConfig, ProviderCapabilities, WebhookEventClassification, GivingRepos,
  GatewayAttachBody, LocalMethodRecord, GatewayPaymentRequest, GatewaySubscriptionUpdate, GatewayOrderRequest, GatewayObject, NormalizedPaymentMethod,
  GatewayAttachOptions, GatewayPlanRequest, GatewayRegistrationPayment, GatewayRefund
} from "./IGatewayProvider.js";

export class PayPalGatewayProvider implements IGatewayProvider {
  readonly name = "paypal";
  // Captures are money-in-hand at charge time; there is no later settlement webhook flow.
  readonly logsDonationsImmediately = true;
  readonly recreatesMissingCustomers = true;

  readonly capabilities: ProviderCapabilities = {
    supportsOneTimePayments: true,
    supportsSubscriptions: true,
    supportsVault: true,
    supportsACH: false,
    supportsRefunds: false,
    supportsPartialRefunds: false,
    supportsWebhooks: true,
    supportsOrders: true,
    supportedPaymentMethods: ["paypal", "card", "venmo", "pay_later"],
    supportedCurrencies: [
      "usd", "eur", "gbp", "cad", "aud", "jpy", "mxn", "nzd", "sgd"
    ],
    requiresPlansForSubscriptions: true,
    requiresCustomerForSubscription: false,
    supportsInstantCapture: true,
    supportsManualCapture: true,
    supportsSCA: true,
    maxRefundWindow: 180,
    minTransactionAmount: 100, // $1.00
    maxTransactionAmount: 1000000, // $10,000.00
    notes: ["Subscriptions require Billing Plans", "Order APIs power PayPal smart buttons"]
  };

  classifyWebhookEvent(eventType: string): WebhookEventClassification {
    if (eventType === "PAYMENT.CAPTURE.COMPLETED") return { action: "donation", status: "complete" };
    if (eventType === "PAYMENT.CAPTURE.REFUNDED" || eventType === "PAYMENT.CAPTURE.REVERSED") return { action: "donation", status: "refunded" };
    if (eventType === "BILLING.SUBSCRIPTION.CANCELLED") return { action: "cancel-subscription" };
    return { action: "ignore" };
  }

  // The resource of a refund event is the refund. Its amount is what this refund sent back; the breakdown has the total so far.
  getRefund(eventData: PayPalEventData): GatewayRefund | null {
    const amount = Number((eventData.amount as PayPalMoney)?.value);
    const total = Number(eventData.seller_payable_breakdown?.total_refunded_amount?.value);
    if (!(amount > 0) && !(total > 0)) throw new Error(`PayPal refund ${eventData.id} has no amount`);
    return { id: eventData.id || "", amount: amount > 0 ? amount : undefined, total: total > 0 ? total : undefined };
  }

  // Orders made for a registration carry an empty fund list. Checkout captures the order and credits the registration.
  getRegistrationPayment(eventData: PayPalEventData): GatewayRegistrationPayment | null {
    if (eventData.custom_id !== "[]") return null;
    const amount = eventData.amount as PayPalMoney;
    return { transactionId: eventData.id || "", amount: Number(amount?.value || 0), currency: amount?.currency_code };
  }

  // The attach flow keys saved methods to the provider-scoped customer, not the request-supplied id.
  async resolveCustomerForAttach(config: GatewayConfig, personId: string | undefined, _requestCustomerId: string | undefined, repos: GivingRepos): Promise<string | undefined> {
    if (!personId) return undefined;
    const providerCustomer = await repos.customer.loadByPersonAndProvider(config.churchId, personId, this.name);
    return providerCustomer?.id || undefined;
  }

  buildLocalMethodRecord(pm: PayPalVaultToken, body: GatewayAttachBody, tokenId: string): LocalMethodRecord | null {
    const paymentSource = pm?.payment_source || {};
    const card = paymentSource.card as { last4?: string; brand?: string } | undefined;
    const paypalSource = paymentSource.paypal as { email_address?: string } | undefined;
    const methodType = card ? "card" : paypalSource ? "paypal" : typeof pm?.type === "string" ? pm.type : "token";
    const displayName = card
      ? `${(card.brand || "Card").toUpperCase()} •••• ${card.last4 ?? ""}`.trim()
      : paypalSource?.email_address || `PayPal token ${tokenId.substring(0, 6)}...`;
    return {
      methodType,
      displayName,
      metadata: { status: pm?.status, brand: pm?.card_type || body?.cardBrand, last4: pm?.last_4 || body?.cardLast4 || "" }
    };
  }

  async createWebhookEndpoint(config: GatewayConfig, webhookUrl: string): Promise<{ id: string }> {
    const webhook = await PayPalHelper.createWebhookEndpoint(config.publicKey, config.privateKey, webhookUrl);
    return { id: webhook.id };
  }

  async deleteWebhooksByChurchId(config: GatewayConfig, churchId: string): Promise<void> {
    await PayPalHelper.deleteWebhooksByChurchId(config.publicKey, config.privateKey, churchId);
  }

  async verifyWebhookSignature(config: GatewayConfig, headers: express.Request["headers"], received: string | Buffer | PayPalWebhookBody): Promise<WebhookResult> {
    try {
      const rawBody = PayPalGatewayProvider.rawText(received);
      // Parsed first, so only well-formed JSON is ever placed in the verification request.
      const body = JSON.parse(rawBody) as PayPalWebhookBody;
      await PayPalHelper.verifySignature(config.publicKey, config.privateKey, config.webhookKey, headers, rawBody);
      const eventData = body.resource;
      // A refund names the capture it came from, the id the gift is stored under, only in its "up" link.
      if (eventData && this.classifyWebhookEvent(body.event_type || "").status === "refunded") {
        const capture = eventData.links?.find((l) => l.rel === "up")?.href?.match(/\/captures\/([^/?]+)/)?.[1];
        if (capture) eventData.charge = capture;
      }

      return {
        success: true,
        shouldProcess: true,
        eventType: body.event_type,
        eventData,
        eventId: body.id
      };
    } catch (e) {
      console.warn("PayPal webhook not verified:", (e as Error)?.message);
      return { success: false, shouldProcess: false };
    }
  }

  // The webhook route keeps the body as it arrived: a Buffer from the local server, text on Lambda.
  private static rawText(body: string | Buffer | PayPalWebhookBody): string {
    return Buffer.isBuffer(body) || typeof body === "string" ? body.toString() : JSON.stringify(body ?? {});
  }

  async processCharge(config: GatewayConfig, donationData: GatewayPaymentRequest): Promise<ChargeResult> {
    const capture = await PayPalHelper.captureOrder(config.publicKey, config.privateKey, donationData.id);
    const eventData = capture.purchase_units?.[0]?.payments?.captures?.[0] || capture;

    if (eventData?.status !== "COMPLETED") {
      return { success: false, transactionId: eventData?.id || "", data: { error: `PayPal capture ${String(eventData?.status || "failed").toLowerCase()}` } };
    }
    // The order amount is set client-side at create-order, so the requested amount is only trusted when the capture agrees.
    const amount = eventData.amount as PayPalMoney;
    const captured = parseFloat(amount?.value ?? "NaN");
    if (!Number.isFinite(captured) || Math.round(captured * 100) !== Math.round(Number(donationData.amount) * 100)) {
      console.error("PayPal capture amount mismatch", { captureId: eventData.id, captured: amount?.value, requested: donationData.amount });
      return { success: false, transactionId: eventData.id || "", data: { error: "Captured amount does not match the donation amount" } };
    }
    // Registration prices are in the gateway's currency, so the same number in another one is not the same price.
    if (donationData.registration && (amount?.currency_code || "").toLowerCase() !== (donationData.currency || "").toLowerCase()) {
      console.error("PayPal capture currency mismatch", { captureId: eventData.id, captured: amount?.currency_code, requested: donationData.currency });
      return { success: false, transactionId: eventData.id || "", data: { error: "Captured currency does not match the registration currency" } };
    }
    const data: PayPalEventData = { ...eventData, currency: amount?.currency_code };
    return {
      success: true,
      transactionId: eventData.id || "",
      data
    };
  }

  async createSubscription(config: GatewayConfig, subscriptionData: GatewayPaymentRequest): Promise<SubscriptionResult> {
    const payPalSub = await PayPalHelper.getSubscriptionDetails(config.publicKey, config.privateKey, subscriptionData.id);

    return {
      success: !!payPalSub,
      subscriptionId: payPalSub?.id || "",
      data: payPalSub
    };
  }

  async updateSubscription(config: GatewayConfig, subscriptionData: GatewaySubscriptionUpdate): Promise<SubscriptionResult> {
    const payPalSub = await PayPalHelper.updateSubscription(config.publicKey, config.privateKey, subscriptionData);

    return {
      success: !!payPalSub,
      subscriptionId: payPalSub?.id || "",
      data: payPalSub
    };
  }

  async cancelSubscription(config: GatewayConfig, subscriptionId: string, reason?: string): Promise<void> {
    await PayPalHelper.cancelSubscription(config.publicKey, config.privateKey, subscriptionId, reason);
  }

  async pauseSubscription(_config: GatewayConfig, _subscriptionId: string): Promise<void> {
    throw new Error("PayPal does not support subscription pausing");
  }

  async resumeSubscription(_config: GatewayConfig, _subscriptionId: string): Promise<void> {
    throw new Error("PayPal does not support subscription resuming");
  }

  async calculateFees(amount: number, churchId: string): Promise<number> {
    let customFixedFee: number | null = null;
    let customPercentFee: number | null = null;

    if (churchId) {
      const response = await Axios.get(Environment.membershipApi + "/settings/public/" + churchId);
      const data = response.data;
      if (data?.flatRatePayPal != null && data.flatRatePayPal !== "") {
        customFixedFee = +data.flatRatePayPal;
      }
      if (data?.transFeePayPal != null && data.transFeePayPal !== "") {
        customPercentFee = +data.transFeePayPal / 100;
      }
    }

    const fixedFee = customFixedFee ?? 0.3;
    const fixedPercent = customPercentFee ?? 0.029;
    return Math.round(((amount + fixedFee) / (1 - fixedPercent) - amount) * 100) / 100;
  }

  async logEvent(churchId: string, event: string | Buffer | PayPalWebhookBody, eventData: PayPalEventData, repos: GivingRepos): Promise<void> {
    const parsed = Buffer.isBuffer(event) || typeof event === "string" ? JSON.parse(event.toString()) as PayPalWebhookBody : event;
    await PayPalHelper.logEvent(churchId, parsed, eventData, repos);
  }

  async createProduct(_config: GatewayConfig, churchId: string): Promise<string> {
    // PayPal doesn't require product creation like Stripe, return a placeholder
    return `paypal-product-${churchId}`;
  }

  async logDonation(config: GatewayConfig, churchId: string, eventData: PayPalEventData, repos: GivingRepos, _status?: "pending" | "complete") {
    return await PayPalHelper.logDonation(config.publicKey, config.privateKey, churchId, eventData, repos);
  }

  // PayPal-specific functionality
  async generateClientToken(config: GatewayConfig): Promise<string> {
    return await PayPalHelper.generateClientToken(config.publicKey, config.privateKey);
  }

  async createOrder(config: GatewayConfig, orderData: GatewayOrderRequest) {
    return await PayPalHelper.createOrder(config.publicKey, config.privateKey, orderData);
  }

  // PayPal Vault customer and payment method management
  async createCustomer(config: GatewayConfig, email: string, name: string): Promise<string> {
    const settings = (config.settings ?? {}) as Record<string, unknown>;
    return await PayPalHelper.createVaultCustomer(config.publicKey, config.privateKey, {
      email,
      name,
      returnUrl: typeof settings.returnUrl === "string" ? settings.returnUrl : undefined,
      cancelUrl: typeof settings.cancelUrl === "string" ? settings.cancelUrl : undefined
    });
  }

  async getCustomerSubscriptions(_config: GatewayConfig, _customerId: string): Promise<GatewayObject[]> {
    // PayPal doesn't provide a direct API to list subscriptions by customer
    // This would need to be tracked in the database
    return [];
  }

  async getCustomerPaymentMethods(config: GatewayConfig, customer: Customer | string) {
    const customerId = typeof customer === "string" ? customer : customer?.id;
    if (!customerId) {
      throw new Error("PayPal customer id is required to list payment methods");
    }
    return await PayPalHelper.listVaultPaymentMethods(config.publicKey, config.privateKey, customerId);
  }

  async listNormalizedPaymentMethods(config: GatewayConfig, customer: Customer | string, repos: GivingRepos): Promise<NormalizedPaymentMethod[]> {
    const raw = await this.getCustomerPaymentMethods(config, customer);
    if (!Array.isArray(raw)) return [];
    const customerId = typeof customer === "string" ? customer : customer?.id;
    const stored = await repos.gatewayPaymentMethod.loadByCustomer(config.churchId, config.gatewayId, customerId);
    const lookup = new Map(stored.map((record) => [record.externalId, record]));
    return raw.map((method) => {
      const record = lookup.get(method?.id);
      return {
        id: method.id,
        type: "paypal",
        provider: this.name,
        name: record?.displayName || "PayPal",
        email: method.email,
        customerId: record?.customerId || customerId,
        gatewayId: config.gatewayId
      };
    });
  }

  async attachPaymentMethod(config: GatewayConfig, paymentMethodId: string, options: GatewayAttachOptions) {
    const customerId = typeof options?.customer === "string" ? options.customer : options?.customer?.id;
    if (!customerId) {
      throw new Error("PayPal payment method attachment requires a customer identifier");
    }
    return await PayPalHelper.createVaultPaymentMethod(config.publicKey, config.privateKey, {
      customerId,
      token: paymentMethodId
    });
  }

  async detachPaymentMethod(config: GatewayConfig, paymentMethodId: string): Promise<GatewayObject> {
    await PayPalHelper.deleteVaultPaymentMethod(config.publicKey, config.privateKey, paymentMethodId);
    return { success: true };
  }

  async updateCard(): Promise<never> {
    // PayPal Vault doesn't support direct card updates
    // Users need to add a new payment method and remove the old one
    throw new Error("PayPal does not support direct card updates. Please add a new payment method and remove the old one.");
  }

  async createBankAccount(): Promise<never> {
    throw new Error("PayPal does not support bank account creation through this API");
  }

  async updateBank(): Promise<never> {
    throw new Error("PayPal does not support bank account updates");
  }

  async verifyBank(): Promise<never> {
    throw new Error("PayPal does not support bank account verification through this API");
  }

  async deleteBankAccount(): Promise<never> {
    throw new Error("PayPal does not support bank account deletion through this API");
  }

  // PayPal-specific methods for subscription plans
  async createSubscriptionPlan(config: GatewayConfig, planData: GatewayPlanRequest): Promise<string> {
    // Create product if it doesn't exist
    let productId = config.productId;
    if (!productId) {
      productId = await PayPalHelper.createProduct(config.publicKey, config.privateKey, {
        name: planData.productName || "Church Donation",
        description: planData.productDescription || "Recurring donation to church",
        category: "NONPROFIT"
      });
    }

    // Create subscription plan with the amount
    return await PayPalHelper.createSubscriptionPlan(config.publicKey, config.privateKey, {
      productId,
      name: planData.name || `Donation Plan $${planData.amount}`,
      amount: planData.amount,
      currency: planData.currency || "USD",
      interval: planData.interval || "MONTH",
      intervalCount: planData.intervalCount || 1
    });
  }

  async createSubscriptionWithPlan(config: GatewayConfig, subscriptionData: GatewayPaymentRequest): Promise<SubscriptionResult> {
    const paypalSub = await PayPalHelper.createSubscriptionWithVault(config.publicKey, config.privateKey, subscriptionData);

    return {
      success: !!paypalSub,
      subscriptionId: paypalSub?.id || "",
      data: paypalSub
    };
  }
}
