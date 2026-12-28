import { createHash } from "crypto";
import https from "https";
import { WebPushSender, type VapidDetails } from "./WebPushSender.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { SafeHttp } from "../../../shared/webhooks/SafeHttp.js";
import { UrlValidator } from "../../../shared/webhooks/UrlValidator.js";

const publicHostsOnly = new https.Agent({ keepAlive: true, lookup: SafeHttp.guardedLookup });

export const WEB_PUSH_PREFIX = "webpush:";
// appName the installed B1Admin subscribes with; everything else is a member app.
export const B1_ADMIN_PUSH_APP = "B1AdminPwa";

// What a failed WebPushSender.send throws (a WebPushError), or any other error.
type PushSendError = { statusCode?: number; headers?: Record<string, string>; body?: string; message?: string } | null | undefined;

export interface WebPushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface WebPushDispatchResult {
  token: string;
  success: boolean;
  gone: boolean;
  retryable: boolean;
  statusCode?: number;
  endpoint?: string;
  endpointHost?: string;
  diagnosticCode?: string;
  errorMessage?: string;
}

export interface WebPushEndpointSummary {
  endpoint?: string;
  endpointHost?: string;
  endpointFingerprint?: string;
}

export class WebPushHelper {
  private static vapid: VapidDetails | null = null;

  private static fingerprint(value: string): string {
    return createHash("sha256").update(value).digest("hex").slice(0, 12);
  }

  private static summarizeEndpoint(endpoint?: string): WebPushEndpointSummary {
    if (!endpoint) return {};
    try {
      const url = new URL(endpoint);
      return {
        endpoint: endpoint.length > 160 ? `${endpoint.slice(0, 157)}...` : endpoint,
        endpointHost: url.host,
        endpointFingerprint: WebPushHelper.fingerprint(endpoint)
      };
    } catch {
      return {
        endpoint: endpoint.length > 160 ? `${endpoint.slice(0, 157)}...` : endpoint,
        endpointFingerprint: WebPushHelper.fingerprint(endpoint)
      };
    }
  }

  private static classifyError(err: PushSendError): { gone: boolean; retryable: boolean; diagnosticCode: string } {
    const statusCode: number | undefined = err?.statusCode;
    if (statusCode === 404 || statusCode === 410) return { gone: true, retryable: false, diagnosticCode: "subscription-gone" };
    if (statusCode === 401 || statusCode === 403) return { gone: false, retryable: false, diagnosticCode: "vapid-auth-failed" };
    if (statusCode === 400 || statusCode === 413) return { gone: false, retryable: false, diagnosticCode: "invalid-payload-or-subscription" };
    if (statusCode === 408 || statusCode === 425 || statusCode === 429) return { gone: false, retryable: true, diagnosticCode: "push-provider-throttled" };
    if (statusCode && statusCode >= 500) return { gone: false, retryable: true, diagnosticCode: "push-provider-server-error" };
    return { gone: false, retryable: true, diagnosticCode: "push-network-or-unknown-error" };
  }

  private static explainDiagnosticCode(diagnosticCode: string): string {
    switch (diagnosticCode) {
      case "subscription-gone":
        return "Push provider says the stored subscription is expired or no longer exists.";
      case "vapid-auth-failed":
        return "Push provider rejected the backend VAPID authentication. Check that the production private key matches the public key used by clients.";
      case "invalid-payload-or-subscription":
        return "Push provider rejected the request payload or the subscription object.";
      case "push-provider-throttled":
        return "Push provider temporarily throttled or asked for retry.";
      case "push-provider-server-error":
        return "Push provider returned a server error.";
      case "push-network-or-unknown-error":
        return "Network or unknown push delivery error while contacting the provider.";
      case "invalid-subscription-token":
        return "Stored token could not be decoded into a valid web push subscription.";
      case "web-push-not-configured":
        return "The backend does not have both VAPID keys loaded.";
      default:
        return "Unknown push diagnostic.";
    }
  }

  private static buildPayload(payload: Record<string, unknown>): string {
    return JSON.stringify({
      ...payload,
      sentAt: new Date().toISOString(),
      channel: "webpush",
      schemaVersion: 1
    });
  }

  static getConfigSummary() {
    return {
      enabled: WebPushHelper.isEnabled(),
      instanceId: process.env.HOSTNAME || `pid-${process.pid}`,
      nodeEnv: process.env.NODE_ENV || "",
      publicKeyFingerprint: Environment.webPushPublicKey ? WebPushHelper.fingerprint(Environment.webPushPublicKey) : "",
      privateKeyFingerprint: Environment.webPushPrivateKey ? WebPushHelper.fingerprint(Environment.webPushPrivateKey) : "",
      publicKeySource: Environment.webPushPublicKeySource || "unknown",
      privateKeySource: Environment.webPushPrivateKeySource || "unknown",
      subject: Environment.webPushSubject || "mailto:support@churchapps.org"
    };
  }

  static init() {
    if (WebPushHelper.vapid) return;
    if (!Environment.webPushPublicKey || !Environment.webPushPrivateKey) {
      console.warn("[webpush] vapid config missing", WebPushHelper.getConfigSummary());
      return;
    }
    const vapid = { subject: Environment.webPushSubject || "mailto:support@churchapps.org", publicKey: Environment.webPushPublicKey, privateKey: Environment.webPushPrivateKey };
    WebPushSender.validateVapid(vapid);
    WebPushHelper.vapid = vapid;
    console.debug("[webpush] vapid configured", WebPushHelper.getConfigSummary());
  }

  static isEnabled(): boolean {
    return !!(Environment.webPushPublicKey && Environment.webPushPrivateKey);
  }

  static isWebPushToken(token?: string): boolean {
    return !!token && token.startsWith(WEB_PUSH_PREFIX);
  }

  static encodeSubscription(sub: WebPushSubscriptionPayload): string {
    return WEB_PUSH_PREFIX + JSON.stringify({
      endpoint: sub.endpoint.trim(),
      keys: { p256dh: sub.keys.p256dh.trim(), auth: sub.keys.auth.trim() }
    });
  }

  static getEndpointFromToken(token?: string): string | null {
    if (!token) return null;
    const decoded = WebPushHelper.decodeSubscription(token);
    return decoded?.endpoint || null;
  }

  static getEndpointSummary(endpoint?: string): WebPushEndpointSummary {
    return WebPushHelper.summarizeEndpoint(endpoint);
  }

  private static decodeSubscription(token: string): WebPushSubscriptionPayload | null {
    if (!WebPushHelper.isWebPushToken(token)) return null;
    try {
      const parsed = JSON.parse(token.substring(WEB_PUSH_PREFIX.length));
      if (!parsed?.endpoint || !parsed?.keys?.p256dh || !parsed?.keys?.auth) return null;
      return {
        endpoint: String(parsed.endpoint).trim(),
        keys: {
          p256dh: String(parsed.keys.p256dh).trim(),
          auth: String(parsed.keys.auth).trim()
        }
      };
    } catch {
      return null;
    }
  }

  static async sendBulkMessages(tokens: string[], title: string, body: string): Promise<WebPushDispatchResult[]> {
    return WebPushHelper.sendBulk(tokens, { title, body });
  }

  static async sendBulkTypedMessages(
    tokens: string[],
    title: string,
    body: string,
    type: string,
    contentId: string,
    extra?: Record<string, unknown>
  ): Promise<WebPushDispatchResult[]> {
    return WebPushHelper.sendBulk(tokens, { title, body, type, contentId, ...(extra || {}) });
  }

  private static async sendBulk(tokens: string[], payload: Record<string, unknown>): Promise<WebPushDispatchResult[]> {
    if (!tokens.length) return [];
    if (!WebPushHelper.isEnabled()) {
      return tokens.map((token) => ({
        token,
        success: false,
        gone: false,
        retryable: false,
        diagnosticCode: "web-push-not-configured",
        errorMessage: "web-push not configured"
      }));
    }
    WebPushHelper.init();

    const body = WebPushHelper.buildPayload(payload);
    const topic = WebPushHelper.fingerprint(`${payload.type || "notification"}:${payload.contentId || "unknown"}`).slice(0, 32);
    console.info("[webpush] bulk send start", {
      ...WebPushHelper.getConfigSummary(),
      tokenCount: tokens.length,
      payloadType: payload.type || "notification",
      contentId: payload.contentId || "unknown",
      topic,
      bodyLength: body.length
    });
    const results = await Promise.all(
      tokens.map(async (token): Promise<WebPushDispatchResult> => {
        const sub = WebPushHelper.decodeSubscription(token);
        if (!sub) {
          console.warn("[webpush] skipped invalid stored token", {
            ...WebPushHelper.getConfigSummary(),
            payloadType: payload.type || "notification",
            contentId: payload.contentId || "unknown"
          });
          return {
            token,
            success: false,
            gone: true,
            retryable: false,
            diagnosticCode: "invalid-subscription-token",
            errorMessage: "invalid subscription"
          };
        }
        const endpointSummary = WebPushHelper.summarizeEndpoint(sub.endpoint);
        console.info("[webpush] send attempt", {
          ...WebPushHelper.getConfigSummary(),
          payloadType: payload.type || "notification",
          contentId: payload.contentId || "unknown",
          endpointHost: endpointSummary.endpointHost,
          endpointFingerprint: endpointSummary.endpointFingerprint,
          subscriptionKeyLengths: {
            p256dh: sub.keys.p256dh.length,
            auth: sub.keys.auth.length
          },
          topic
        });
        try {
          // The endpoint comes from the subscriber, so it may only reach public hosts.
          if (UrlValidator.isBlockedHostname(new URL(sub.endpoint).hostname)) throw new Error("Push endpoint host is not allowed");
          await WebPushSender.send(sub, body, WebPushHelper.vapid, {
            agent: publicHostsOnly,
            TTL: 60 * 60 * 24,
            urgency: "high",
            topic
          });
          console.info("[webpush] send success", {
            ...WebPushHelper.getConfigSummary(),
            endpointHost: endpointSummary.endpointHost,
            endpointFingerprint: endpointSummary.endpointFingerprint,
            payloadType: payload.type || "notification",
            contentId: payload.contentId || "unknown",
            topic
          });
          return {
            token,
            success: true,
            gone: false,
            retryable: false,
            endpoint: endpointSummary.endpoint,
            endpointHost: endpointSummary.endpointHost
          };
        } catch (caught) {
          const err = caught as PushSendError;
          const statusCode: number | undefined = err?.statusCode;
          const classification = WebPushHelper.classifyError(err);
          console.error("[webpush] send failed", {
            ...WebPushHelper.getConfigSummary(),
            statusCode,
            diagnosticCode: classification.diagnosticCode,
            diagnosticHelp: WebPushHelper.explainDiagnosticCode(classification.diagnosticCode),
            endpointHost: endpointSummary.endpointHost,
            endpointFingerprint: endpointSummary.endpointFingerprint,
            payloadType: payload.type || "notification",
            contentId: payload.contentId || "unknown",
            topic,
            responseHeaders: err?.headers,
            responseBody: err?.body,
            message: err?.message
          });
          return {
            token,
            success: false,
            gone: classification.gone,
            retryable: classification.retryable,
            statusCode,
            endpoint: endpointSummary.endpoint,
            endpointHost: endpointSummary.endpointHost,
            diagnosticCode: classification.diagnosticCode,
            errorMessage: err?.message || String(err)
          };
        }
      })
    );
    return results;
  }
}
