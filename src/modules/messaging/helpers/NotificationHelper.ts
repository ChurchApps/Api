import { ArrayHelper, EmailHelper } from "@churchapps/apihelper";
import { Conversation, DeliveryLog, Device, Message, PrivateMessage, Notification, NotificationPreference, NotificationPreferenceOverride, NotificationEntityMute } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import { DeliveryHelper } from "./DeliveryHelper.js";
import { ExpoPushHelper } from "./ExpoPushHelper.js";
import { B1_ADMIN_PUSH_APP, WebPushHelper } from "./WebPushHelper.js";
import { NotificationCategoryHelper } from "./NotificationCategoryHelper.js";
import { PreferenceGateHelper } from "./PreferenceGateHelper.js";
import { ForeignPersonRow, MembershipRepos } from "./ForeignRepos.js";
import axios from "axios";
import { Environment } from "../../../shared/helpers/Environment.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { ChurchEmailLimiter } from "../../../shared/helpers/ChurchEmailLimiter.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { getMembershipModuleGateway } from "../../../shared/modules/MembershipModuleGateway.js";

export interface NotificationDebugStep {
  step: string;
  status: "start" | "ok" | "warn" | "error";
  data?: Record<string, unknown>;
}

export interface NotificationDebugTrace {
  steps: NotificationDebugStep[];
}

export interface CreateNotificationOptions {
  deliveryStartLevel?: number;
  appOnly?: boolean; // app alert whose confirmation workflow owns email/SMS
  deliveryTitle?: string;
  navData?: Record<string, unknown>;
  category?: string; // preference opt-out axis (architecture §2.6); derived if omitted
  emailByPerson?: Record<string, { subject: string; html: string }>; // pre-rendered per-recipient email; only used when emailImmediate is set
  emailImmediate?: boolean; // send the rich email at creation time instead of the escalation/batch digest
  churchAuthored?: boolean; // emailByPerson carries church-written content, so it draws on ChurchEmailLimiter
}

export class NotificationHelper {
  private static repos: Repos;

  static init(repos: Repos) {
    NotificationHelper.repos = repos;
  }

  private static ensureInitialized() {
    if (!NotificationHelper.repos) {
      throw new Error("NotificationHelper not initialized. Call NotificationHelper.init(repos) first.");
    }
  }

  private static logDelivery = async (
    churchId: string,
    personId: string,
    contentType: string,
    contentId: string,
    deliveryMethod: string,
    success: boolean,
    deliveryAddress?: string,
    errorMessage?: string
  ) => {
    try {
      const log: DeliveryLog = {
        churchId,
        personId,
        contentType,
        contentId,
        deliveryMethod,
        success,
        deliveryAddress,
        errorMessage
      };
      await NotificationHelper.repos.deliveryLog.save(log);
    } catch {
      console.error("Failed to log delivery attempt");
    }
  };

  private static deleteInvalidToken = async (fcmToken: string) => {
    try {
      await NotificationHelper.repos.device.deleteByFcmToken(fcmToken);
      console.log("Deleted invalid push token");
    } catch {
      console.error("Failed to delete invalid token");
    }
  };

  private static deviceSortTime = (device: Device): number => {
    const lastActive = device.lastActiveDate ? new Date(device.lastActiveDate).getTime() : 0;
    const registered = device.registrationDate ? new Date(device.registrationDate).getTime() : 0;
    return Math.max(lastActive, registered);
  };

  private static prepareWebPushDevices = (devices: Device[]): { activeTokens: string[]; staleTokens: string[]; activeDevices: Device[] } => {
    const byEndpoint = new Map<string, Device>();
    const staleTokens: string[] = [];

    for (const device of devices) {
      const token = device.fcmToken;
      if (!WebPushHelper.isWebPushToken(token)) continue;

      const endpoint = WebPushHelper.getEndpointFromToken(token);
      if (!endpoint) {
        staleTokens.push(token);
        continue;
      }

      const existing = byEndpoint.get(endpoint);
      if (!existing) {
        byEndpoint.set(endpoint, device);
        continue;
      }

      if (NotificationHelper.deviceSortTime(device) >= NotificationHelper.deviceSortTime(existing)) {
        if (existing.fcmToken) staleTokens.push(existing.fcmToken);
        byEndpoint.set(endpoint, device);
      } else {
        staleTokens.push(token);
      }
    }

    const activeDevices = Array.from(byEndpoint.values());
    return {
      activeDevices,
      activeTokens: activeDevices.map((device) => device.fcmToken).filter((token): token is string => !!token),
      staleTokens: [...new Set(staleTokens.filter(Boolean))]
    };
  };

  // B1Admin has no member screens, so it only gets notifications that open there. On a phone or browser with both
  // apps installed (same user agent) B1Admin takes those, so the person isn't alerted twice.
  private static routeDevicesByApp = (devices: Device[], contentType: string, navData?: Record<string, unknown>): Device[] => {
    const adminDevices = devices.filter((d) => d.appName === B1_ADMIN_PUSH_APP);
    if (adminDevices.length === 0) return devices;
    const link = typeof navData?.link === "string" ? navData.link : "";
    const innerType = String(navData?.innerType || contentType);
    const root = NotificationHelper.adminRoot();
    const opensInAdmin = link ? link === root || link.startsWith(root + "/") : innerType === "task" || innerType === "form";
    if (!opensInAdmin) return devices.filter((d) => d.appName !== B1_ADMIN_PUSH_APP);
    const adminAgents = new Set(adminDevices.map((d) => d.deviceInfo).filter(Boolean));
    return devices.filter((d) => d.appName === B1_ADMIN_PUSH_APP || !WebPushHelper.isWebPushToken(d.fcmToken) || !adminAgents.has(d.deviceInfo));
  };

  private static summarizePushDeviceForDebug = (device: Device): Record<string, unknown> => {
    const token = device.fcmToken || "";
    const isExpo = token.startsWith("ExponentPushToken[");
    const isWebPush = WebPushHelper.isWebPushToken(token);
    const endpoint = isWebPush ? WebPushHelper.getEndpointFromToken(token) : null;
    const endpointSummary = endpoint ? WebPushHelper.getEndpointSummary(endpoint) : {};

    return {
      id: device.id || null,
      appName: device.appName || null,
      tokenType: isExpo ? "expo" : (isWebPush ? "webpush" : (token ? "other" : "empty")),
      tokenLength: token.length,
      webPushCanDecodeEndpoint: isWebPush ? !!endpoint : undefined,
      endpointHost: endpointSummary.endpointHost || undefined,
      endpointFingerprint: endpointSummary.endpointFingerprint || undefined,
      likelyTruncated: isWebPush && !endpoint && token.length <= 255 ? true : undefined
    };
  };

  private static addDebugStep(trace: NotificationDebugTrace | undefined, step: string, status: NotificationDebugStep["status"], data?: Record<string, unknown>) {
    if (!trace) return;
    trace.steps.push({ step, status, ...(data ? { data } : {}) });
  }

  // Escalation levels: 0=socket, 1=push, 2=email
  static attemptDeliveryWithEscalation = async (
    churchId: string,
    personId: string,
    startLevel: number,
    title: string,
    body: string,
    contentType: string,
    contentId: string,
    navData?: Record<string, unknown>,
    category?: string,
    debugTrace?: NotificationDebugTrace
  ): Promise<string> => {
    this.ensureInitialized();
    const effectiveCategory = category ?? NotificationCategoryHelper.categoryFor(contentType, navData?.innerType as string | undefined);

    // Load prefs up-front: one pref read on hot path, reused by all gate levels.
    let pref = await NotificationHelper.repos.notificationPreference.loadByPersonId(churchId, personId);
    if (!pref) {
      pref = await this.createNotificationPref(churchId, personId);
    }
    // Skip mute query if no entity to mute, keeping delivery hot path lean.
    const needMutes = !!navData?.innerId;
    const [overrides, entityMutes] = (await Promise.all([
      NotificationHelper.repos.notificationPreferenceOverride.loadForPerson(churchId, personId),
      needMutes ? NotificationHelper.repos.notificationEntityMute.loadForPerson(churchId, personId) : Promise.resolve([])
    ])) as [NotificationPreferenceOverride[], NotificationEntityMute[]];
    const gateCtx = {
      pref,
      overrides: overrides || [],
      entityMutes: entityMutes || [],
      entityType: navData?.innerType as string | undefined,
      entityId: navData?.innerId as string | undefined
    };
    this.addDebugStep(debugTrace, "delivery-load-prefs", "ok", {
      allowPush: pref.allowPush,
      emailFrequency: pref.emailFrequency,
      category: effectiveCategory
    });

    // In-app/socket: muted items park (visible in inbox, no ping/badge/escalation). Socket success never stops here: always also evaluate push in the same pass (client SW suppresses the OS notification when the app is focused on that conversation).
    let socketDelivered = false;
    if (startLevel <= 0) {
      const inAppGate = PreferenceGateHelper.evaluate(churchId, personId, effectiveCategory, "in_app", gateCtx);
      if (!inAppGate.allow) {
        this.addDebugStep(debugTrace, "delivery-in-app-muted", "warn", { reason: inAppGate.reason, decision: inAppGate.decision });
        return "muted";
      }
      this.addDebugStep(debugTrace, "delivery-load-socket-connections", "start", { churchId, personId, contentType, contentId });
      const [connections, countsRaw] = await Promise.all([
        NotificationHelper.repos.connection.loadForNotification(churchId, personId),
        NotificationHelper.repos.notification.loadNewCounts(churchId, personId)
      ]);
      this.addDebugStep(debugTrace, "delivery-load-socket-connections", "ok", {
        connectionCount: connections.length,
        notificationCount: Number(countsRaw?.notificationCount) || 0,
        pmCount: Number(countsRaw?.pmCount) || 0
      });
      if (connections.length > 0) {
        const counts = {
          notificationCount: Number(countsRaw?.notificationCount) || 0,
          pmCount: Number(countsRaw?.pmCount) || 0
        };
        const deliveryCount = await DeliveryHelper.sendMessages(connections, {
          churchId,
          conversationId: contentType === "privateMessage"
            ? String(navData?.conversationId || "alert")
            : "alert",
          action: contentType === "privateMessage" ? "privateMessage" : "notification",
          data: { counts }
        });
        await Promise.all(connections.map((conn, index) => this.logDelivery(
          churchId,
          personId,
          contentType,
          contentId,
          "socket",
          index < deliveryCount,
          conn.socketId,
          index < deliveryCount ? undefined : "Socket delivery failed"
        )));
        socketDelivered = deliveryCount > 0;
        this.addDebugStep(debugTrace, "delivery-socket-send", deliveryCount > 0 ? "ok" : "warn", {
          attemptedConnectionCount: connections.length,
          deliveredCount: deliveryCount
        });
      }
    }

    if (startLevel <= 1) {
      const pushGate = PreferenceGateHelper.evaluate(churchId, personId, effectiveCategory, "push", gateCtx);
      if (!pushGate.allow) {
        this.addDebugStep(debugTrace, "delivery-push-gated", "warn", { reason: pushGate.reason, decision: pushGate.decision });
      }
      if (pushGate.allow) {
        const devices: Device[] = this.routeDevicesByApp(await NotificationHelper.repos.device.loadForPerson(churchId, personId), contentType, navData);
        const allTokens = devices.map((device) => device.fcmToken).filter((token) => !!token) as string[];
        const expoPushTokens = [...new Set(allTokens.filter((token) => token.startsWith("ExponentPushToken[")))];
        const { activeTokens: webPushTokens, staleTokens: staleWebPushTokens, activeDevices: activeWebPushDevices } = this.prepareWebPushDevices(devices);
        const deviceTokenDebug = devices.map((device) => this.summarizePushDeviceForDebug(device));
        console.debug("[chat-push] devices loaded", {
          churchId,
          personId,
          contentType,
          contentId,
          deviceCount: devices.length,
          deviceIds: devices.map((device) => device.id),
          expoPushCount: expoPushTokens.length,
          webPushCount: webPushTokens.length,
          staleWebPushCount: staleWebPushTokens.length,
          allowPush: pref.allowPush
        });
        this.addDebugStep(debugTrace, "delivery-load-devices", devices.length > 0 ? "ok" : "warn", {
          deviceCount: devices.length,
          deviceIds: devices.map((device) => device.id),
          expoPushCount: expoPushTokens.length,
          webPushCount: webPushTokens.length,
          staleWebPushCount: staleWebPushTokens.length,
          deviceTokenDebug
        });
        if (staleWebPushTokens.length > 0) {
          await Promise.all(staleWebPushTokens.map((token) => this.deleteInvalidToken(token)));
          this.addDebugStep(debugTrace, "delivery-delete-stale-webpush-tokens", "warn", { staleWebPushCount: staleWebPushTokens.length });
        }

        let anyPushSent = false;

        const badgeCountsRaw = await NotificationHelper.repos.notification.loadNewCounts(churchId, personId);
        const badgeCount = (Number(badgeCountsRaw?.notificationCount) || 0) + (Number(badgeCountsRaw?.pmCount) || 0);
        const pushNavData = { ...(navData || {}), badgeCount, churchId };

        if (expoPushTokens.length > 0) {
          try {
            const tickets = await ExpoPushHelper.sendBulkTypedMessages(expoPushTokens, title, body, contentType, contentId, pushNavData);
            await Promise.all(expoPushTokens.map((token, i) => {
              const ticket = tickets?.[i];
              const success = ticket?.status === "ok";
              const errorMsg = ticket?.status === "error" ? ticket.message : undefined;
              const logPromise = this.logDelivery(churchId, personId, contentType, contentId, "push", success, token, errorMsg);
              if (ticket?.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
                return Promise.all([logPromise, this.deleteInvalidToken(token)]);
              }
              return logPromise;
            }));
            anyPushSent = true;
            this.addDebugStep(debugTrace, "delivery-expo-push", "ok", { expoPushCount: expoPushTokens.length });
          } catch (error) {
            console.error("Push notification failed:", error);
            this.addDebugStep(debugTrace, "delivery-expo-push", "error", { expoPushCount: expoPushTokens.length, error: String(error) });
            await Promise.all(expoPushTokens.map((token) => this.logDelivery(churchId, personId, contentType, contentId, "push", false, token, String(error))));
          }
        }

        if (webPushTokens.length > 0) {
          console.info("[webpush] preparing notification send", {
            ...WebPushHelper.getConfigSummary(),
            churchId,
            personId,
            contentType,
            contentId,
            deviceIds: activeWebPushDevices.map((device) => device.id),
            endpointHosts: [
              ...new Set(activeWebPushDevices.map((device) => WebPushHelper.getEndpointFromToken(device.fcmToken || "")).filter(Boolean).map((endpoint) => {
                try {
                  return new URL(endpoint).host;
                } catch {
                  return "unknown";
                }
              }))
            ],
            staleDuplicateCount: staleWebPushTokens.length
          });
          try {
            const results = await WebPushHelper.sendBulkTypedMessages(webPushTokens, title, body, contentType, contentId, pushNavData);
            const retryableFailures = results.filter((r) => !r.success && r.retryable);
            const nonRetryableFailures = results.filter((r) => !r.success && !r.retryable);
            this.addDebugStep(debugTrace, "delivery-webpush-send", results.some((r) => r.success) ? "ok" : (retryableFailures.length > 0 ? "warn" : "error"), {
              webPushCount: webPushTokens.length,
              successCount: results.filter((r) => r.success).length,
              retryableFailureCount: retryableFailures.length,
              nonRetryableFailureCount: nonRetryableFailures.length,
              failures: results.filter((r) => !r.success).map((r) => ({
                statusCode: r.statusCode,
                diagnosticCode: r.diagnosticCode,
                endpointHost: r.endpointHost
              }))
            });
            await Promise.all(results.map((r) => {
              const details = [r.diagnosticCode, r.statusCode, r.endpointHost, r.errorMessage].filter((value) => value !== undefined && value !== "").join(" | ");
              const logPromise = this.logDelivery(churchId, personId, contentType, contentId, "push", r.success, r.token, details || undefined);
              return r.gone ? Promise.all([logPromise, this.deleteInvalidToken(r.token)]) : logPromise;
            }));
            if (retryableFailures.length > 0) {
              console.warn("[webpush] retryable delivery failures detected", {
                churchId,
                personId,
                contentType,
                contentId,
                retryableCount: retryableFailures.length
              });
            }
            if (nonRetryableFailures.length > 0) {
              console.error("[webpush] non-retryable delivery failures detected", {
                churchId,
                personId,
                contentType,
                contentId,
                failureCount: nonRetryableFailures.length,
                diagnosticCodes: [...new Set(nonRetryableFailures.map((r) => r.diagnosticCode).filter(Boolean))]
              });
            }
            anyPushSent = anyPushSent || results.some((r) => r.success);
            console.info("[chat-push] web push send results", {
              churchId,
              personId,
              contentType,
              contentId,
              successCount: results.filter((r) => r.success).length,
              retryableFailureCount: retryableFailures.length,
              nonRetryableFailureCount: nonRetryableFailures.length,
              failures: nonRetryableFailures.concat(retryableFailures).map((r) => ({
                statusCode: r.statusCode,
                diagnosticCode: r.diagnosticCode,
                endpointHost: r.endpointHost,
                errorMessage: r.errorMessage
              }))
            });
            if (!anyPushSent && retryableFailures.length > 0) {
              this.addDebugStep(debugTrace, "delivery-return-push-retryable", "warn", { reason: "retryable webpush failures" });
              return "push";
            }
          } catch (error) {
            console.error("Web push notification failed:", error);
            this.addDebugStep(debugTrace, "delivery-webpush-send", "error", { webPushCount: webPushTokens.length, error: String(error) });
            await Promise.all(webPushTokens.map((token) => this.logDelivery(churchId, personId, contentType, contentId, "push", false, token, String(error))));
          }
        }

        if (anyPushSent) {
          this.addDebugStep(debugTrace, "delivery-return-push", "ok", { anyPushSent });
          return "push"; // Stop here, let 30-min timer escalate if unread
        }
      }
    }

    if (socketDelivered) {
      this.addDebugStep(debugTrace, "delivery-return-socket", "ok", { socketDelivered: true });
      return "socket";
    }

    // Email (gated): covers emailFrequency="never" and per-category opt-out; otherwise queued for digest path.
    const emailGate = PreferenceGateHelper.evaluate(churchId, personId, effectiveCategory, "email", gateCtx);
    if (!emailGate.allow) {
      this.addDebugStep(debugTrace, "delivery-return-complete", "warn", { reason: emailGate.reason || "email suppressed" });
      return "complete"; // End of line, no email wanted
    }
    this.addDebugStep(debugTrace, "delivery-return-email", "ok", { emailFrequency: pref.emailFrequency });
    return "email";
  };

  static escalateDelivery = async () => {
    this.ensureInitialized();
    console.log("[NotificationHelper.escalateDelivery] Starting escalation check...");

    // Load notifications pending escalation. Direct-message rows (contentType
    // "privateMessage") now escalate here too, as ordinary notification rows.
    const pendingNotifications: Notification[] = await NotificationHelper.repos.notification.loadPendingEscalation();
    console.log("[NotificationHelper.escalateDelivery] Found " + pendingNotifications.length + " notifications pending escalation");
    for (const notification of pendingNotifications) {
      const currentLevel = notification.deliveryMethod === "socket" ? 0 : 1;
      const nextLevel = currentLevel + 1;
      const isPm = notification.contentType === "privateMessage";

      let title = "New Notification";
      if (notification.message.includes("Volunteer Requests:")) {
        title = "New Plan Assignment";
      } else {
        title = notification.message;
      }

      // Keep the delivery keyed on contentType so the push carries the DM type and
      // the service worker deep-links to the conversation via the sender's personId.
      const newMethod = isPm
        ? await this.attemptDeliveryWithEscalation(
          notification.churchId,
          notification.personId,
          nextLevel,
          notification.message,
          notification.message,
          "privateMessage",
          notification.contentId,
          { personId: notification.triggeredByPersonId },
          notification.category
        )
        : await this.attemptDeliveryWithEscalation(
          notification.churchId,
          notification.personId,
          nextLevel,
          title,
          notification.message,
          "notification",
          notification.id,
          { innerType: notification.contentType, innerId: notification.contentId, ...(notification.link ? { link: notification.link } : {}) },
          notification.category || undefined
        );

      notification.deliveryMethod = newMethod;
      await NotificationHelper.repos.notification.save(notification);
      console.log("[NotificationHelper.escalateDelivery] Notification " + notification.id + " escalated from " + (currentLevel === 0 ? "socket" : "push") + " to " + newMethod);
    }

    console.log("[NotificationHelper.escalateDelivery] Escalation complete");
    return { notificationsEscalated: pendingNotifications.length };
  };

  static checkShouldNotify = async (conversation: Conversation, message: Message, senderPersonId: string, _title?: string, debugTrace?: NotificationDebugTrace) => {
    this.ensureInitialized();
    this.addDebugStep(debugTrace, "notify-start", "start", {
      churchId: conversation.churchId,
      conversationId: conversation.id,
      contentType: conversation.contentType,
      senderPersonId,
      messageId: message.id
    });
    switch (conversation.contentType) {
      case "streamingLive":
        this.addDebugStep(debugTrace, "notify-skip-streaming-live", "warn", { reason: "streaming live chat disabled for notifications" });
        break;
      case "privateMessage": {
        const pm: PrivateMessage = await NotificationHelper.repos.privateMessage.loadByConversationId(conversation.churchId, conversation.id);
        if (!pm) {
          this.addDebugStep(debugTrace, "notify-load-private-message-row", "error", {
            churchId: conversation.churchId,
            conversationId: conversation.id
          });
          console.warn("[chat-push] private message notification skipped: conversation mapping not found", {
            churchId: conversation.churchId,
            conversationId: conversation.id,
            senderPersonId
          });
          break;
        }
        this.addDebugStep(debugTrace, "notify-load-private-message-row", "ok", {
          privateMessageId: pm.id,
          fromPersonId: pm.fromPersonId,
          toPersonId: pm.toPersonId
        });

        const participants = [pm.fromPersonId, pm.toPersonId].filter((value): value is string => !!value);
        if (!senderPersonId || !participants.includes(senderPersonId)) {
          this.addDebugStep(debugTrace, "notify-validate-private-message-sender", "error", { senderPersonId, participants });
          console.warn("[chat-push] private message notification skipped: sender is not a conversation participant", { churchId: conversation.churchId, conversationId: conversation.id, senderPersonId, fromPersonId: pm.fromPersonId, toPersonId: pm.toPersonId, messageId: message.id });
          pm.notifyPersonId = null;
          await NotificationHelper.repos.privateMessage.save(pm);
          break;
        }
        this.addDebugStep(debugTrace, "notify-validate-private-message-sender", "ok", {
          senderPersonId,
          participants
        });

        pm.notifyPersonId = pm.fromPersonId === senderPersonId ? pm.toPersonId : pm.fromPersonId;
        const recipientDevices = pm.notifyPersonId
          ? await NotificationHelper.repos.device.loadForPerson(conversation.churchId, pm.notifyPersonId)
          : [];
        console.debug("[chat-push] targets", {
          churchId: conversation.churchId,
          conversationId: conversation.id,
          senderPersonId,
          recipientPersonIds: pm.notifyPersonId ? [pm.notifyPersonId] : [],
          deviceCount: recipientDevices.length,
          deviceIds: recipientDevices.map((device) => device.id),
          contentType: conversation.contentType
        });
        if (!pm.notifyPersonId) {
          this.addDebugStep(debugTrace, "notify-resolve-private-message-recipient", "error", {
            fromPersonId: pm.fromPersonId,
            toPersonId: pm.toPersonId,
            senderPersonId
          });
          console.warn("[chat-push] private message notification skipped: recipient could not be resolved", {
            churchId: conversation.churchId,
            conversationId: conversation.id,
            senderPersonId,
            fromPersonId: pm.fromPersonId,
            toPersonId: pm.toPersonId,
            messageId: message.id
          });
          await NotificationHelper.repos.privateMessage.save(pm);
          break;
        }
        this.addDebugStep(debugTrace, "notify-resolve-private-message-recipient", "ok", {
          notifyPersonId: pm.notifyPersonId,
          recipientDeviceCount: recipientDevices.length,
          recipientDeviceIds: recipientDevices.map((device) => device.id)
        });

        // Persist notifyPersonId first so unread count query includes this new message.
        await NotificationHelper.repos.privateMessage.save(pm);
        this.addDebugStep(debugTrace, "notify-save-private-message-target", "ok", {
          privateMessageId: pm.id,
          notifyPersonId: pm.notifyPersonId
        });

        // Notifications row owns delivery state/escalation. Reuse existing unread row so consecutive messages share one escalation unit; every message pings socket.
        const existingDmRows = (await NotificationHelper.repos.notification.loadExistingUnread(conversation.churchId, "privateMessage", pm.id)) || [];
        let dmNotification: Notification = (existingDmRows || []).find((n) => n.personId === pm.notifyPersonId);
        if (!dmNotification) {
          dmNotification = await NotificationHelper.repos.notification.save({
            churchId: conversation.churchId,
            personId: pm.notifyPersonId,
            contentType: "privateMessage",
            contentId: pm.id,
            timeSent: new Date(),
            isNew: true,
            message: `New Message from ${message.displayName}`,
            triggeredByPersonId: senderPersonId,
            category: "direct_messages"
          });
        }

        // Start at level 0 (socket). navData.personId = the OTHER party (sender) so SW deep-links to /mobile/messages/{senderPersonId}.
        const deliveryMethod = await this.attemptDeliveryWithEscalation(
          message.churchId,
          pm.notifyPersonId,
          0, // Start at socket level
          `New Message from ${message.displayName}`,
          message.content,
          "privateMessage",
          pm.id || conversation.id,
          { personId: senderPersonId, conversationId: conversation.id },
          undefined, // category derived from contentType ("privateMessage" -> direct_messages)
          debugTrace
        );

        dmNotification.deliveryMethod = deliveryMethod;
        if (deliveryMethod === "muted") {
          dmNotification.isNew = false;
          pm.notifyPersonId = null;
          await NotificationHelper.repos.privateMessage.save(pm);
        }
        await NotificationHelper.repos.notification.save(dmNotification);
        this.addDebugStep(debugTrace, "notify-save-private-message-delivery-method", "ok", {
          privateMessageId: pm.id,
          notificationId: dmNotification.id,
          deliveryMethod
        });
        break;
      }
      case "eventRequest":
        await NotificationHelper.notifyEventRequest(conversation, senderPersonId);
        break;
      default: {
        const subscribers = (conversation.contentType === "task" || conversation.contentType === "workflowCard")
          ? await NotificationHelper.loadTaskNoteRecipients(conversation, senderPersonId)
          : await NotificationHelper.loadSubscribers(conversation, senderPersonId);
        const recipientDevices = subscribers.length > 0
          ? (await Promise.all(subscribers.map((personId) => NotificationHelper.repos.device.loadForPerson(conversation.churchId, personId)))).flat()
          : [];
        console.debug("[chat-push] targets", {
          churchId: conversation.churchId,
          conversationId: conversation.id,
          senderPersonId,
          recipientPersonIds: subscribers,
          deviceCount: recipientDevices.length,
          deviceIds: recipientDevices.map((device) => device.id),
          contentType: conversation.contentType
        });
        if (subscribers.length > 0) {
          const title = await NotificationHelper.resolveConversationTitle(conversation);
          const link = await NotificationHelper.resolveNoteLink(conversation);
          await this.createNotifications(subscribers, conversation.churchId, conversation.contentType, conversation.contentId, title ? "New message: " + title : "New message", link, senderPersonId);
        }
        break;
      }
    }
  };

  // Subscription model: latest action per person wins (real comment auto-subscribes; subscription marker toggles state). Iterate chronologically.
  private static loadSubscribers = async (conversation: Conversation, senderPersonId: string): Promise<string[]> => {
    const stateByPerson = await NotificationHelper.loadSubscriptionStates(conversation);
    return Array.from(stateByPerson.entries())
      .filter(([, subscribed]) => subscribed)
      .map(([personId]) => personId)
      .filter((pid) => pid !== senderPersonId);
  };

  // Task and workflow card notes (ChurchAppsSupport#1811): the thread's subscribers plus the assignee (or each member of
  // the assigned group), unless they turned the thread off. The creator is not added: join-request and account-deletion
  // tasks are created in the member's name, and staff notes must not reach that member.
  private static loadTaskNoteRecipients = async (conversation: Conversation, senderPersonId: string): Promise<string[]> => {
    const stateByPerson = await NotificationHelper.loadSubscriptionStates(conversation);
    const recipients = new Set(Array.from(stateByPerson.entries()).filter(([, subscribed]) => subscribed).map(([personId]) => personId));
    try {
      const { getDoingModuleGateway } = await import("../../../shared/modules/DoingModuleGateway.js");
      const task = conversation.contentId ? await getDoingModuleGateway().loadTask(conversation.churchId, conversation.contentId) : null;
      let assigneeIds: string[] = [];
      if (task?.assignedToId && task.assignedToType === "person") assigneeIds = [task.assignedToId];
      else if (task?.assignedToId && task.assignedToType === "group") assigneeIds = (await getMembershipModuleGateway().loadGroupMemberPersonIds(conversation.churchId, task.assignedToId)) || [];
      assigneeIds.forEach((personId) => { if (stateByPerson.get(personId) !== false) recipients.add(personId); });
    } catch (e) {
      console.warn("[NotificationHelper.loadTaskNoteRecipients] could not load the assignee", { churchId: conversation.churchId, contentId: conversation.contentId, error: (e as Error)?.message });
    }
    recipients.delete(senderPersonId);
    return Array.from(recipients);
  };

  // Latest action per person: true = subscribed, false = turned off.
  private static loadSubscriptionStates = async (conversation: Conversation): Promise<Map<string, boolean>> => {
    const allMessages: Message[] = await NotificationHelper.repos.message.loadLatestPerPerson(conversation.churchId, conversation.id);
    const sorted = [...allMessages].sort((a, b) => {
      const ta = a.timeSent ? new Date(a.timeSent).getTime() : 0;
      const tb = b.timeSent ? new Date(b.timeSent).getTime() : 0;
      return ta - tb;
    });
    const stateByPerson = new Map<string, boolean>();
    sorted.forEach((m) => {
      if (!m.personId) return;
      if (m.messageType === "subscription") {
        stateByPerson.set(m.personId, m.content !== "off");
      } else {
        stateByPerson.set(m.personId, true);
      }
    });
    return stateByPerson;
  };

  // Event request discussion (ChurchAppsSupport#1676). The requester always hears about a reply, even
  // before posting; on the staff side it is whoever has joined the thread plus whoever decided the request.
  // Each side gets the link to its own screen: My Requests in the app, the approvals inbox in B1 Admin.
  private static notifyEventRequest = async (conversation: Conversation, senderPersonId: string) => {
    if (!conversation.contentId) return;
    const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
    const event: { id?: string; title?: string | null; requestedBy?: string | null; resolvedBy?: string | null } | null = await getContentModuleGateway().loadEvent(conversation.churchId, conversation.contentId);
    if (!event) return;
    const requesterId = event.requestedBy || "";
    const staffIds = new Set((await NotificationHelper.loadSubscribers(conversation, senderPersonId)).filter((id) => id !== requesterId));
    if (event.resolvedBy && event.resolvedBy !== senderPersonId && event.resolvedBy !== requesterId) staffIds.add(event.resolvedBy);
    const message = `New message: ${event.title || "Event"} (event request)`;
    const query = "?request=" + encodeURIComponent(conversation.contentId);
    if (requesterId && requesterId !== senderPersonId) {
      await this.createNotifications([requesterId], conversation.churchId, "eventRequest", conversation.contentId, message, "/mobile/myRequests" + query, senderPersonId);
    }
    if (staffIds.size > 0) {
      await this.createNotifications(Array.from(staffIds), conversation.churchId, "eventRequest", conversation.contentId, message, NotificationHelper.adminRoot() + "/calendars/approvals" + query, senderPersonId);
    }
  };

  static createNotifications = async (peopleIds: string[], churchId: string, contentType: string, contentId: string, message: string, link?: string, triggeredByPersonId?: string, options?: CreateNotificationOptions) => {
    this.ensureInitialized();
    const category = options?.category ?? NotificationCategoryHelper.categoryFor(contentType);
    const notifications: Notification[] = [];
    // Callers pass request-supplied ids; never notify (or email) people outside this church.
    const inChurch = new Set(await this.peopleInChurch(churchId, peopleIds));
    peopleIds.filter((personId) => inChurch.has(personId)).forEach((personId: string) => {
      const notification: Notification = {
        churchId,
        personId,
        contentType,
        contentId,
        timeSent: new Date(),
        isNew: true,
        message,
        link,
        triggeredByPersonId,
        category
      };
      notifications.push(notification);
    });

    if (notifications.length === 0) return [];

    // Don't re-notify same event, except emailImmediate (reminders, staff "email all", workflow steps) where producers own dedup (ledger/intent).
    if (!options?.emailImmediate) {
      let existing = (await NotificationHelper.repos.notification.loadExistingUnread(notifications[0].churchId, notifications[0].contentType, notifications[0].contentId)) || [];
      // A task's "new task" alert and its notes share contentType + id; each kind only folds into an unread row of the same kind (#1811).
      if (contentType === "task" || contentType === "workflowCard") {
        const isNote = (text?: string) => (text || "").startsWith("New message");
        existing = existing.filter((n) => isNote(n.message) === isNote(message));
      }
      const suppressedPersonIds: string[] = [];
      for (let i = notifications.length - 1; i >= 0; i--) {
        if (existing.length > 0 && ArrayHelper.getAll(existing, "personId", notifications[i].personId).length > 0) {
          suppressedPersonIds.push(notifications[i].personId);
          notifications.splice(i, 1);
        }
      }
      if (suppressedPersonIds.length > 0) {
        console.debug("[chat-push] notification suppressed by unread existing", {
          churchId,
          contentType,
          contentId,
          suppressedPersonIds
        });
      }
    }
    if (notifications.length > 0) {
      const emailAddresses = new Map<string, string>();
      if (options?.emailImmediate) {
        const emailData = (await this.getEmailData(notifications.map((n) => ({ personId: n.personId }) as NotificationPreference))) || [];
        emailData.forEach((e) => { if (e?.id && e?.email) emailAddresses.set(e.id, e.email); });
      }

      const promises: Promise<Notification>[] = [];
      notifications.forEach((n) => {
        const promise = NotificationHelper.repos.notification.save(n).then(async (notification) => {
          // Use escalation logic - start at level 0 (socket)
          let title = "New Notification";
          if (n.message.includes("Volunteer Requests:")) {
            title = "New Plan Assignment";
          } else if (n.message.startsWith("New message:")) {
            title = n.message;
          } else {
            title = n.message;
          }

          // Forward content type/id so SW deep-links to actual conversation/group instead of notifications list.
          const deliveryMethod = await NotificationHelper.attemptDeliveryWithEscalation(
            n.churchId,
            n.personId,
            options?.appOnly ? 1 : (options?.deliveryStartLevel ?? 0),
            options?.deliveryTitle || title,
            n.message,
            "notification",
            notification.id,
            { innerType: n.contentType, innerId: n.contentId, ...(n.link ? { link: n.link } : {}), ...(options?.navData || {}) },
            n.category
          );

          notification.deliveryMethod = options?.appOnly ? "complete" : deliveryMethod;
          // Muted rows parked: isNew=false keeps out of badge counts and stops escalation.
          if (deliveryMethod === "muted") notification.isNew = false;
          await NotificationHelper.repos.notification.save(notification);

          if (options?.emailImmediate) {
            await NotificationHelper.applyImmediateEmail(notification, emailAddresses.get(n.personId), options);
          }

          return notification;
        });
        promises.push(promise);
      });
      const result = await Promise.all(promises);
      return result;
    } else return [];
  };

  // Post-escalation rich email (gated, immediate instead of digest). No address leaves row as escalation left it.
  private static applyImmediateEmail = async (notification: Notification, email: string | undefined, options: CreateNotificationOptions) => {
    if (!email) return;

    const pref = await NotificationHelper.repos.notificationPreference.loadByPersonId(notification.churchId, notification.personId);
    const overrides = (await NotificationHelper.repos.notificationPreferenceOverride.loadForPerson(notification.churchId, notification.personId)) || [];
    const gate = PreferenceGateHelper.evaluate(notification.churchId, notification.personId, notification.category || "", "email", { pref, overrides });

    if (!gate.allow) {
      notification.deliveryMethod = "complete";
      await NotificationHelper.repos.notification.save(notification);
      return;
    }

    const custom = options.emailByPerson?.[notification.personId];
    const subject = custom?.subject || options.deliveryTitle || notification.message;
    const html = custom?.html || (NotificationHelper.escapeHtml(notification.message) + (/^https?:\/\//i.test(notification.link || "") ? ` <a href="${NotificationHelper.escapeHtml(notification.link)}">View Details</a>` : ""));

    let reservationId: string | undefined;
    if (options.churchAuthored) {
      const reserved = await ChurchEmailLimiter.reserve(notification.churchId, "workflowEmail", [{ address: email, personId: notification.personId, contentId: notification.id }]);
      if (!reserved) {
        await this.logDelivery(notification.churchId, notification.personId, "notification", notification.id, "email", false, email, "Daily email limit reached");
        return;
      }
      reservationId = reserved[0];
    }

    try {
      const logo = options.churchAuthored ? await this.churchLogo(notification.churchId) : undefined;
      await EmailHelper.sendTemplatedEmail(await this.churchFrom(notification.churchId), email, "B1.church", NotificationHelper.adminRoot(), subject, html, "ChurchEmailTemplate.html", undefined, logo);
      if (reservationId) await ChurchEmailLimiter.settle(notification.churchId, reservationId, true);
      else await this.logDelivery(notification.churchId, notification.personId, "notification", notification.id, "email", true, email);
      notification.deliveryMethod = "complete";
      await NotificationHelper.repos.notification.save(notification);
    } catch (e) {
      if (reservationId) await ChurchEmailLimiter.settle(notification.churchId, reservationId, false, String(e));
      else await this.logDelivery(notification.churchId, notification.personId, "notification", notification.id, "email", false, email, String(e));
    }
  };

  // A durable workflow owns dedup and response-aware retries. Send one gated email
  // attempt here, without leaving an unread/digest queue entry after the request ends.
  static async sendWorkflowEmail(churchId: string, personId: string, taskId: string, email: string, subject: string, html: string): Promise<string> {
    this.ensureInitialized();
    if (!(await this.peopleInChurch(churchId, [personId])).includes(personId)) return "skipped (person is not in this church)";
    const pref = await this.repos.notificationPreference.loadByPersonId(churchId, personId);
    const overrides = await this.repos.notificationPreferenceOverride.loadForPerson(churchId, personId);
    const gate = PreferenceGateHelper.evaluate(churchId, personId, "serving_schedule", "email", { pref, overrides });
    if (!gate.allow) return `skipped (${gate.reason || gate.decision})`;
    const reservation = await ChurchEmailLimiter.reserve(churchId, "workflowEmail", [{ address: email, personId, contentId: taskId }]);
    if (!reservation) return "blocked (church email approval or daily limit)";
    try {
      await EmailHelper.sendTemplatedEmail(await this.churchFrom(churchId), email, "B1.church", NotificationHelper.adminRoot(), subject, html, "ChurchEmailTemplate.html", undefined, await this.churchLogo(churchId));
      await ChurchEmailLimiter.settle(churchId, reservation[0], true);
      return "sent";
    } catch (err) {
      await ChurchEmailLimiter.settle(churchId, reservation[0], false, String(err));
      throw err;
    }
  }

  // The install's own B1 Admin URL, so self-hosted emails link back to their domain.
  private static adminRoot(): string {
    return (Environment.b1AdminRoot || "https://admin.b1.church").replace(/\/$/, "");
  }

  // Sender shows the church's name; a failed lookup falls back to the bare support address.
  private static async churchFrom(churchId: string): Promise<string> {
    try {
      const church = await getMembershipModuleGateway().loadChurch(churchId);
      return TransactionalEmailHelper.fromAddress(church?.name);
    } catch {
      return TransactionalEmailHelper.fromAddress();
    }
  }

  private static async churchLogo(churchId: string): Promise<string | undefined> {
    try {
      return TransactionalEmailHelper.logoUrl(await getMembershipModuleGateway().loadSetting(churchId, "logoLight"));
    } catch {
      return undefined;
    }
  }

  // Legacy push paths (§4.5) route through gate so opt-outs/master-mute/quiet-hours honored.
  private static pushAllowed = async (churchId: string, personId: string, category: string): Promise<boolean> => {
    const pref = await NotificationHelper.repos.notificationPreference.loadByPersonId(churchId, personId);
    const overrides = (await NotificationHelper.repos.notificationPreferenceOverride.loadForPerson(churchId, personId)) || [];
    return PreferenceGateHelper.evaluate(churchId, personId, category, "push", { pref, overrides }).allow;
  };

  static notifyUser = async (churchId: string, personId: string, title: string = "New Notification") => {
    this.ensureInitialized();
    let method = "";
    const _deliveryCount = 0;

    const connections = await NotificationHelper.repos.connection.loadForNotification(churchId, personId);
    if (connections.length > 0) {
      const deliveryCount = await DeliveryHelper.sendMessages(connections, {
        churchId,
        conversationId: "alert",
        action: "notification",
        data: {}
      });
      if (deliveryCount > 0) method = "socket";
    }

    const devices: Device[] = await NotificationHelper.repos.device.loadForPerson(churchId, personId);

    const allowPush = await this.pushAllowed(churchId, personId, NotificationCategoryHelper.categoryFor("notification"));
    if (devices.length > 0 && allowPush) {
      try {
        const allTokens = devices.map((device) => device.fcmToken).filter((token) => !!token) as string[];
        const expoPushTokens = [...new Set(allTokens.filter((token) => token.startsWith("ExponentPushToken[")))];
        const { activeTokens: webPushTokens, staleTokens: staleWebPushTokens } = this.prepareWebPushDevices(devices);
        if (staleWebPushTokens.length > 0) {
          await Promise.all(staleWebPushTokens.map((token) => this.deleteInvalidToken(token)));
        }

        if (expoPushTokens.length > 0) {
          await ExpoPushHelper.sendBulkMessages(expoPushTokens, title, title);
          method = "push";
        }

        if (webPushTokens.length > 0) {
          const results = await WebPushHelper.sendBulkMessages(webPushTokens, title, title);
          for (const r of results) {
            if (r.gone) await this.deleteInvalidToken(r.token);
          }
          const retryableFailures = results.filter((r) => !r.success && r.retryable);
          if (retryableFailures.length > 0) {
            console.warn("[webpush] notifyUser retryable failures", {
              churchId,
              personId,
              retryableCount: retryableFailures.length
            });
          }
          if (results.some((r) => r.success)) method = "push";
          else if (retryableFailures.length > 0) method = "push";
        }
      } catch (error) {
        // Log the error but don't throw - we still want to return the method if socket delivery worked
        console.error("Push notification failed for notifyUser:", error);
      }
    }

    return method;
  };

  static sendEmailNotifications = async (frequency: string) => {
    const startTime = Date.now();
    console.debug("[NotificationHelper.sendEmailNotifications] ========== START ==========");
    console.debug("[NotificationHelper.sendEmailNotifications] Frequency: " + frequency + ", Timestamp: " + new Date().toISOString());

    this.ensureInitialized();
    console.debug("[NotificationHelper.sendEmailNotifications] Repos initialized check passed (" + (Date.now() - startTime) + "ms)");

    let promises: Promise<unknown>[] = [];

    // DMs now flow as notification rows (contentType "privateMessage"); no separate PM escalation queue.
    const rawNotifications = await NotificationHelper.repos.notification.loadUndelivered();
    const allNotifications: Notification[] = rawNotifications || [];
    console.debug("[NotificationHelper.sendEmailNotifications] Found " + allNotifications.length + " undelivered notifications");

    if (allNotifications.length === 0) {
      console.debug("[NotificationHelper.sendEmailNotifications] No undelivered items found, returning early");
      return;
    }

    const peopleIds = ArrayHelper.getIds(allNotifications, "personId");
    console.debug("[NotificationHelper.sendEmailNotifications] Processing " + peopleIds.length + " unique people");

    const notificationPrefs = await NotificationHelper.repos.notificationPreference.loadByPersonIds(peopleIds);

    const todoPrefs: NotificationPreference[] = [];
    for (const personId of peopleIds) {
      const notifications: Notification[] = ArrayHelper.getAll(allNotifications, "personId", personId);
      let pref = ArrayHelper.getOne(notificationPrefs, "personId", personId);
      if (!pref) {
        pref = await this.createNotificationPref(notifications[0]?.churchId, personId);
      }
      if (pref.emailFrequency === "never") {
        promises = promises.concat(this.markMethod(notifications, "complete"));
      } else if (pref.emailFrequency === frequency) {
        todoPrefs.push(pref);
      }
      // else: leave for the other timer (don't mark as "none")
    }

    console.debug("[NotificationHelper.sendEmailNotifications] " + todoPrefs.length + " people to process for '" + frequency + "' frequency");

    if (todoPrefs.length > 0) {
      const allEmailData = await this.getEmailData(todoPrefs);

      // Reply-to: the person who triggered each notification (DM sender, task
      // assigner, etc.) is carried on triggeredByPersonId.
      const triggerIds = [...new Set(allNotifications.map((n) => n.triggeredByPersonId).filter((id): id is string => !!id))];
      let triggerEmailData: { id?: string; email?: string }[] = [];
      if (triggerIds.length > 0) {
        const triggerPrefs = triggerIds.map((personId) => ({ personId } as NotificationPreference));
        triggerEmailData = await this.getEmailData(triggerPrefs);
      }

      // Batch-load every recipient's overrides once (mirrors the batched pref load above).
      const allOverrides = (await NotificationHelper.repos.notificationPreferenceOverride.loadByPersonIds(ArrayHelper.getIds(todoPrefs, "personId"))) || [];

      for (const pref of todoPrefs) {
        const allPersonNotifs: Notification[] = ArrayHelper.getAll(allNotifications, "personId", pref.personId);
        const emailData = ArrayHelper.getOne(allEmailData, "id", pref.personId);

        // Re-check preference gate per category; opted-out items marked complete (not emailed/re-queued).
        const overrides = ArrayHelper.getAll(allOverrides, "personId", pref.personId);
        const emailOk = (category: string) => PreferenceGateHelper.evaluate(pref.churchId, pref.personId, category, "email", { pref, overrides }).allow;
        const notifications = allPersonNotifs.filter((n) => emailOk(n.category || NotificationCategoryHelper.categoryFor(n.contentType)));
        const suppressedNotifs = allPersonNotifs.filter((n) => !notifications.includes(n));
        if (suppressedNotifs.length > 0) {
          promises.push(...this.markMethod(suppressedNotifs, "complete"));
        }

        // Reply-to = the trigger/sender of first item.
        let senderEmail: string | undefined;
        if (notifications.length > 0 && notifications[0].triggeredByPersonId) {
          const triggerData = ArrayHelper.getOne(triggerEmailData, "id", notifications[0].triggeredByPersonId);
          senderEmail = triggerData?.email;
        }

        if (emailData?.email && notifications.length > 0) {
          promises.push(this.sendEmailNotification(emailData.email, notifications, senderEmail, emailData));
        }
      }
    }
    await Promise.all(promises);
    if (todoPrefs.length > 0) console.log("[NotificationHelper.sendEmailNotifications] Processed " + todoPrefs.length + " people for '" + frequency + "' emails");
    console.debug("[NotificationHelper.sendEmailNotifications] ========== COMPLETE ==========");
    console.debug("[NotificationHelper.sendEmailNotifications] Total execution time: " + (Date.now() - startTime) + "ms");
    return { frequency, notificationsProcessed: allNotifications.length, emailsSent: promises.length };
  };

  static markMethod = (notifications: Notification[], method: string) => {
    const promises: Promise<Notification>[] = [];
    notifications.forEach((notification) => {
      notification.deliveryMethod = method;
      promises.push(NotificationHelper.repos.notification.save(notification));
    });
    return promises;
  };

  static createNotificationPref = async (churchId: string, personId: string) => {
    const pref: NotificationPreference = {
      churchId,
      personId,
      allowPush: true,
      emailFrequency: "daily"
    };
    const result = await NotificationHelper.repos.notificationPreference.save(pref);
    return result;
  };

  // conversations.title is a snapshot from the first message; group renames never sync it, so resolve the live name (issue #973)
  static resolveConversationTitle = async (conversation: Conversation): Promise<string> => {
    // Task and card note threads are stored as "Task #<id> Notes"; name the task instead (#1586)
    if ((conversation.contentType === "task" || conversation.contentType === "workflowCard") && conversation.contentId) {
      try {
        const { getDoingModuleGateway } = await import("../../../shared/modules/DoingModuleGateway.js");
        const task = await getDoingModuleGateway().loadTask(conversation.churchId, conversation.contentId);
        return task?.title ? task.title + " Notes" : conversation.title;
      } catch {
        return conversation.title;
      }
    }
    const groupId = conversation.groupId || ((conversation.contentType === "group" || conversation.contentType === "groupAnnouncement") ? conversation.contentId : null);
    if (!groupId || (conversation.contentType !== "group" && conversation.contentType !== "groupAnnouncement")) return conversation.title;
    try {
      const result = await axios.get(Environment.membershipApi + "/groups/public/" + conversation.churchId + "/" + groupId);
      return result.data?.name || conversation.title;
    } catch {
      return conversation.title;
    }
  };

  // Where a note was written, matching B1Admin's Notes feed (#1495). Group notes open in the app; the rest only exist in B1 Admin.
  static resolveNoteLink = async (conversation: Conversation): Promise<string | undefined> => {
    const id = conversation.contentId;
    if (!id) return undefined;
    const adminRoot = NotificationHelper.adminRoot();
    switch (conversation.contentType) {
      case "groupNote": return `/mobile/groups/${id}?openChat=1&chatTab=notes`;
      case "person":
      case "personConfidential": return `${adminRoot}/people/${id}?view=notes`;
      case "workflowCard": return `${adminRoot}/serving/tasks/${id}`;
      case "eventNote": {
        try {
          const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
          const event = await getContentModuleGateway().loadEvent(conversation.churchId, id);
          return event?.groupId ? `${adminRoot}/groups/${event.groupId}?view=calendar` : undefined;
        } catch {
          return undefined;
        }
      }
      default: return undefined;
    }
  };

  static peopleInChurch = async (churchId: string, peopleIds: string[]): Promise<string[]> => {
    if (!churchId || !peopleIds.length) return [];
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    return (await membershipRepos.person.loadByIds(churchId, [...new Set(peopleIds)])).map((p) => p.id);
  };

  static getEmailData = async (notificationPrefs: NotificationPreference[]) => {
    const peopleIds = ArrayHelper.getIds(notificationPrefs, "personId");
    if (!peopleIds.length) return [];
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const people: ForeignPersonRow[] = await membershipRepos.person.loadByIdsOnly(peopleIds);
    return people.map((p) => ({ id: p.id, email: p.email, firstName: p.firstName, displayName: p.displayName }));
  };

  private static escapeHtml(value: unknown): string {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  static sendEmailNotification = async (email: string, notifications: Notification[], senderEmail?: string, recipient?: { firstName?: string; displayName?: string }) => {
    const addresses = (email || "").split(/[;,\s]+/).map((s) => s.trim()).filter((s) => s.includes("@"));
    if (addresses.length === 0) return;

    const notifCount = notifications?.length || 0;
    if (notifCount === 0) return;

    const firstNotification = notifications[0];
    const allDms = notifications.every((n) => n.contentType === "privateMessage");
    let title = "";
    let content = "";

    if (notifCount === 1) {
      if (firstNotification.contentType === "privateMessage") {
        title = firstNotification.message;
        content = NotificationHelper.escapeHtml(firstNotification.message);
      } else if (firstNotification.message.includes("Volunteer Requests:")) {
        const match = firstNotification.message.match(/Volunteer Requests:\s*(.*?)\s*Please log in and confirm/);
        // Several people can share one address, so say who the request is for.
        const firstName = (recipient?.firstName || recipient?.displayName || "").trim().split(" ")[0];
        title = "New Notification: Volunteer Request" + (recipient?.displayName ? " for " + recipient.displayName : "");
        content = [
          "<h3>New Notification</h3>",
          "<h4>Volunteer Request</h4>",
          firstName ? "<p>Hi " + NotificationHelper.escapeHtml(firstName) + ",</p>" : "",
          "<h4>" + NotificationHelper.escapeHtml(match ? match[1].trim() : firstNotification.message) + "</h4>",
          (/^https?:\/\//i.test(firstNotification.link || "")
            ? "<a href='" + NotificationHelper.escapeHtml(firstNotification.link) + "' target='_blank'><button style='background-color: #0288d1; border:2px solid #0288d1; border-radius: 5px; color:white; cursor: pointer; padding: 5px'>View Details</button></a>"
            : ""),
          "<p>Please log in and confirm</p>"
        ].filter(Boolean).join("\n");
      } else {
        title = "New Notification: " + firstNotification.message;
        content = "New Notification: " + NotificationHelper.escapeHtml(firstNotification.message);
      }
    } else {
      title = notifCount + (allDms ? " New Message" : " New Notification") + "s";
      content = "<h3>" + title + "</h3><ul>" + notifications.map((n) => "<li>" + NotificationHelper.escapeHtml(n.message) + "</li>").join("") + "</ul>";
    }

    title = (title || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    const replyTo = senderEmail || undefined;

    // Delivered once any address got it; retrying the batch would re-send to the ones that succeeded.
    let emailSuccess = false;
    let emailError: string | undefined;
    const from = await NotificationHelper.churchFrom(firstNotification.churchId);
    for (const address of addresses) {
      try {
        await EmailHelper.sendTemplatedEmail(from, address, "B1.church", NotificationHelper.adminRoot(), title, content, "ChurchEmailTemplate.html", replyTo);
        emailSuccess = true;
      } catch (error) {
        emailError = String(error);
        console.error("[NotificationHelper.sendEmailNotification] Delivery failed");
      }
    }

    for (const notification of notifications) {
      const logType = notification.contentType === "privateMessage" ? "privateMessage" : "notification";
      await this.logDelivery(notification.churchId, notification.personId, logType, notification.id, "email", emailSuccess, email, emailError);
    }

    if (emailSuccess) {
      await Promise.all(this.markMethod(notifications, "complete"));
    } else {
      console.log("[NotificationHelper.sendEmailNotification] Email failed, NOT marking items as delivered");
    }
  };
}
