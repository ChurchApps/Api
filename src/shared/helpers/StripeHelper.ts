import Stripe from "stripe";
import { Customer, Donation, DonationBatch, EventLog, FundDonation, PaymentDetails } from "../../modules/giving/models/index.js";
import { ChurchDateHelper } from "./ChurchDateHelper.js";
import type { Repos } from "../../modules/giving/repositories/Repos.js";
import type { FundAllocation, GatewaySubscriptionUpdate, StripeCustomerPaymentMethods, StripeEventObject } from "./gateways/IGatewayProvider.js";

export interface StripeSubscriptionInput {
  payment_method_id?: string;
  amount: number;
  currency?: string;
  customer: string;
  type?: string;
  billing_cycle_anchor?: number;
  proration_behavior?: string;
  interval?: Stripe.SubscriptionCreateParams.Item.PriceData.Recurring;
  metadata?: Stripe.MetadataParam;
  productId?: string;
}

// Stripe takes and reports these in whole units, not cents
const STRIPE_ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"
]);

// Paused gifts resume on the same method, so they count too.
const LIVE_SUBSCRIPTION_STATUSES = new Set<string>(["active", "trialing", "past_due", "unpaid", "paused"]);

// Pinned to the installed SDK's version. Webhook endpoints are created with it too, or their events arrive in the account's own version.
export const STRIPE_API_VERSION = "2025-02-24.acacia";

export class StripeHelper {
  static donate = async (secretKey: string, payment: PaymentDetails, idempotencyKey?: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    if (STRIPE_ZERO_DECIMAL_CURRENCIES.has((payment.currency || "").toLowerCase())) {
      payment.amount = Math.round(payment.amount * 1);
    } else {
      payment.amount = Math.trunc(Math.round(payment.amount * 100));
    }
    payment.currency = payment?.currency;
    // Use Payment Intents for all payment types (cards and ACH bank accounts)
    if (payment?.payment_method) return idempotencyKey ? await stripe.paymentIntents.create(payment, { idempotencyKey }) : await stripe.paymentIntents.create(payment);
    // Legacy source-based payments (deprecated - will be removed after migration)
    if (payment?.source) return idempotencyKey ? await stripe.charges.create(payment, { idempotencyKey }) : await stripe.charges.create(payment);
  };

  static createSubscription = async (secretKey: string, donationData: StripeSubscriptionInput, idempotencyKey?: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const { customer, metadata, productId, interval, amount, payment_method_id, type, billing_cycle_anchor, currency } = donationData;

    const currencyLower = (currency || "usd").toLowerCase();
    const unitAmount = STRIPE_ZERO_DECIMAL_CURRENCIES.has(currencyLower) ? Math.round(amount * 1) : Math.trunc(Math.round(amount * 100));

    const subscriptionData: Stripe.SubscriptionCreateParams = {
      customer,
      metadata,
      items: [
        {
          price_data: {
            currency: currencyLower,
            product: productId,
            recurring: interval,
            unit_amount: unitAmount
          }
        }
      ],
      proration_behavior: "none"
    };
    // billing_cycle_anchor: (billing_cycle_anchor && billing_cycle_anchor > new Date().getTime()) ? billing_cycle_anchor / 1000 : "now",
    if (billing_cycle_anchor && billing_cycle_anchor > new Date().getTime()) subscriptionData.billing_cycle_anchor = billing_cycle_anchor / 1000;
    // Use default_payment_method for both card and bank account types
    // (default_source is deprecated for ACH)
    if (type === "card" || type === "bank") subscriptionData.default_payment_method = payment_method_id;
    return idempotencyKey ? await stripe.subscriptions.create(subscriptionData, { idempotencyKey }) : await stripe.subscriptions.create(subscriptionData);
  };

  static updateSubscription = async (secretKey: string, sub: GatewaySubscriptionUpdate) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    // Use default_payment_method for all payment types (default_source is deprecated)
    const paymentMethod: Stripe.SubscriptionUpdateParams = { default_payment_method: sub.default_payment_method || null };

    // Preserve currency from existing subscription (price or plan)
    const existingPrice = sub.items?.data?.[0]?.price;
    const currency = (existingPrice?.currency || sub.plan?.currency || "usd").toLowerCase();

    // unit_amount from Stripe is already in cents (or whole for zero-decimal); keep as-is
    const planAmount = sub.plan?.unit_amount ?? sub.plan?.amount;
    const unitAmount = typeof planAmount === "number" ? Math.round(planAmount) : Math.trunc(Math.round((sub.plan?.amount || 0) * 100));

    const priceData = {
      items: [
        {
          id: sub.items.data[0].id,
          price_data: {
            product: sub.plan.product,
            unit_amount: unitAmount,
            currency: currency,
            recurring: {
              interval: sub.plan.interval,
              interval_count: sub.plan.interval_count
            }
          }
        }
      ]
    };
    return await stripe.subscriptions.update(sub.id, { ...paymentMethod, ...priceData });
  };

  static deleteSubscription = async (secretKey: string, subscriptionId: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.subscriptions.cancel(subscriptionId);
  };

  static pauseSubscription = async (secretKey: string, subscriptionId: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.subscriptions.update(subscriptionId, { pause_collection: { behavior: "void" } });
  };

  static resumeSubscription = async (secretKey: string, subscriptionId: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.subscriptions.update(subscriptionId, { pause_collection: null });
  };

  static getCustomerSubscriptions = async (secretKey: string, customerId: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.subscriptions.list({ customer: customerId });
  };

  // Live subscriptions charged to the method, including ones that fall back to the customer's default.
  static getActiveSubscriptionIdsUsingMethod = async (secretKey: string, customerId: string, paymentMethodId: string): Promise<string[]> => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const subs = await stripe.subscriptions.list({ customer: customerId, limit: 100 });
    const live = subs.data.filter((s) => LIVE_SUBSCRIPTION_STATUSES.has(s.status));
    const idOf = (ref: string | { id: string } | null | undefined) => (typeof ref === "string" ? ref : ref?.id) || null;
    let customerDefaults: (string | null)[] | null = null;
    const ids: string[] = [];
    for (const sub of live) {
      const own = idOf(sub.default_payment_method) || idOf(sub.default_source);
      if (own) {
        if (own === paymentMethodId) ids.push(sub.id);
        continue;
      }
      if (!customerDefaults) {
        const customer = await stripe.customers.retrieve(customerId);
        customerDefaults = customer.deleted ? [] : [idOf((customer as Stripe.Customer).invoice_settings?.default_payment_method), idOf((customer as Stripe.Customer).default_source)];
      }
      if (customerDefaults.includes(paymentMethodId)) ids.push(sub.id);
    }
    return ids;
  };

  static getCharge = async (secretKey: string, chargeId: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.charges.retrieve(chargeId);
  };

  static createProduct = async (secretKey: string, churchId: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const product = await stripe.products.create({ name: "Donation", metadata: { churchId } });
    return product.id;
  };

  static createCustomer = async (secretKey: string, email: string, name: string) => {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const customer = await stripe.customers.create({ email, name });
    return customer.id;
  };

  static async addCard(secretKey: string, customerId: string, paymentMethod: string | Stripe.CustomerCreateSourceParams) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    // If paymentMethod is a string (token/payment method ID), attach it
    if (typeof paymentMethod === "string") {
      return await stripe.paymentMethods.attach(paymentMethod, { customer: customerId });
    }
    // Legacy support for source objects (will be deprecated)
    return await stripe.customers.createSource(customerId, paymentMethod);
  }

  static async createSetupIntent(secretKey: string, customerId?: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const params: Stripe.SetupIntentCreateParams = {
      usage: "on_session",
      automatic_payment_methods: { enabled: true }
    };
    if (customerId) params.customer = customerId;
    return await stripe.setupIntents.create(params);
  }

  // CAD gateways use Canadian pre-authorized debit (acss_debit); everything else is US ACH.
  static bankMethodType(currency?: string): "us_bank_account" | "acss_debit" {
    return currency?.toLowerCase() === "cad" ? "acss_debit" : "us_bank_account";
  }

  // instantOnly: a guest has no saved account to come back to, so a microdeposit verification days later can never finish their gift.
  static async createACHSetupIntent(secretKey: string, customerId: string, currency?: string, instantOnly = false) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const verification = instantOnly ? { verification_method: "instant" as const } : {};
    if (StripeHelper.bankMethodType(currency) === "acss_debit") {
      return await stripe.setupIntents.create({
        customer: customerId,
        payment_method_types: ["acss_debit"],
        // default_for makes the mandate cover subscriptions/invoices automatically; one-off PaymentIntents pass the mandate id (see findAcssMandate)
        payment_method_options: { acss_debit: { currency: "cad", mandate_options: { default_for: ["invoice", "subscription"] }, ...verification } }
      });
    }
    return await stripe.setupIntents.create({
      customer: customerId,
      payment_method_types: ["us_bank_account"],
      payment_method_options: { us_bank_account: { financial_connections: { permissions: ["payment_method"] }, ...verification } }
    });
  }

  static async findAcssMandate(secretKey: string, customerId: string, paymentMethodId: string): Promise<string | undefined> {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const list = await stripe.setupIntents.list({ customer: customerId, payment_method: paymentMethodId, limit: 10 });
    const si = list.data.find(s => s.status === "succeeded" && s.mandate);
    return si ? String(typeof si.mandate === "string" ? si.mandate : si.mandate?.id) : undefined;
  }

  // Retrieve a SetupIntent by ID
  static async getSetupIntent(secretKey: string, setupIntentId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.setupIntents.retrieve(setupIntentId);
  }

  // Retrieve a PaymentIntent by ID (for webhook handling)
  static async getPaymentIntent(secretKey: string, paymentIntentId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.paymentIntents.retrieve(paymentIntentId);
  }

  static async cancelPaymentIntent(secretKey: string, paymentIntentId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.paymentIntents.cancel(paymentIntentId);
  }

  static async createPaymentMethod(secretKey: string, paymentMethodData: Stripe.PaymentMethodCreateParams) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.paymentMethods.create(paymentMethodData);
  }

  static async registerPaymentMethodDomain(secretKey: string, domainName: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const existing = await stripe.paymentMethodDomains.list({ domain_name: domainName, limit: 1 });
    if (existing.data.length > 0) return { id: existing.data[0].id, created: false };
    const created = await stripe.paymentMethodDomains.create({ domain_name: domainName });
    return { id: created.id, created: true };
  }

  static async confirmSetupIntent(secretKey: string, setupIntentId: string, paymentMethodId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.setupIntents.confirm(setupIntentId, { payment_method: paymentMethodId });
  }

  static async updateCard(secretKey: string, paymentMethodId: string, card: Stripe.PaymentMethodUpdateParams) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.paymentMethods.update(paymentMethodId, card);
  }

  static async attachPaymentMethod(secretKey: string, paymentMethodId: string, customer: Stripe.PaymentMethodAttachParams) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.paymentMethods.attach(paymentMethodId, customer);
  }

  static async createBankAccount(secretKey: string, customerId: string, source: Stripe.CustomerCreateSourceParams) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.customers.createSource(customerId, source);
  }

  static async updateBank(secretKey: string, paymentMethodId: string, bankData: Stripe.CustomerUpdateSourceParams, customerId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.customers.updateSource(customerId, paymentMethodId, bankData);
  }

  static async verifyBank(secretKey: string, paymentMethodId: string, amountData: Stripe.CustomerVerifySourceParams, customerId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.customers.verifySource(customerId, paymentMethodId, amountData);
  }

  static async getCustomerPaymentMethods(secretKey: string, customer: Customer): Promise<StripeCustomerPaymentMethods[]> {
    const stripe = StripeHelper.getStripeObj(secretKey);
    // Get modern PaymentMethods (cards and us_bank_account)
    const cards = await stripe.paymentMethods.list({ customer: customer.id, type: "card" });
    const bankPaymentMethods = await stripe.paymentMethods.list({ customer: customer.id, type: "us_bank_account" });
    const padPaymentMethods = await stripe.paymentMethods.list({ customer: customer.id, type: "acss_debit" });
    bankPaymentMethods.data.push(...padPaymentMethods.data);

    // Also check for legacy bank account Sources (for backward compatibility during migration)
    let legacyBanks: Stripe.ApiList<Stripe.CustomerSource> = { data: [], has_more: false, object: "list", url: "" };
    try {
      legacyBanks = await stripe.customers.listSources(customer.id, { object: "bank_account" });
    } catch {
      // Sources API may be deprecated - ignore errors
    }

    return [
      {
        cards,
        banks: bankPaymentMethods,
        legacyBanks,  // Will be empty after full migration
        customer
      }
    ];
  }

  static async detachPaymentMethod(secretKey: string, paymentMethodId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.paymentMethods.detach(paymentMethodId);
  }

  static async deleteBankAccount(secretKey: string, customerId: string, paymentMethodId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.customers.deleteSource(customerId, paymentMethodId);
  }

  static async viewWebhooks(secretKey: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.webhookEndpoints.list({ limit: 1 });
  }

  static async createWebhookEndpoint(secretKey: string, webhookUrl: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.webhookEndpoints.create({ url: webhookUrl, enabled_events: StripeHelper.webhookEvents, api_version: STRIPE_API_VERSION });
  }

  // Changing this list does not touch existing endpoints; see tools/manual/stripe-webhook-events.ts.
  static readonly webhookEvents: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
    "invoice.paid",
    "invoice.payment_failed",
    "payment_intent.processing",  // ACH payments start in processing state
    "payment_intent.succeeded",
    "payment_intent.payment_failed",
    "charge.succeeded",  // Keep for backward compatibility during migration
    "charge.failed",     // Keep for backward compatibility during migration
    "charge.refunded",   // Refunds started from the Stripe dashboard reconcile back to the donation
    "charge.dispute.closed",  // A lost dispute marks the donation refunded
    "customer.subscription.deleted"
  ];

  static async deleteWebhooksByChurchId(secretKey: string, churchId: string) {
    if (churchId.length === 11) {
      const stripe = StripeHelper.getStripeObj(secretKey);
      for await (const h of stripe.webhookEndpoints.list({ limit: 100 })) {
        if (h.url.indexOf(churchId) > -1) await stripe.webhookEndpoints.del(h.id);
      }
    }
  }

  static async verifySignature(secretKey: string, request: { body: string | Buffer }, sig: string, endpointSecret: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.webhooks.constructEvent(request.body, sig, endpointSecret);
  }

  static async getPaymentDetails(secretKey: string, eventData: StripeEventObject) {
    let payment_method_details: Stripe.Charge.PaymentMethodDetails | null | undefined = eventData.payment_method_details;

    // Handle PaymentIntent events (payment_intent.succeeded)
    if (!payment_method_details && eventData.latest_charge) {
      const charge = await this.getCharge(secretKey, eventData.latest_charge);
      payment_method_details = charge.payment_method_details;
    } else if (!payment_method_details && eventData.charge) {
      const charge = await this.getCharge(secretKey, eventData.charge);
      payment_method_details = charge.payment_method_details;
    }

    const methodTypes: Record<string, string> = { ach_debit: "ACH Debit", us_bank_account: "ACH Debit", acss_debit: "PAD", card: "Card" };
    const paymentType = payment_method_details?.type || "card";
    const details = payment_method_details?.[paymentType as keyof Stripe.Charge.PaymentMethodDetails] as { last4?: string | null } | undefined;
    return { method: methodTypes[paymentType] || "Card", methodDetails: details?.last4 || "" };
  }

  // Note: These methods use dependency injection with repository parameters

  static async logEvent(churchId: string, stripeEvent: { id?: string; type?: string }, eventData: StripeEventObject, givingRepos: Repos) {
    const { billing_reason, status, outcome, created, customer } = eventData;
    const failure_message = eventData.failure_message || eventData.last_payment_error?.message;
    let message = billing_reason + " " + status;
    if (!billing_reason) {
      const sellerMessage = outcome?.seller_message || "";
      message = failure_message ? (sellerMessage ? `${failure_message} ${sellerMessage}` : failure_message) : (sellerMessage || status || "unknown");
    }
    const eventLog: EventLog = {
      id: "", // Let the repository create() method generate the ID
      churchId,
      customerId: customer,
      provider: "Stripe",
      providerId: stripeEvent.id, // Store the Stripe event ID here
      eventType: stripeEvent.type,
      status,
      message,
      created: new Date(created * 1000)
    };
    return givingRepos.eventLog.save(eventLog);
  }

  static async logDonation(secretKey: string, churchId: string, eventData: StripeEventObject, givingRepos: Repos, status: "pending" | "complete" | "failed" = "complete") {
    // Handle both Charge events (amount) and PaymentIntent events (amount)
    // PaymentIntent amounts are in cents, same as Charge events
    // amount_due is the failed-invoice case; amount_paid is 0 there.
    const rawAmount = eventData.amount || eventData.amount_paid || eventData.amount_received || eventData.amount_due;
    const amount = this.fromMinorUnits(rawAmount, eventData.currency);

    const customerData = await givingRepos.customer.load(churchId, eventData.customer);
    const personId = customerData?.personId;
    const { method, methodDetails } = await this.getPaymentDetails(secretKey, eventData);
    const donationDate = await ChurchDateHelper.toChurchDate(churchId, new Date(eventData.created * 1000));
    const batch: DonationBatch = await givingRepos.donationBatch.getOrCreateCurrent(churchId, donationDate);

    // Store a card gift under its PaymentIntent id whichever of charge.succeeded / payment_intent.succeeded
    // arrives first, so the second event finds the row. Invoices and legacy charges keep their own id.
    const transactionId = this.getTransactionId(eventData);

    const donationData: Donation = {
      batchId: batch.id,
      amount,
      currency: eventData.currency,
      churchId,
      personId,
      method,
      methodDetails,
      donationDate,
      // Subscriptions created before the memo split carry the donor memo as metadata.notes.
      memo: eventData?.metadata?.memo ?? eventData?.metadata?.notes,
      status,
      transactionId
    };

    // Get funds from metadata, subscription, or fallback to general fund
    // PaymentIntent metadata is in eventData.metadata, same as Charge
    let funds: FundAllocation[] = [];
    const subscriptionId = this.getSubscriptionId(eventData);
    if (eventData.metadata?.funds) {
      funds = JSON.parse(eventData.metadata.funds);
    } else if (subscriptionId && givingRepos.subscriptionFunds) {
      funds = await givingRepos.subscriptionFunds.loadForSubscriptionLog(churchId, subscriptionId);
    }

    // If no funds found, allocate entire amount to general fund
    if (!funds || funds.length === 0) {
      const generalFund = await givingRepos.fund.getOrCreateGeneral(churchId);
      funds = [{ id: generalFund.id, amount }];
    }

    const fundDonations: FundDonation[] = funds.map((fund) => {
      const fundId = (fund?.subscriptionId && fund.subscriptionId !== "") ? fund.fundId : fund.id;
      return { churchId, amount: fund.amount, fundId: fundId };
    });
    await givingRepos.donation.saveOnce(donationData, fundDonations);
    return fundDonations;
  }

  static async updateDonationStatus(churchId: string, transactionId: string, status: "pending" | "complete" | "failed" | "refunded", givingRepos: Repos) {
    await givingRepos.donation.updateStatus(churchId, transactionId, status);
  }

  static async createRefund(secretKey: string, params: Stripe.RefundCreateParams, idempotencyKey?: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return idempotencyKey ? await stripe.refunds.create(params, { idempotencyKey }) : await stripe.refunds.create(params);
  }

  static getTransactionId(eventData: StripeEventObject): string | undefined {
    return eventData.object === "charge" && eventData.payment_intent ? eventData.payment_intent : eventData.id;
  }

  // The subscription an invoice bills, in the shape of either API version.
  static getSubscriptionId(eventData: StripeEventObject): string | undefined {
    const subscription: string | { id?: string } | undefined = eventData.subscription
      || eventData.parent?.subscription_details?.subscription
      || eventData.lines?.data?.find((l) => l.parent?.subscription_item_details?.subscription)?.parent?.subscription_item_details?.subscription;
    return typeof subscription === "string" ? subscription : subscription?.id;
  }

  // A charge or PaymentIntent of a recurring gift; its invoice event records the gift. "Basil" API versions dropped
  // PaymentIntent.invoice, so there the description ("Subscription update") is the only marker left.
  static isSubscriptionPayment(eventData: StripeEventObject): boolean {
    return !!(eventData.invoice || eventData.subscription || eventData.description?.toLowerCase().includes("subscription"));
  }

  static fromMinorUnits(amount: number, currency?: string): number {
    return STRIPE_ZERO_DECIMAL_CURRENCIES.has((currency || "").toLowerCase()) ? amount : amount / 100;
  }

  static toMinorUnits(amount: number, currency?: string): number {
    return STRIPE_ZERO_DECIMAL_CURRENCIES.has((currency || "").toLowerCase()) ? Math.round(amount) : Math.trunc(Math.round(amount * 100));
  }

  static async voidInvoice(secretKey: string, invoiceId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.invoices.voidInvoice(invoiceId);
  }

  static async payInvoice(secretKey: string, invoiceId: string) {
    const stripe = StripeHelper.getStripeObj(secretKey);
    return await stripe.invoices.pay(invoiceId);
  }

  static async listEvents(secretKey: string, options: {
    startDate: number;
    endDate: number;
    types: string[];
  }): Promise<Stripe.Event[]> {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const allEvents: Stripe.Event[] = [];
    let hasMore = true;
    let startingAfter: string | undefined;

    while (hasMore) {
      const params: Stripe.EventListParams = {
        created: {
          gte: options.startDate,
          lte: options.endDate
        },
        types: options.types,
        limit: 100
      };
      if (startingAfter) params.starting_after = startingAfter;

      const response = await stripe.events.list(params);
      allEvents.push(...response.data);
      hasMore = response.has_more;
      if (response.data.length > 0) {
        startingAfter = response.data[response.data.length - 1].id;
      }
    }

    return allEvents;
  }

  // Unlike events, charges are kept for good.
  static async listCharges(secretKey: string, options: { startDate: number; endDate: number }): Promise<Stripe.Charge[]> {
    const stripe = StripeHelper.getStripeObj(secretKey);
    const charges: Stripe.Charge[] = [];
    let startingAfter: string | undefined;
    let hasMore = true;
    while (hasMore) {
      const params: Stripe.ChargeListParams = { created: { gte: options.startDate, lte: options.endDate }, limit: 100 };
      if (startingAfter) params.starting_after = startingAfter;
      const response = await stripe.charges.list(params);
      charges.push(...response.data);
      startingAfter = response.data[response.data.length - 1]?.id;
      hasMore = response.has_more && !!startingAfter;
    }
    return charges;
  }

  private static getStripeObj = (secretKey: string) => {
    if (!secretKey) {
      throw new Error("Stripe API key is not configured. Please check your gateway settings.");
    }
    return new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION });
  };
}
