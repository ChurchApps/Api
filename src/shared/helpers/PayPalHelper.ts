import express from "express";
import { Donation, DonationBatch, EventLog, FundDonation } from "../../modules/giving/models/index.js";
import { Environment } from "./Environment.js";
import { ChurchDateHelper } from "./ChurchDateHelper.js";
import type { Repos } from "../../modules/giving/repositories/Repos.js";
import type { FundAllocation, GatewayObject, GatewayPerson, GatewaySubscriptionUpdate, GatewayWebhookData } from "./gateways/IGatewayProvider.js";

export interface PayPalMoney {
  currency_code?: string;
  value?: string;
}

// A PayPal capture, subscription or webhook resource, plus the fields the charge route merges in before logging.
export interface PayPalEventData extends GatewayWebhookData {
  amount?: number | PayPalMoney;
  currency?: string;
  purchase_units?: { amount?: PayPalMoney; payments?: { captures?: PayPalEventData[] } }[];
  payer?: { payer_id?: string };
  subscriber?: { payer_id?: string };
  create_time?: string;
  custom_id?: string;
  // On a refund: what the capture has had refunded so far, and a link up to that capture.
  seller_payable_breakdown?: { total_refunded_amount?: PayPalMoney };
  links?: { rel?: string; href?: string }[];
  anonymous?: boolean;
  person?: GatewayPerson;
  notes?: string;
  funds?: FundAllocation[];
}

export interface PayPalWebhookBody {
  id?: string;
  event_type?: string;
  create_time?: string;
  resource?: PayPalEventData;
}

export interface PayPalOrder extends GatewayObject {
  links?: { href?: string; rel?: string; method?: string }[];
}

export type PayPalSubscription = GatewayObject;

// A vaulted PayPal payment token (v3 vault API).
export interface PayPalVaultToken extends GatewayObject {
  customer_id?: string;
  type?: string;
  email?: string;
  card_type?: string;
  last_4?: string;
  payment_source?: {
    card?: { last4?: string; brand?: string };
    paypal?: { email_address?: string };
  };
}

interface PayPalWebhookHook {
  id: string;
  url?: string;
}

interface PayPalSetupTokenBody {
  payment_source: { paypal: { usage_type: string; experience_context: Record<string, string> } };
  customer?: { id?: string; email_address?: string; name?: { given_name: string; surname?: string } };
  external_id?: string;
}

interface PayPalSubscriptionBody {
  plan_id?: string;
  quantity: string;
  custom_id?: string;
  start_time?: string;
  subscriber?: { payer_id: string };
  payment_source?: { token: { id: string; type: string } };
}

const CAPTURE_TIMEOUT_MS = 30000;

export class PayPalHelper {
  // Stages are lowercased serverless stage names ("prod"), not "production"
  static isLive(): boolean {
    const env = (Environment.apiEnv || "").toLowerCase();
    return env === "prod" || env === "production";
  }

  private static getBaseUrl(): string {
    return PayPalHelper.isLive() ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
  }

  private static async getAccessToken(clientId: string, clientSecret: string): Promise<string> {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials"
    });

    if (!response.ok) {
      throw new Error(`Failed to get PayPal access token: ${response.status}`);
    }

    const data = await response.json();
    return data.access_token;
  }

  static async generateClientToken(clientId: string, clientSecret: string): Promise<string> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/identity/generate-token`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({})
    });

    if (!response.ok) {
      throw new Error(`Failed to generate PayPal client token: ${response.status}`);
    }

    const result = await response.json();
    return result.client_token;
  }

  static async createOrder(clientId: string, clientSecret: string, params: { amount: number; currency?: string; description?: string; customId?: string }): Promise<PayPalOrder> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    const currency = (params.currency || "USD").toUpperCase();
    const body = {
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: { currency_code: currency, value: params.amount.toFixed(2) },
          description: params.description || "Donation",
          ...(params.customId ? { custom_id: params.customId } : {})
        }
      ],
      application_context: { shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW" }
    };

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v2/checkout/orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to create PayPal order: ${response.status} ${text}`);
    }

    return response.json();
  }

  static async createWebhookEndpoint(clientId: string, clientSecret: string, webHookUrl: string): Promise<{ id: string }> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/notifications/webhooks`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        url: webHookUrl,
        event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }, { name: "PAYMENT.CAPTURE.REFUNDED" }, { name: "PAYMENT.CAPTURE.REVERSED" }, { name: "BILLING.SUBSCRIPTION.ACTIVATED" }, { name: "BILLING.SUBSCRIPTION.CANCELLED" }]
      })
    });

    if (!response.ok) {
      throw new Error(`Failed to create PayPal webhook: ${response.status}`);
    }

    const result = await response.json();
    return { id: result.id };
  }

  static async deleteWebhooksByChurchId(clientId: string, clientSecret: string, churchId: string): Promise<void> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    // Get list of webhooks using REST API
    const listResponse = await fetch(`${PayPalHelper.getBaseUrl()}/v1/notifications/webhooks?anchor_type=APPLICATION`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      }
    });

    if (!listResponse.ok) {
      throw new Error(`Failed to list webhooks: ${listResponse.status}`);
    }

    const data = await listResponse.json();
    const hooks: PayPalWebhookHook[] = data.webhooks || [];

    // Delete webhooks that contain the churchId
    await Promise.all(
      hooks.map(async (hook) => {
        if (hook.url && hook.url.includes(churchId)) {
          const deleteResponse = await fetch(`${PayPalHelper.getBaseUrl()}/v1/notifications/webhooks/${hook.id}`, {
            method: "DELETE",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json"
            }
          });

          if (!deleteResponse.ok) {
            console.error(`Failed to delete webhook ${hook.id}: ${deleteResponse.status}`);
          }
        }
      })
    );
  }

  static async verifySignature(clientId: string, clientSecret: string, webhookId: string, headers: express.Request["headers"], rawBody: string): Promise<void> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      // PayPal checks the event exactly as it sent it, so the received text goes in untouched.
      body: JSON.stringify({
        auth_algo: headers["paypal-auth-algo"],
        cert_url: headers["paypal-cert-url"],
        transmission_id: headers["paypal-transmission-id"],
        transmission_sig: headers["paypal-transmission-sig"],
        transmission_time: headers["paypal-transmission-time"],
        webhook_id: webhookId
      }).slice(0, -1) + `,"webhook_event":${rawBody}}`
    });

    if (!response.ok) {
      throw new Error(`Failed to verify PayPal webhook signature: ${response.status}`);
    }

    const result = await response.json();
    if (result.verification_status !== "SUCCESS") {
      throw new Error("Invalid PayPal webhook signature");
    }
  }

  static async captureOrder(clientId: string, clientSecret: string, orderId: string): Promise<PayPalEventData> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    let response: Response;
    try {
      response = await fetch(`${PayPalHelper.getBaseUrl()}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS)
      });
    } catch (e) {
      // The money may have moved. paymentOutcomeUnknown reads the code.
      const code = (e as { cause?: { code?: string } })?.cause?.code || "ETIMEDOUT";
      throw Object.assign(new Error("PayPal did not answer the capture request"), { code, cause: e });
    }
    if (!response.ok) throw Object.assign(new Error(await response.text() || "An unknown error occurred."), { statusCode: response.status });
    return response.json();
  }

  static async getSubscriptionDetails(clientId: string, clientSecret: string, subscriptionId: string): Promise<PayPalSubscription> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to get PayPal subscription: ${response.status} ${errorText}`);
    }
    return response.json();
  }

  static async updateSubscription(clientId: string, clientSecret: string, subscriptionData: GatewaySubscriptionUpdate): Promise<PayPalSubscription> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    const baseUrl = PayPalHelper.getBaseUrl();

    // Build patch operations based on what needs to be updated
    const patchOps = [];

    // Update plan if provided
    if (subscriptionData.planId) {
      patchOps.push({
        op: "replace",
        path: "/plan_id",
        value: subscriptionData.planId
      });
    }

    // Update quantity if provided
    if (subscriptionData.quantity) {
      patchOps.push({
        op: "replace",
        path: "/quantity",
        value: subscriptionData.quantity.toString()
      });
    }

    // Update shipping amount if provided
    if (subscriptionData.shippingAmount) {
      patchOps.push({
        op: "replace",
        path: "/shipping_amount",
        value: {
          currency_code: subscriptionData.currency || "USD",
          value: subscriptionData.shippingAmount.toString()
        }
      });
    }

    // Update custom ID if provided
    if (subscriptionData.customId) {
      patchOps.push({
        op: "replace",
        path: "/custom_id",
        value: subscriptionData.customId
      });
    }

    // If no updates, just return the current subscription details
    if (patchOps.length === 0) {
      return await PayPalHelper.getSubscriptionDetails(clientId, clientSecret, subscriptionData.id);
    }

    const response = await fetch(
      `${baseUrl}/v1/billing/subscriptions/${subscriptionData.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(patchOps)
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update PayPal subscription: ${response.status} ${errorText}`);
    }

    // After update, fetch and return the updated subscription details
    return await PayPalHelper.getSubscriptionDetails(clientId, clientSecret, subscriptionData.id);
  }

  static async cancelSubscription(clientId: string, clientSecret: string, subscriptionId: string, reason?: string): Promise<void> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: reason || "Customer requested cancellation" })
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to cancel PayPal subscription: ${response.status} ${errorText}`);
    }
  }

  static async logEvent(churchId: string, payPalEvent: PayPalWebhookBody, eventData: PayPalEventData, givingRepos: Repos) {
    const { id: eventId, event_type: eventType, create_time: createTime } = payPalEvent;
    const status = eventData.status || eventType;
    const message = eventData.status || "";
    const eventLog: EventLog = {
      id: "", // Let the repository create() method generate the ID
      churchId,
      customerId: eventData.subscriber?.payer_id || eventData.payer?.payer_id || "",
      provider: "PayPal",
      providerId: eventId, // Store the PayPal event ID here
      eventType,
      status,
      message,
      created: new Date(createTime)
    };
    return givingRepos.eventLog.save(eventLog);
  }

  static async logDonation(_clientId: string, _clientSecret: string, churchId: string, eventData: PayPalEventData, givingRepos: Repos) {
    const amount = typeof eventData.amount === "number" ? eventData.amount : parseFloat(eventData.amount?.value ?? eventData.purchase_units?.[0]?.amount?.value ?? "0");
    const currency = (eventData.amount as PayPalMoney)?.currency_code || eventData.purchase_units?.[0]?.amount?.currency_code || eventData.currency;
    const payerId = eventData.payer?.payer_id || eventData.subscriber?.payer_id || "";
    let personId: string | undefined = eventData.anonymous ? undefined : eventData.person?.id || undefined;
    if (!personId && !eventData.anonymous && payerId) {
      const customerData = await givingRepos.customer.load(churchId, payerId);
      personId = customerData?.personId;
    }
    const donationDate = await ChurchDateHelper.toChurchDate(churchId, new Date(eventData.create_time || Date.now()));
    const batch: DonationBatch = await givingRepos.donationBatch.getOrCreateCurrent(churchId, donationDate);
    const donationData: Donation = {
      batchId: batch.id,
      amount,
      churchId,
      personId,
      method: "PayPal",
      methodDetails: eventData.id,
      transactionId: eventData.id || undefined,
      currency: currency ? String(currency).toLowerCase() : undefined,
      donationDate,
      memo: eventData.notes || undefined,
      notes: eventData.custom_id || ""
    };
    let funds: FundAllocation[] = Array.isArray(eventData.funds) && eventData.funds.length ? eventData.funds : [];
    if (!funds.length && eventData.custom_id) {
      try { funds = JSON.parse(eventData.custom_id); } catch { funds = []; }
    }
    if (!funds.length) {
      const general = await givingRepos.fund.getOrCreateGeneral(churchId);
      if (general?.id) funds = [{ id: general.id, amount }];
    }
    const fundDonations: FundDonation[] = funds
      .filter((f) => f.fundId || f.id)
      .map((f) => ({ churchId, fundId: f.fundId || f.id, amount: Number(f.amount || 0) }));
    await givingRepos.donation.saveOnce(donationData, fundDonations);
    return fundDonations;
  }

  // PayPal Vault API methods for customer and payment method management
  static async createVaultCustomer(
    clientId: string,
    clientSecret: string,
    customerData: { email?: string; name?: string; payerId?: string; returnUrl?: string; cancelUrl?: string }
  ): Promise<string> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const experienceContext = { payment_method_preference: "IMMEDIATE_PAYMENT_REQUIRED", return_url: customerData.returnUrl || "https://example.com/return", cancel_url: customerData.cancelUrl || "https://example.com/cancel" };

    const body: PayPalSetupTokenBody = {
      payment_source: {
        paypal: {
          usage_type: "MERCHANT",
          experience_context: experienceContext
        }
      }
    };

    if (customerData.payerId) {
      body.customer = { id: customerData.payerId };
      body.external_id = customerData.payerId;
    } else if (customerData.email || customerData.name) {
      const customerPayload: PayPalSetupTokenBody["customer"] = {};
      if (customerData.email) customerPayload.email_address = customerData.email;
      if (customerData.name) {
        const [givenName, ...rest] = customerData.name.split(" ");
        const surname = rest.join(" ").trim();
        customerPayload.name = {
          given_name: givenName,
          surname: surname || undefined
        };
      }
      if (Object.keys(customerPayload).length > 0) {
        body.customer = customerPayload;
      }
    }

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v3/vault/setup-tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create PayPal vault customer: ${response.status} ${errorText}`);
    }

    const result = await response.json();
    return result.id || result.customer?.id || customerData.payerId || "";
  }

  static async createVaultPaymentMethod(clientId: string, clientSecret: string, paymentData: { customerId: string; token: string }): Promise<PayPalVaultToken> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v3/vault/payment-tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        payment_source: {
          token: {
            id: paymentData.token,
            type: "SETUP_TOKEN"
          }
        }
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create PayPal vault payment method: ${response.status} ${errorText}`);
    }

    const result = await response.json();
    if (paymentData.customerId && !result.customer_id) {
      result.customer_id = paymentData.customerId;
    }
    return result;
  }

  static async listVaultPaymentMethods(clientId: string, clientSecret: string, customerId: string): Promise<PayPalVaultToken[]> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v3/vault/payment-tokens?customer_id=${customerId}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      }
    });

    if (!response.ok) {
      if (response.status === 404) {
        return [];
      }
      const errorText = await response.text();
      throw new Error(`Failed to list PayPal vault payment methods: ${response.status} ${errorText}`);
    }

    const result = await response.json();
    return result.payment_tokens || [];
  }

  static async deleteVaultPaymentMethod(clientId: string, clientSecret: string, paymentTokenId: string): Promise<void> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v3/vault/payment-tokens/${paymentTokenId}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      }
    });

    if (!response.ok && response.status !== 404) {
      const errorText = await response.text();
      throw new Error(`Failed to delete PayPal vault payment method: ${response.status} ${errorText}`);
    }
  }

  static async createSubscriptionPlan(clientId: string, clientSecret: string, planData: {
    productId: string;
    name: string;
    amount: number;
    currency?: string;
    interval?: "DAY" | "WEEK" | "MONTH" | "YEAR";
    intervalCount?: number;
  }): Promise<string> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);
    const currency = (planData.currency || "USD").toUpperCase();

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/billing/plans`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        product_id: planData.productId,
        name: planData.name,
        billing_cycles: [
          {
            frequency: {
              interval_unit: planData.interval || "MONTH",
              interval_count: planData.intervalCount || 1
            },
            tenure_type: "REGULAR",
            sequence: 1,
            total_cycles: 0,
            pricing_scheme: {
              fixed_price: {
                value: planData.amount.toFixed(2),
                currency_code: currency
              }
            }
          }
        ],
        payment_preferences: {
          auto_bill_outstanding: true,
          payment_failure_threshold: 3
        }
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create PayPal subscription plan: ${response.status} ${errorText}`);
    }

    const result = await response.json();
    return result.id;
  }

  static async createProduct(clientId: string, clientSecret: string, productData: { name: string; description?: string; category?: string }): Promise<string> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/catalogs/products`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        name: productData.name,
        description: productData.description || productData.name,
        type: "SERVICE",
        category: productData.category || "NONPROFIT"
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create PayPal product: ${response.status} ${errorText}`);
    }

    const result = await response.json();
    return result.id;
  }

  static async createSubscriptionWithVault(clientId: string, clientSecret: string, subscriptionData: {
    planId?: string;
    customerId?: string;
    paymentTokenId?: string;
    customId?: string;
    startDate?: string;
  }): Promise<PayPalSubscription> {
    const accessToken = await PayPalHelper.getAccessToken(clientId, clientSecret);

    const body: PayPalSubscriptionBody = {
      plan_id: subscriptionData.planId,
      quantity: "1"
    };

    if (subscriptionData.customId) {
      body.custom_id = subscriptionData.customId;
    }

    if (subscriptionData.startDate) {
      body.start_time = subscriptionData.startDate;
    }

    if (subscriptionData.customerId) {
      body.subscriber = { payer_id: subscriptionData.customerId };
    }

    if (subscriptionData.paymentTokenId) {
      body.payment_source = {
        token: {
          id: subscriptionData.paymentTokenId,
          type: "PAYMENT_METHOD_TOKEN"
        }
      };
    }

    const response = await fetch(`${PayPalHelper.getBaseUrl()}/v1/billing/subscriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create PayPal subscription: ${response.status} ${errorText}`);
    }

    return response.json();
  }
}
