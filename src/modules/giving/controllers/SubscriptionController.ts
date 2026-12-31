import { controller, httpDelete, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import { GivingBaseController } from "./GivingBaseController.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { GatewayService } from "../../../shared/helpers/GatewayService.js";
import { InternalEventBus, SUBSCRIPTION_PAUSED } from "../../../shared/events/InternalEventBus.js";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { Customer, Gateway, Subscription } from "../models/index.js";
import { SubscriptionUpdateRequest } from "./types.js";

@controller("/giving/subscriptions")
export class SubscriptionController extends GivingBaseController {
  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.viewSummary)) return this.json(null, 401);
      else return await this.repos.subscription.load(au.churchId, id);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.viewSummary)) return this.json(null, 401);
      else return await this.repos.subscription.loadAll(au.churchId);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, SubscriptionUpdateRequest[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const promises: Promise<unknown>[] = [];

      for (const subscription of req.body) {
        const existingSub = await this.repos.subscription.load(au.churchId, subscription.id) as Subscription | null;

        const provider = subscription.provider;
        let gateway = provider
          ? await GatewayService.getGatewayForChurch(au.churchId, { provider }, this.repos.gateway).catch((): null => null)
          : null;

        if (!gateway && existingSub?.customerId) {
          const customer: Customer | null = await this.repos.customer.load(au.churchId, existingSub.customerId);
          if (customer?.provider) {
            gateway = await GatewayService.getGatewayForChurch(au.churchId, { provider: customer.provider }, this.repos.gateway).catch((): null => null);
          }
        }

        if (!gateway) {
          gateway = await GatewayService.getGatewayForChurch(au.churchId, { requiredCapability: "supportsSubscriptions" }, this.repos.gateway).catch((): null => null);
        }

        let permission = au.checkAccess(Permissions.donations.edit) || (!!au.personId && existingSub?.personId === au.personId);

        // Gateway-created schedules may have no local row; ask the provider to verify ownership.
        if (!permission && !existingSub && gateway && au.personId) {
          permission = await GatewayService.verifySubscriptionOwnership(gateway, subscription.id, au.personId, this.repos);
        }
        if (!permission) continue;

        if (gateway) {
          promises.push(GatewayService.updateSubscription(gateway, subscription));
        }
      }

      const results = await Promise.all(promises);
      return this.json(results);
    });
  }

  // authz-exempt: gated by resolveSubscriptionForAction(au, id, provider) — donations.edit or subscription owner (au.personId)
  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, { provider?: string; reason?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const provider = req.query?.provider?.toString() || req.body?.provider;
      const resolved = await this.resolveSubscriptionForAction(au, id, provider);
      if (!resolved.permission) return this.json(null, 401);
      if (!resolved.gateway) return this.json({ error: "No gateway configured" }, 400);

      try {
        await GatewayService.cancelSubscription(resolved.gateway, id, req.body?.reason);
        await this.repos.subscription.delete(au.churchId, id);
        if (resolved.subscription) await this.removeFunds(au.churchId, id);
        return this.json({ success: true });
      } catch (error) {
        console.error("Subscription cancellation failed:", error);
        return this.json({ error: "Subscription cancellation failed" }, 500);
      }
    });
  }

  // authz-exempt: gated by resolveSubscriptionForAction(au, id, provider) — donations.edit or subscription owner (au.personId)
  @httpPost("/:id/pause")
  public async pause(@requestParam("id") id: string, req: express.Request<{}, {}, { provider?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const provider = req.query?.provider?.toString() || req.body?.provider;
      const resolved = await this.resolveSubscriptionForAction(au, id, provider);
      if (!resolved.permission) return this.json(null, 401);
      if (!resolved.gateway) return this.json({ error: "No gateway configured" }, 400);

      try {
        await GatewayService.pauseSubscription(resolved.gateway, id);
        if (resolved.subscription?.personId) await this.announcePaused(au.churchId, resolved.subscription);
        return this.json({ success: true });
      } catch (error) {
        console.error("Subscription pause failed:", error);
        return this.json({ error: "Subscription pause failed" }, 500);
      }
    });
  }

  // authz-exempt: gated by resolveSubscriptionForAction(au, id, provider) — donations.edit or subscription owner (au.personId)
  @httpPost("/:id/resume")
  public async resume(@requestParam("id") id: string, req: express.Request<{}, {}, { provider?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const provider = req.query?.provider?.toString() || req.body?.provider;
      const resolved = await this.resolveSubscriptionForAction(au, id, provider);
      if (!resolved.permission) return this.json(null, 401);
      if (!resolved.gateway) return this.json({ error: "No gateway configured" }, 400);

      try {
        await GatewayService.resumeSubscription(resolved.gateway, id);
        return this.json({ success: true });
      } catch (error) {
        console.error("Subscription resume failed:", error);
        return this.json({ error: "Subscription resume failed" }, 500);
      }
    });
  }

  // The gift has already stopped at the gateway, so a failure here is only logged.
  private async removeFunds(churchId: string, id: string): Promise<void> {
    try {
      await this.repos.subscriptionFunds.deleteBySubscriptionId(churchId, id);
    } catch (error) {
      console.error("Removing funds of a cancelled subscription failed:", error);
    }
  }

  // The gift is already paused at the gateway, so a failure here is only logged. Same shape as subscription.cancelled.
  private async announcePaused(churchId: string, subscription: Subscription): Promise<void> {
    try {
      const { id, personId, customerId, currency } = subscription;
      const funds = await this.repos.subscriptionFunds.loadBySubscriptionId(churchId, id || "");
      await InternalEventBus.publish(churchId, SUBSCRIPTION_PAUSED, { id, churchId, personId, customerId, currency, subscriptionFunds: funds.map((f) => ({ fundId: f.fundId, amount: f.amount })) });
    } catch (error) {
      console.error("Announcing a paused subscription failed:", error);
    }
  }

  // Shared by delete/pause/resume; verifies donations.edit or ownership (gateway-created schedules via provider).
  private async resolveSubscriptionForAction(au: AuthenticatedUser, id: string, provider?: string): Promise<{ subscription: Subscription | null; gateway: Gateway | null; permission: boolean }> {
    const subscription = await this.repos.subscription.load(au.churchId, id) as Subscription | null;
    let permission = au.checkAccess(Permissions.donations.edit) || (!!au.personId && subscription?.personId === au.personId);

    let gateway = provider
      ? await GatewayService.getGatewayForChurch(au.churchId, { provider }, this.repos.gateway).catch((): null => null)
      : null;

    if (!permission && !subscription && gateway && au.personId) {
      permission = await GatewayService.verifySubscriptionOwnership(gateway, id, au.personId, this.repos);
    }

    if (!permission) return { subscription, gateway: null, permission: false };

    if (!gateway && subscription?.customerId) {
      const customer: Customer | null = await this.repos.customer.load(au.churchId, subscription.customerId);
      if (customer?.provider) {
        gateway = await GatewayService.getGatewayForChurch(au.churchId, { provider: customer.provider }, this.repos.gateway).catch((): null => null);
      }
    }

    if (!gateway) {
      gateway = await GatewayService.getGatewayForChurch(au.churchId, { requiredCapability: "supportsSubscriptions" }, this.repos.gateway).catch((): null => null);
    }

    return { subscription, gateway, permission: true };
  }
}
