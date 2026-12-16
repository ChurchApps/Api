import { Webhook, WebhookDelivery } from "../../modules/membership/models/index.js";
import { WebhookSigner } from "./WebhookSigner.js";
import { WebhookRetryPolicy } from "./WebhookRetryPolicy.js";
import { SafeHttp } from "./SafeHttp.js";
import { MailchimpConnector } from "./MailchimpConnector.js";
import type { Repos as MembershipRepos } from "../../modules/membership/repositories/index.js";

import { demoStore } from "../infrastructure/demo/ChurchStore.js";
import { runOwnedTenantJob } from "../infrastructure/demo/tenantJobs.js";

const REQUEST_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BODY = 4000;

export class WebhookDeliveryWorker {
  public static async process(repos: MembershipRepos): Promise<{ attempted: number; succeeded: number; failed: number }> {
    const store = demoStore();
    const total = { attempted: 0, succeeded: 0, failed: 0 };
    await runOwnedTenantJob(async () => {
      const due = await repos.webhookDelivery.loadDuePending(100);
      for (const delivery of due) {
        if (store && !store.current()?.owned && await store.owns(delivery.churchId)) continue;
        total.attempted++;

        if (!(await repos.webhookDelivery.claim(delivery.id))) continue;
        const webhook: Webhook = await repos.webhook.load(delivery.churchId, delivery.webhookId);
        if (!webhook || webhook.active === false) {
          delivery.status = "exhausted";
          delivery.nextAttemptAt = null;
          delivery.dateCompleted = new Date();
          await repos.webhookDelivery.update(delivery);
          continue;
        }
        const ok = await WebhookDeliveryWorker.attempt(repos, webhook, delivery);
        if (ok) total.succeeded++;
        else total.failed++;
      }
    }, "webhookDeliveries");
    return total;
  }

  // Public so test-event route can run a single delivery synchronously.
  public static async attempt(repos: MembershipRepos, webhook: Webhook, delivery: WebhookDelivery): Promise<boolean> {
    delivery.attemptCount = (delivery.attemptCount ?? 0) + 1;
    let status = 0;
    let responseBody = "";

    try {
      if (webhook.connectorType === "mailchimp") {
        // Connector owns the HTTP exchange (fixed Mailchimp host, own auth, possibly multi-step).
        const result = await MailchimpConnector.deliver(webhook, delivery);
        status = result.status;
        responseBody = result.responseBody;
      } else {
        const signature = WebhookSigner.sign(webhook.secret, delivery.payload);
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const res = await SafeHttp.post(webhook.url, {
          "Content-Type": "application/json",
          "User-Agent": "B1-Webhooks/1.0",
          "X-B1-Event": delivery.event,
          "X-B1-Delivery-Id": delivery.id,
          "X-B1-Signature": signature,
          "X-B1-Signature-V2": WebhookSigner.signV2(webhook.secret, timestamp, delivery.payload),
          "X-B1-Timestamp": timestamp
        }, delivery.payload, REQUEST_TIMEOUT_MS, MAX_RESPONSE_BODY);
        status = res.status;
        responseBody = res.body;
      }
    } catch (e) {
      responseBody = ("Request failed: " + ((e as Error | undefined)?.message ?? String(e))).slice(0, MAX_RESPONSE_BODY);
    }

    const success = status >= 200 && status < 300;
    delivery.responseStatus = status || null;
    delivery.responseBody = responseBody;

    if (success) {
      delivery.status = "succeeded";
      delivery.nextAttemptAt = null;
      delivery.dateCompleted = new Date();
      await repos.webhook.resetFailures(webhook.churchId, webhook.id);
    } else {
      const next = WebhookRetryPolicy.nextAttemptAt(delivery.attemptCount);
      if (next) {
        delivery.status = "failed";
        delivery.nextAttemptAt = next;
      } else {
        delivery.status = "exhausted";
        delivery.nextAttemptAt = null;
        delivery.dateCompleted = new Date();
        await repos.webhook.recordExhaustion(webhook.churchId, webhook.id);
      }
    }

    await repos.webhookDelivery.update(delivery);
    return success;
  }
}
