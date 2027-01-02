import express from "express";
import type Stripe from "stripe";
import type { Repos } from "../../../modules/giving/repositories/Repos.js";
import type { Customer, Donation, FundDonation } from "../../../modules/giving/models/index.js";

export type { Repos as GivingRepos } from "../../../modules/giving/repositories/Repos.js";

/**
 * Fields shared by provider API objects (charges, subscriptions, saved methods, webhook payloads).
 * Each provider extends this with the fields its API returns.
 */
export interface GatewayObject {
  id?: string;
  status?: string;
  error?: string;
  success?: boolean;
  // ISO currency of a completed charge (Stripe PaymentIntent/Charge carry it).
  currency?: string;
  // Set by the charge path when the donation is already recorded (e.g. a replayed reference).
  alreadyRecorded?: boolean;
}

// Stripe sends a referenced object as its id string unless the field was expanded to the object.
export interface ExpandableRef {
  id?: string;
  toString(): string;
}

// Webhook payload fields the donation webhook route reads, whichever provider sent it.
export interface GatewayWebhookData extends GatewayObject {
  payment_intent?: string;
  latest_charge?: ExpandableRef;
  // A Stripe dispute names its charge here.
  charge?: string;
  // The invoice a Stripe charge or PaymentIntent paid; dropped from API version 2025-03-31 ("Basil") on.
  invoice?: string;
  reference_number?: string;
  transaction?: { id?: string };
  // The merchant order id a gateway echoes back; a Kingdom Funding retry sale sets it to the retried gift's id.
  order_id?: string;
  cancellation_details?: { reason?: string | null };
}

// Fields read from a Stripe Charge, PaymentIntent or Invoice delivered by a webhook or the events API.
export interface StripeEventObject extends GatewayWebhookData {
  object?: string;
  amount?: number;
  amount_paid?: number;
  amount_received?: number;
  amount_due?: number;
  amount_refunded?: number;
  captured?: boolean;
  disputed?: boolean;
  currency?: string;
  customer?: string;
  created?: number;
  payment_intent?: string;
  latest_charge?: string;
  charge?: string;
  invoice?: string;
  subscription?: string;
  description?: string;
  billing_reason?: string;
  failure_message?: string;
  last_payment_error?: { message?: string } | null;
  outcome?: { seller_message?: string };
  // From "Basil" on an invoice names its subscription here instead of in subscription.
  parent?: { subscription_details?: { subscription?: string | { id?: string } } | null } | null;
  lines?: { data?: { parent?: { subscription_item_details?: { subscription?: string } | null } | null }[] };
  metadata?: { funds?: string; memo?: string; notes?: string; registrationId?: string; registrationKind?: string };
  payment_method_details?: Stripe.Charge.PaymentMethodDetails;
}

// A Stripe event as kept for replay; the object is read through StripeEventObject.
export interface StripeEventRecord {
  id: string;
  type: string;
  created: number;
  data: { object: StripeEventObject };
}

// A fund split as sent by the donation UI or stored in provider metadata.
export interface FundAllocation {
  id?: string;
  fundId?: string;
  subscriptionId?: string;
  name?: string;
  amount?: number;
}

export interface GatewayPerson {
  id?: string;
  email?: string;
  name?: string | { display?: string; first?: string; last?: string };
  firstName?: string;
  lastName?: string;
  first_name?: string;
  last_name?: string;
}

export interface GatewayInterval {
  interval?: string;
  // Donation forms post this as text as often as a number.
  interval_count?: number | string;
  frequency?: string;
}

// The event registration a charge pays for: "signup" pays what is due at sign-up, "balance" pays the rest later.
export interface RegistrationChargeTag {
  id: string;
  kind: "signup" | "balance";
}

// A registration payment read from a webhook event. registrationId is missing when the provider could not be told it.
export interface GatewayRegistrationPayment {
  registrationId?: string;
  kind?: RegistrationChargeTag["kind"];
  transactionId: string;
  amount: number;
  currency?: string;
  method?: string;
}

/** A one-time charge or subscription request as posted by the donation UI. */
export interface GatewayPaymentRequest {
  id?: string;
  token?: string;
  type?: string;
  paymentType?: string;
  amount?: number;
  currency?: string;
  customerId?: string;
  paymentMethodId?: string;
  funds?: FundAllocation[];
  notes?: string;
  note?: string;
  description?: string;
  person?: GatewayPerson;
  name?: string;
  email?: string;
  anonymous?: boolean;
  church?: { churchURL?: string };
  return_url?: string;
  off_session?: boolean;
  saveCard?: boolean;
  // Set by prepareCharge when the reference is already recorded.
  alreadyRecorded?: boolean;
  cardBrand?: string;
  cardLast4?: string;
  expiry_month?: string | number;
  expiry_year?: string | number;
  routing_number?: string;
  account_number?: string;
  account_type?: string;
  account_holder_type?: string;
  sec_code?: string;
  billing_info?: { first_name?: string; last_name?: string; email?: string };
  orderId?: string;
  // ePayMints per-transaction payment details
  paymentMethod?: string;
  cardData?: { number: string; expMonth: string; expYear: string; cvv: string };
  achData?: { routingNumber?: string; accountNumber?: string; accountType?: "checking" | "savings" };
  sourceId?: string;
  nonce?: string;
  idempotencyKey?: string;
  // Set by prepareCharge: what the mobile money payment was started for.
  mobilePayment?: MobilePaymentIntent | null;
  // Set by the server only; the webhook trusts it.
  registration?: RegistrationChargeTag;
  interval?: GatewayInterval | string;
  billing_cycle_anchor?: number;
  proration_behavior?: string;
  // Square / PayPal plan-based subscriptions
  planId?: string;
  cardId?: string;
  startDate?: string;
  customId?: string;
  paymentTokenId?: string;
}

// A mobile money network a donor can pay with, as the donation form needs it.
export interface MobileNetwork {
  code: string;
  name: string;
  // ISO-3
  country: string;
  countryName: string;
  // The country's calling code, digits only.
  prefix: string;
  // PROVIDER_AUTH: a PIN prompt on the phone. PREAUTH: the donor first gets a code by USSD. REDIRECT_AUTH: approved in the network's own app or page.
  authType: "PROVIDER_AUTH" | "PREAUTH" | "REDIRECT_AUTH";
  decimals: 0 | 2;
  min: number;
  // 0 when the network names none.
  max: number;
  available: boolean;
  // How to approve the payment, by language code.
  instructions: Record<string, string[]>;
}

// What the donor chose when a mobile money payment started, kept so the gift is recorded right even if they close the page.
export interface MobilePaymentIntent {
  purpose: "gift" | "registration";
  personId?: string;
  funds?: { id?: string; amount: number }[];
  notes?: string;
  anonymous?: boolean;
  // ISO time
  started: string;
  // The form has reported it and the gift is recorded.
  finished?: boolean;
}

export interface MobilePaymentRequest {
  // A UUIDv4 made by the form, so a repeated request cannot prompt twice.
  id: string;
  network: string;
  phone: string;
  amount: number;
  // The code a PREAUTH network gave the donor.
  code?: string;
  // Shown on the donor's phone where the network supports it.
  message?: string;
  returnUrl?: string;
  intent: MobilePaymentIntent;
}

export interface MobilePaymentStatus {
  status: "pending" | "complete" | "failed";
  error?: string;
  // Already reported as a gift, so the next gift needs a new payment.
  used?: boolean;
  // Where a REDIRECT_AUTH payment is approved.
  authorizationUrl?: string;
}

/** A subscription edit; Stripe receives its own subscription object back from the UI. */
export interface GatewaySubscriptionUpdate {
  id?: string;
  subscriptionId?: string;
  amount?: number;
  currency?: string;
  interval?: GatewayInterval | string;
  default_payment_method?: string | null;
  items?: { data?: { id?: string; price?: { currency?: string } }[] };
  plan?: { product?: string; currency?: string; amount?: number; unit_amount?: number; interval?: Stripe.PriceCreateParams.Recurring.Interval; interval_count?: number };
  planId?: string;
  quantity?: number;
  shippingAmount?: number;
  customId?: string;
}

export interface GatewayOrderRequest {
  amount: number;
  currency?: string;
  description?: string;
  customId?: string;
}

export interface GatewayPlanRequest {
  name?: string;
  amount: number;
  currency?: string;
  interval?: "DAY" | "WEEK" | "MONTH" | "YEAR";
  intervalCount?: number;
  productName?: string;
  productDescription?: string;
}

/** Options for attaching a saved payment method (Stripe passes { customer }, NMI the vault fields). */
export interface GatewayAttachOptions {
  customer?: string | { id?: string };
  customerId?: string;
  personId?: string;
  source?: string;
  token?: string;
  name?: string;
  routing_number?: string;
  account_number?: string;
  account_type?: string;
  sec_code?: string;
  expiry_month?: string | number;
  expiry_year?: string | number;
  cardBrand?: string;
  cardLast4?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  zip?: string;
}

/** Request body of the attach-payment-method endpoint, as read by buildAttachOptions/buildLocalMethodRecord. */
export interface GatewayAttachBody {
  personId?: string;
  type?: string;
  name?: string;
  routing_number?: string;
  account_number?: string;
  account_type?: string;
  expiry_month?: string | number;
  expiry_year?: string | number;
  cardBrand?: string;
  cardLast4?: string;
}

export interface LocalMethodRecord {
  methodType: string;
  displayName: string;
  metadata: Record<string, unknown>;
}

// Saved method in the common member-UI shape.
export interface NormalizedPaymentMethod {
  id: string;
  type: string;
  provider: string;
  name: string;
  last4?: string;
  email?: string;
  customerId: string;
  gatewayId: string;
  status?: string;
  isLegacy?: boolean;
}

// Subscription in the common UI shape ({ id, status, billing_cycle_anchor, default_payment_method, plan }).
export interface NormalizedSubscription {
  id: string;
  status: string;
  billing_cycle_anchor: number;
  default_payment_method: string;
  plan: { amount: number; interval: string; interval_count: number; currency?: string };
}

// Stripe groups a customer's saved methods by kind.
export interface StripeCustomerPaymentMethods {
  cards: Stripe.ApiList<Stripe.PaymentMethod>;
  banks: Stripe.ApiList<Stripe.PaymentMethod>;
  legacyBanks: Stripe.ApiList<Stripe.CustomerSource>;
  customer: Customer;
}

export type GatewayPaymentMethodList = GatewayObject[] | StripeCustomerPaymentMethods[];
export type GatewaySubscriptionList = GatewayObject[] | Stripe.ApiList<Stripe.Subscription>;

// Stripe takes a source token; ePayMints reads raw ACH numbers.
export type GatewayBankAccountOptions = Stripe.CustomerCreateSourceParams & { routingNumber?: string; accountNumber?: string };

export interface GatewayErrorMapping {
  status: number;
  body: { error: string; code: string };
}

export type GatewayDonationLogResult = FundDonation[] | Donation;

export interface WebhookResult {
  success: boolean;
  shouldProcess: boolean;
  eventType?: string;
  eventData?: GatewayWebhookData;
  eventId?: string;
}

export interface WebhookEventClassification {
  action: "donation" | "cancel-subscription" | "ignore";
  status?: "pending" | "complete" | "failed" | "refunded";
  // The event only settles a gift already waiting on the bank; without one there is nothing to record.
  pendingOnly?: boolean;
}

// Money sent back on a gift, in major units.
export interface GatewayRefund {
  // Unique per refund, so a repeated delivery is applied once.
  id: string;
  // This refund alone.
  amount?: number;
  // Everything refunded on the payment so far, for gateways that report it. Preferred over amount: it stays right when deliveries are late or missed.
  total?: number;
}

export interface ProviderCapabilities {
  supportsOneTimePayments: boolean;
  supportsSubscriptions: boolean;
  supportsVault: boolean;
  supportsACH: boolean;
  supportsRefunds: boolean;
  supportsPartialRefunds: boolean;
  supportsWebhooks: boolean;
  supportsOrders: boolean;
  supportsInstantCapture: boolean;
  supportsManualCapture: boolean;
  supportsSCA: boolean;
  // Payments are approved on the donor's phone: see startMobilePayment.
  supportsMobileMoney?: boolean;
  // The gateway itself answers a repeated idempotencyKey with the first result, so asking again is safe.
  supportsIdempotencyKeys?: boolean;
  requiresPlansForSubscriptions: boolean;
  requiresCustomerForSubscription: boolean;
  supportedPaymentMethods: string[];
  supportedCurrencies: string[];
  maxRefundWindow?: number; // in days
  minTransactionAmount?: number; // in cents
  maxTransactionAmount?: number; // in cents
  notes?: string[];
}

export interface ReplayEvent {
  id: string;
  type: string;
  created: Date;
  amount: number;
  customerId: string;
  // Stripe keeps the whole event; other gateways put the transaction they import in eventData.
  raw?: StripeEventRecord;
  eventData?: GatewayObject;
  skipReason?: string;
}

// The failed gift as the retry route passes it; Stripe reads only transactionId.
export interface RetryDonation {
  id?: string;
  churchId?: string;
  transactionId?: string;
  personId?: string;
  amount?: number;
}

export interface ChargeResult {
  success: boolean;
  transactionId: string;
  data: GatewayObject | null;
  error?: string;
  // The gateway did not give a clear answer, so money may have moved.
  outcomeUnknown?: boolean;
  // The bank account still has to be verified. Nothing was charged, and it is not a decline.
  needsVerification?: boolean;
}

export interface SubscriptionResult {
  success: boolean;
  subscriptionId: string;
  data: GatewayObject;
  error?: string;
  outcomeUnknown?: boolean;
  // The bank account could not be charged yet, most likely because it still has to be verified. Not a decline.
  needsVerification?: boolean;
}

export interface GatewayConfig {
  gatewayId: string;
  churchId: string;
  publicKey: string;
  privateKey: string;
  webhookKey: string;
  productId?: string;
  settings?: Record<string, unknown> | null;
  environment?: string | null;
  currency?: string;
}

export interface RefundOptions {
  // Major units (e.g. dollars); omitted = refund whatever is left on the charge.
  amount?: number;
  currency?: string;
  idempotencyKey?: string;
}

export interface RefundResult {
  success: boolean;
  // Accepted, but the money is still on its way; the webhook reports how it ended.
  pending?: boolean;
  refundId?: string;
  error?: string;
}

export interface IGatewayProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  // Donations are recorded at charge time rather than via a later webhook confirmation.
  readonly logsDonationsImmediately?: boolean;
  // Attach() 404s for a stale local customer id should recreate the customer and retry.
  readonly recreatesMissingCustomers?: boolean;

  // Throws what the admin must fix when the keys do not work.
  validateCredentials?(config: GatewayConfig): Promise<void>;

  // Mobile money: the payment is started first, approved on the donor's phone, then reported to processCharge by its id.
  listMobileNetworks?(config: GatewayConfig): Promise<MobileNetwork[]>;
  startMobilePayment?(config: GatewayConfig, request: MobilePaymentRequest, repos: Repos): Promise<MobilePaymentStatus>;
  getMobilePayment?(config: GatewayConfig, id: string, repos: Repos): Promise<MobilePaymentStatus>;
  // True once per payment, for the request that must send the receipt. Without it, a payment already recorded gets none.
  claimReceipt?(config: GatewayConfig, transactionId: string, repos: Repos): Promise<boolean>;

  // Webhook management
  createWebhookEndpoint(config: GatewayConfig, webhookUrl: string): Promise<{ id: string; secret?: string }>;
  deleteWebhooksByChurchId(config: GatewayConfig, churchId: string): Promise<void>;
  verifyWebhookSignature(config: GatewayConfig, headers: express.Request["headers"], body: unknown, extras?: { notificationUrl?: string }): Promise<WebhookResult>;
  // Semantic meaning of a verified webhook event; unknown events are "ignore".
  classifyWebhookEvent?(eventType: string): WebhookEventClassification;

  // The amount a "refunded" webhook event sent back. Null means the whole payment.
  getRefund?(eventData: GatewayObject): GatewayRefund | null;

  // Set when a webhook event pays an event registration, which must never be recorded as a gift.
  getRegistrationPayment?(eventData: GatewayObject): GatewayRegistrationPayment | null;

  // Payment processing
  // The donor already paid in the gateway's own window; the request only reports it, under a reference that is unique.
  isAlreadyPaid?(donationData: GatewayPaymentRequest): boolean;
  processCharge(config: GatewayConfig, donationData: GatewayPaymentRequest): Promise<ChargeResult>;
  // Provider-specific request massaging before processCharge/createSubscription
  // (e.g. saved-method vaulting, customer reuse). May mutate the passed data.
  prepareCharge?(config: GatewayConfig, donationData: GatewayPaymentRequest, repos: Repos): Promise<void>;
  prepareSubscription?(config: GatewayConfig, subscriptionData: GatewayPaymentRequest, person: GatewayPerson, repos: Repos): Promise<void>;
  // Post-subscription persistence (e.g. store the gateway-created customer); returns the customerId to keep locally.
  finalizeSubscription?(config: GatewayConfig, result: SubscriptionResult, subscriptionData: GatewayPaymentRequest, person: GatewayPerson, repos: Repos, isGuest?: boolean): Promise<string | undefined>;
  createSubscription(config: GatewayConfig, subscriptionData: GatewayPaymentRequest): Promise<SubscriptionResult>;
  updateSubscription(config: GatewayConfig, subscriptionData: GatewaySubscriptionUpdate): Promise<SubscriptionResult>;
  cancelSubscription(config: GatewayConfig, subscriptionId: string, reason?: string): Promise<void>;
  pauseSubscription(config: GatewayConfig, subscriptionId: string): Promise<void>;
  resumeSubscription(config: GatewayConfig, subscriptionId: string): Promise<void>;

  // Fee calculation
  calculateFees(amount: number, churchId: string, currency?: string, paymentType?: "card" | "bank"): Promise<number>;

  // Product/service management
  createProduct?(config: GatewayConfig, churchId: string): Promise<string>;

  // Customer management. options.personId lets providers enrich the record (e.g. billing address).
  createCustomer?(config: GatewayConfig, email: string, name: string, options?: { personId?: string }): Promise<string>;
  getCustomerSubscriptions?(config: GatewayConfig, customerId: string): Promise<GatewaySubscriptionList>;
  // null when the customer doesn't exist on the gateway.
  getCustomerCreatedAt?(config: GatewayConfig, customerId: string): Promise<Date | null>;
  // Subscriptions in the common UI shape ({ id, status, billing_cycle_anchor, default_payment_method, plan }).
  listNormalizedSubscriptions?(config: GatewayConfig, customerId: string): Promise<NormalizedSubscription[]>;
  getSubscription?(config: GatewayConfig, subscriptionId: string): Promise<GatewayObject | null>;
  getCustomerPaymentMethods?(config: GatewayConfig, customer: Customer | string): Promise<GatewayPaymentMethodList>;

  // Payment method management
  // Normalized saved methods for the member UI: { id, type, provider, name, last4?, email?, customerId, gatewayId, status? }
  listNormalizedPaymentMethods?(config: GatewayConfig, customer: Customer | string, repos: Repos): Promise<NormalizedPaymentMethod[]>;
  // Returns an error message when an attach token is malformed for this provider.
  validateAttachToken?(id: string): string | null;
  // Resolves the provider-scoped customer id to attach to (may ignore the request-supplied one).
  resolveCustomerForAttach?(config: GatewayConfig, personId: string | undefined, requestCustomerId: string | undefined, repos: Repos): Promise<string | undefined>;
  buildAttachOptions?(customerId: string, tokenId: string, body: GatewayAttachBody): GatewayAttachOptions;
  // Local gatewayPaymentMethods display record to persist after attach; null = none.
  buildLocalMethodRecord?(pm: GatewayObject, body: GatewayAttachBody, tokenId: string): LocalMethodRecord | null;
  // True when an opaque payment-method id is in this provider's id format.
  ownsPaymentMethodId?(id: string): boolean;
  // Confirms the method belongs to the customer; providers without this get a local-record check.
  verifyMethodOwnership?(config: GatewayConfig, paymentMethodId: string, customerId: string, repos: Repos): Promise<boolean>;
  // Full provider-side delete (may cascade schedules); default is detachPaymentMethod.
  deletePaymentMethod?(config: GatewayConfig, paymentMethodId: string, customerId: string, repos: Repos): Promise<void>;
  // Ids of the customer's live recurring gifts charged to this method; providers without it fall back to listNormalizedSubscriptions.
  activeSubscriptionIdsUsingMethod?(config: GatewayConfig, paymentMethodId: string, customerId: string): Promise<string[]>;
  // Verifies a gateway-created subscription belongs to the person (no local row exists).
  verifySubscriptionOwnership?(config: GatewayConfig, subscriptionId: string, personId: string, repos: Repos): Promise<boolean>;
  // Maps a provider SDK error to an HTTP response; null falls through to generic handling.
  mapError?(e: unknown): GatewayErrorMapping | null;
  attachPaymentMethod?(config: GatewayConfig, paymentMethodId: string, options: GatewayAttachOptions): Promise<GatewayObject>;
  detachPaymentMethod?(config: GatewayConfig, paymentMethodId: string): Promise<GatewayObject>;
  addCard?(config: GatewayConfig, customerId: string, cardData: string | Stripe.CustomerCreateSourceParams): Promise<GatewayObject>;
  updateCard?(config: GatewayConfig, paymentMethodId: string, cardData: Stripe.PaymentMethodUpdateParams): Promise<GatewayObject>;
  createBankAccount?(config: GatewayConfig, customerId: string, options: GatewayBankAccountOptions): Promise<GatewayObject>;
  updateBank?(config: GatewayConfig, paymentMethodId: string, bankData: Stripe.CustomerUpdateSourceParams, customerId: string): Promise<GatewayObject>;
  verifyBank?(config: GatewayConfig, paymentMethodId: string, amountData: Stripe.CustomerVerifySourceParams, customerId: string): Promise<GatewayObject>;
  deleteBankAccount?(config: GatewayConfig, customerId: string, bankAccountId: string): Promise<GatewayObject>;

  // Provider-specific functionality
  generateClientToken?(config: GatewayConfig): Promise<string>;
  // Wallet (Apple Pay) domain verification; providers without wallets omit it.
  registerPaymentMethodDomain?(config: GatewayConfig, domainName: string): Promise<{ id: string; created: boolean }>;
  createOrder?(config: GatewayConfig, orderData: GatewayOrderRequest): Promise<GatewayObject>;

  // Subscription plan management
  createSubscriptionPlan?(config: GatewayConfig, planData: GatewayPlanRequest): Promise<string>;
  createSubscriptionWithPlan?(config: GatewayConfig, subscriptionData: GatewayPaymentRequest): Promise<SubscriptionResult>;

  // Transaction lookup
  getCharge?(config: GatewayConfig, chargeId: string): Promise<GatewayObject>;

  // Token-based payment methods (for secure card handling)
  createSetupIntent?(config: GatewayConfig, customerId?: string): Promise<Stripe.SetupIntent>;
  createACHSetupIntent?(config: GatewayConfig, customerId: string, instantOnly?: boolean): Promise<Stripe.SetupIntent>;
  createPaymentMethod?(config: GatewayConfig, paymentMethodData: Stripe.PaymentMethodCreateParams): Promise<GatewayObject>;
  confirmSetupIntent?(config: GatewayConfig, setupIntentId: string, paymentMethodId: string): Promise<Stripe.SetupIntent>;

  // Historical event replay (admin import tooling)
  listReplayEvents?(config: GatewayConfig, startDate: number, endDate: number): Promise<ReplayEvent[]>;
  importReplayEvent?(config: GatewayConfig, churchId: string, event: ReplayEvent, repos: Repos): Promise<void>;

  // Event logging
  // event is the raw webhook body (Buffer/string/object) or the charge result data.
  logEvent(churchId: string, event: unknown, eventData: GatewayObject, repos: Repos): Promise<void>;
  logDonation(config: GatewayConfig, churchId: string, eventData: GatewayObject, repos: Repos, status?: "pending" | "complete" | "failed"): Promise<GatewayDonationLogResult>;
  updateDonationStatus?(churchId: string, transactionId: string, status: "pending" | "complete" | "failed" | "refunded", repos: Repos): Promise<void>;
  // Re-charges a failed recurring payment; absent = the provider has no retry and the UI hides Retry.
  // transactionId in the result = the gateway charged a new transaction, which replaces the failed one on the row.
  retryFailedPayment?(config: GatewayConfig, donation: RetryDonation, repos?: Repos): Promise<{ success: boolean; error?: string; transactionId?: string }>;
  // Refund of a settled charge (full unless options.amount is set); absent = the provider has no refunds and the UI hides Refund.
  refundCharge?(config: GatewayConfig, transactionId: string, options?: RefundOptions): Promise<RefundResult>;
}
