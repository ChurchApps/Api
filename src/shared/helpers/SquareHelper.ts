// TODO: Install Square SDK with: npm install squareup
// import { Client, ApiResponse, CreatePaymentRequest, Money, Card } from 'squareup';

import crypto from "crypto";
import { Donation, DonationBatch, EventLog, FundDonation } from "../../modules/giving/models/index.js";
import { ChurchDateHelper } from "./ChurchDateHelper.js";
import type { Repos } from "../../modules/giving/repositories/Repos.js";
import type { FundAllocation, GatewayObject, GatewayWebhookData } from "./gateways/IGatewayProvider.js";

export interface SquareCustomerInput {
  email?: string;
  name?: { givenName?: string; familyName?: string };
  phoneNumber?: string;
}

export interface SquareAddress {
  addressLine1?: string;
  addressLine2?: string;
  locality?: string;
  administrativeDistrictLevel1?: string;
  postalCode?: string;
  country?: string;
}

export interface SquareCardInput {
  customerId: string;
  cardNonce: string;
  billingAddress?: SquareAddress;
  cardholderName?: string;
}

export interface SquareCard extends GatewayObject {
  customerId?: string;
  last4?: string;
  expMonth?: number;
  expYear?: number;
  cardBrand?: string;
}

export interface SquarePayment extends GatewayObject {
  amountMoney?: { amount?: number; currency?: string };
  sourceType?: string;
  customerId?: string;
  locationId?: string;
}

export interface SquareSubscription extends GatewayObject {
  customerId?: string;
  locationId?: string;
  planId?: string;
}

// A Square webhook payment object (snake_case, as delivered).
export interface SquareEventData extends GatewayWebhookData {
  amount_money?: { amount?: number | string; currency?: string };
  customer_id?: string;
  created_at?: string;
  note?: string;
}

export interface SquareWebhookBody {
  id?: string;
  event_id?: string;
  merchant_id?: string;
  type?: string;
  created_at?: string;
  data?: { id?: string; type?: string; object?: SquareEventData };
}

export class SquareHelper {
  private static getClient(_accessToken: string, _environment: string) {
    // TODO: Implement when Square SDK is installed
    // const isProduction = environment === 'production';
    // return new Client({
    //   accessToken,
    //   environment: isProduction ? Environment.Production : Environment.Sandbox
    // });
    throw new Error("Square SDK not installed. Run: npm install squareup");
  }

  private static getBaseUrl(environment: string): string {
    return environment === "production"
      ? "https://connect.squareup.com"
      : "https://connect.squareupsandbox.com";
  }

  // The gateway provider passes the email string here.
  static async createCustomer(_accessToken: string, _environment: string, _customerData: string | SquareCustomerInput): Promise<string> {
    SquareHelper.getClient(_accessToken, _environment);
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const customersApi = client.customersApi;
      //
      // const request = {
      //   emailAddress: customerData.email,
      //   givenName: customerData.name?.givenName,
      //   familyName: customerData.name?.familyName,
      //   phoneNumber: customerData.phoneNumber
      // };
      //
      // const response = await customersApi.createCustomer(request);
      // return response.result.customer?.id || '';

      return `sq_customer_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    } catch (error) {
      throw new Error(`Failed to create Square customer: ${error}`);
    }
  }

  static async getCustomer(_accessToken: string, _environment: string, customerId: string): Promise<{ id: string; emailAddress: string }> {
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const customersApi = client.customersApi;
      // const response = await customersApi.retrieveCustomer(customerId);
      // return response.result.customer;

      return { id: customerId, emailAddress: "test@example.com" };
    } catch (error) {
      throw new Error(`Failed to retrieve Square customer: ${error}`);
    }
  }

  // The gateway provider passes the payment method id string here.
  static async createCard(_accessToken: string, _environment: string, cardData: string | SquareCardInput): Promise<SquareCard> {
    SquareHelper.getClient(_accessToken, _environment);
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const cardsApi = client.cardsApi;
      //
      // const request = {
      //   sourceId: cardData.cardNonce,
      //   card: {
      //     customerId: cardData.customerId,
      //     billingAddress: cardData.billingAddress,
      //     cardholderName: cardData.cardholderName
      //   }
      // };
      //
      // const response = await cardsApi.createCard(request);
      // return response.result.card;

      return {
        id: `sq_card_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        customerId: typeof cardData === "string" ? undefined : cardData.customerId,
        last4: "1234",
        expMonth: 12,
        expYear: 2025,
        cardBrand: "VISA"
      };
    } catch (error) {
      throw new Error(`Failed to create Square card: ${error}`);
    }
  }

  static async listCards(_accessToken: string, _environment: string, _customerId: string): Promise<SquareCard[]> {
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const cardsApi = client.cardsApi;
      // const response = await cardsApi.listCards(undefined, customerId);
      // return response.result.cards || [];

      return [];
    } catch (error) {
      throw new Error(`Failed to list Square cards: ${error}`);
    }
  }

  static async deleteCard(_accessToken: string, _environment: string, _cardId: string): Promise<void> {
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const cardsApi = client.cardsApi;
      // await cardsApi.disableCard(cardId);
    } catch (error) {
      throw new Error(`Failed to delete Square card: ${error}`);
    }
  }

  static async createPayment(_accessToken: string, _environment: string, paymentData: {
    amount: number;
    currency?: string;
    sourceId: string; // card ID or nonce
    customerId?: string;
    locationId: string;
    idempotencyKey: string;
    note?: string;
  }): Promise<SquarePayment> {
    SquareHelper.getClient(_accessToken, _environment);
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const paymentsApi = client.paymentsApi;
      //
      // const amountMoney: Money = {
      //   amount: BigInt(paymentData.amount * 100), // Square uses cents
      //   currency: paymentData.currency || 'USD'
      // };
      //
      // const request: CreatePaymentRequest = {
      //   sourceId: paymentData.sourceId,
      //   idempotencyKey: paymentData.idempotencyKey,
      //   amountMoney,
      //   locationId: paymentData.locationId,
      //   customerId: paymentData.customerId,
      //   note: paymentData.note
      // };
      //
      // const response = await paymentsApi.createPayment(request);
      // return response.result.payment;

      return {
        id: `sq_payment_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        status: "COMPLETED",
        amountMoney: {
          amount: paymentData.amount * 100,
          currency: paymentData.currency || "USD"
        },
        sourceType: "CARD",
        customerId: paymentData.customerId,
        locationId: paymentData.locationId
      };
    } catch (error) {
      throw new Error(`Failed to create Square payment: ${error}`);
    }
  }

  static async createSubscription(_accessToken: string, _environment: string, subscriptionData: {
    customerId: string;
    locationId: string;
    planId: string;
    cardId?: string;
    startDate?: string;
  }): Promise<SquareSubscription> {
    SquareHelper.getClient(_accessToken, _environment);
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const subscriptionsApi = client.subscriptionsApi;
      //
      // const request = {
      //   customerId: subscriptionData.customerId,
      //   locationId: subscriptionData.locationId,
      //   planId: subscriptionData.planId,
      //   cardId: subscriptionData.cardId,
      //   startDate: subscriptionData.startDate
      // };
      //
      // const response = await subscriptionsApi.createSubscription(request);
      // return response.result.subscription;

      return {
        id: `sq_subscription_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        status: "ACTIVE",
        customerId: subscriptionData.customerId,
        locationId: subscriptionData.locationId,
        planId: subscriptionData.planId
      };
    } catch (error) {
      throw new Error(`Failed to create Square subscription: ${error}`);
    }
  }

  static async cancelSubscription(_accessToken: string, _environment: string, _subscriptionId: string): Promise<void> {
    try {
      // TODO: Implement with Square SDK
      // const client = SquareHelper.getClient(accessToken, environment);
      // const subscriptionsApi = client.subscriptionsApi;
      // await subscriptionsApi.cancelSubscription(subscriptionId);
    } catch (error) {
      throw new Error(`Failed to cancel Square subscription: ${error}`);
    }
  }

  static validateWebhookSignature(
    body: string,
    signature: string,
    notificationUrl: string,
    webhookSignatureKey: string
  ): boolean {
    if (!body || !signature || !notificationUrl || !webhookSignatureKey) return false;
    const payload = notificationUrl + body;
    const sha256 = crypto.createHmac("sha256", webhookSignatureKey).update(payload).digest("base64");
    const sha1 = crypto.createHmac("sha1", webhookSignatureKey).update(payload).digest("base64");
    return SquareHelper.signaturesMatch(signature, sha256) || SquareHelper.signaturesMatch(signature, sha1);
  }

  private static signaturesMatch(provided: string, expected: string): boolean {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  static calculateFees(amount: number, customFixedFee?: number, customPercentFee?: number): number {
    // Square standard fees: 2.6% + $0.10 for card-present, 2.9% + $0.30 for card-not-present
    const fixedFee = customFixedFee ?? 0.3;
    const percentFee = customPercentFee ?? 0.029;
    return Math.round(((amount + fixedFee) / (1 - percentFee) - amount) * 100) / 100;
  }

  static async logEvent(churchId: string, squareEvent: SquareWebhookBody, eventData: SquareEventData, givingRepos: Repos) {
    const eventLog: EventLog = {
      id: "", // Let the repository create() method generate the ID
      churchId,
      customerId: eventData.customer_id || "",
      provider: "Square",
      providerId: squareEvent.merchant_id + "_" + squareEvent.event_id, // Store the Square event ID here
      eventType: squareEvent.type,
      status: eventData.status || squareEvent.type,
      message: eventData.status || "",
      created: new Date(squareEvent.created_at)
    };
    return givingRepos.eventLog.save(eventLog);
  }

  static async logDonation(_accessToken: string, _environment: string, churchId: string, eventData: SquareEventData, givingRepos: Repos): Promise<FundDonation[]> {
    const amount = parseFloat(String(eventData.amount_money?.amount || "0")) / 100; // Square uses cents
    const customerId = eventData.customer_id || "";
    const customerData = customerId ? await givingRepos.customer.load(churchId, customerId) : null;
    const personId = customerData?.personId;

    const donationDate = await ChurchDateHelper.toChurchDate(churchId, new Date(eventData.created_at || Date.now()));
    const batch: DonationBatch = await givingRepos.donationBatch.getOrCreateCurrent(churchId, donationDate);
    const donationData: Donation = {
      batchId: batch.id,
      amount,
      churchId,
      personId,
      method: "Square",
      methodDetails: eventData.id,
      transactionId: eventData.id || undefined,
      donationDate,
      notes: eventData.note || ""
    };

    // Handle fund allocations if available in note or reference_id
    const funds: FundDonation[] = [];
    try {
      const fundData = eventData.note ? JSON.parse(eventData.note) : [];
      if (Array.isArray(fundData)) {
        fundData.forEach((f: FundAllocation) => {
          funds.push({ churchId, fundId: f.id, amount: f.amount });
        });
      }
    } catch {
      // Ignore JSON parse errors
    }

    await givingRepos.donation.saveOnce(donationData, funds);
    return funds;
  }
}
