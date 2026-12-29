import { controller, httpPost, httpGet, requestParam, httpDelete, httpPatch } from "inversify-express-utils";
import express from "express";
import { GivingBaseController } from "./GivingBaseController.js";
import { Gateway } from "../models/index.js";
import { GatewayService } from "../../../shared/helpers/GatewayService.js";
import { EncryptionHelper } from "@churchapps/apihelper";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { GatewayAlertHelper } from "../helpers/GatewayAlertHelper.js";
import { GatewayInput } from "./types.js";

@controller("/giving/gateways")
export class GatewayController extends GivingBaseController {
  protected override readonly requiresChurch = true;

  @httpGet("/churchId/:churchId")
  public async getForChurch(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const rows = this.repos.gateway.convertAllToModel(churchId, await this.repos.gateway.loadAll(churchId));
      return rows.map((g) => ({
        id: g.id,
        provider: g.provider,
        publicKey: g.publicKey,
        payFees: g.payFees,
        currency: g.currency,
        environment: g.environment,
        productId: g.productId
      }));
    });
  }

  @httpGet("/configured/:churchId")
  public async isConfigured(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const gateways: Gateway[] = await this.repos.gateway.loadAll(churchId);
      const hasConfiguredGateway = gateways.length > 0 && gateways.some((g) => g.privateKey && g.privateKey.trim() !== "");
      return { configured: hasConfiguredGateway };
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json(null, 401);
      const gateway = await this.repos.gateway.load(au.churchId, id);
      if (!gateway) return this.json({}, 404);
      return this.repos.gateway.convertToModel(au.churchId, gateway);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const gateways: Gateway[] = await this.repos.gateway.loadAll(au.churchId);
      if (au.checkAccess(Permissions.settings.edit)) return this.repos.gateway.convertAllToModel(au.churchId, gateways);
      return gateways.map(gateway => GivingBaseController.toPublicGateway(gateway));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Gateway[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json(null, 401);
      else {
        try {
          const savedGateways = await Promise.all(
            req.body.map(async (gateway) => {
              const validatedSettings = this.validateProviderSettings(gateway.provider, gateway.settings);
              const environment = this.normalizeEnvironment(gateway.environment);
              const privateKey = typeof gateway.privateKey === "string" ? gateway.privateKey : "";
              const webhookKey = typeof gateway.webhookKey === "string" ? gateway.webhookKey : "";
              // B1Admin never gets the stored keys back, so a resave of the same provider sends them blank: keep them.
              const stored = !privateKey || !webhookKey ? await this.loadSameProviderGateway(au.churchId, gateway.id, gateway.provider) : null;
              const before = gateway.id ? await this.repos.gateway.load(au.churchId, gateway.id) : await this.loadSameProviderGateway(au.churchId, undefined, gateway.provider);

              // Encrypt secrets immediately so downstream helpers receive encrypted values
              const encryptedGateway: Gateway = {
                ...gateway,
                privateKey: privateKey ? EncryptionHelper.encrypt(privateKey) : (stored?.privateKey || ""),
                webhookKey: webhookKey ? EncryptionHelper.encrypt(webhookKey) : (stored?.webhookKey || ""),
                settings: validatedSettings,
                environment,
                churchId: au.churchId,
                payFees: gateway.payFees ?? false,
                currency: gateway.currency || (await this.loadChurchCurrencySetting(au.churchId)) || "USD"
              };

              await GatewayService.validateCredentials(encryptedGateway);

              if (req.hostname !== "localhost") {
                // Delete existing webhooks before provisioning a new one
                await GatewayService.deleteWebhooks(encryptedGateway, au.churchId);

                // Create new webhook based on provider capabilities
                const providerName = encryptedGateway.provider?.toLowerCase();
                const proto = (req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
                const webHookUrl =
                  proto +
                  "://" +
                  req.hostname +
                  `/giving/donate/webhook/${providerName}?churchId=` +
                  au.churchId;
                const webhook = await GatewayService.createWebhook(encryptedGateway, webHookUrl);

                // Providers whose webhooks are set up by hand in their own portal (Kingdom Funding/NMI) provision
                // nothing here; their signing key is the one the admin typed, so only a provisioned secret replaces it.
                const resolvedWebhookSecret = webhook.secret || webhook.id;
                if (resolvedWebhookSecret) encryptedGateway.webhookKey = EncryptionHelper.encrypt(resolvedWebhookSecret);
              }

              // Create provider product if supported; a resave on the stored key already has one
              const storedProductId = privateKey ? "" : stored?.productId;
              const productId = storedProductId || (await GatewayService.createProduct(encryptedGateway, au.churchId));
              if (productId) {
                encryptedGateway.productId = productId;
              }

              const saved = await this.repos.gateway.save(encryptedGateway);
              await GatewayAlertHelper.notify(au.churchId, au.email, before, saved);
              return saved;
            })
          );

          return this.repos.gateway.convertAllToModel(au.churchId, savedGateways);
        } catch (error) {
          return this.json({ message: (error as Error | null)?.message || "Failed to save gateway configuration" }, 400);
        }
      }
    });
  }

  // Without an id the save replaces the church's gateway of the same provider, so that one's keys are the ones to keep.
  private async loadSameProviderGateway(churchId: string, id: string | undefined, provider?: string): Promise<Pick<Gateway, "privateKey" | "webhookKey" | "productId"> | null> {
    const isSame = (g: { provider?: string } | null | undefined) => !!g && (g.provider || "").toLowerCase() === (provider || "").toLowerCase();
    if (!id) return (await this.repos.gateway.loadAll(churchId)).find(isSame) ?? null;
    const existing = await this.repos.gateway.load(churchId, id);
    return isSame(existing) ? existing : null;
  }

  @httpPatch("/:id")
  public async update(@requestParam("id") id: string, req: express.Request<{}, {}, GatewayInput>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json(null, 401);
      else {
        try {
          const existing = await this.repos.gateway.load(au.churchId, id);
          if (!existing) {
            return this.json({ message: "No gateway found for this church" }, 400);
          }

          if (req.body.id) delete req.body.id;

          const provider = (req.body.provider ?? existing.provider) as string | undefined;
          const settingsSource = req.body.settings !== undefined ? req.body.settings : existing.settings;
          const validatedSettings = this.validateProviderSettings(provider, settingsSource);
          const environment = this.normalizeEnvironment(req.body.environment ?? existing.environment);

          const updatedGateway: Gateway = {
            ...existing,
            ...req.body,
            provider,
            settings: validatedSettings,
            environment,
            churchId: au.churchId
          };

          // A blank key means "unchanged" (clients never get the stored one back), unless the provider itself changed.
          const sameProvider = (existing.provider || "").toLowerCase() === (provider || "").toLowerCase();
          for (const key of ["privateKey", "webhookKey"] as const) {
            const value = req.body[key];
            if (value === undefined) continue;
            updatedGateway[key] = typeof value === "string" && value ? EncryptionHelper.encrypt(value) : sameProvider ? existing[key] : "";
          }

          await this.repos.gateway.save(updatedGateway);
          await GatewayAlertHelper.notify(au.churchId, au.email, existing, updatedGateway);
          const refreshed = await this.repos.gateway.load(au.churchId, id);
          return this.repos.gateway.convertToModel(au.churchId, refreshed);
        } catch (error) {
          return this.json({ message: (error as Error | null)?.message || "Failed to update gateway" }, 400);
        }
      }
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json(null, 401);
      else {
        const gateway = (await this.repos.gateway.load(au.churchId, id)) as Gateway | null;
        if (gateway) {
          await GatewayService.deleteWebhooks(gateway, au.churchId);
        }
        await this.repos.gateway.delete(au.churchId, id);
        await GatewayAlertHelper.notify(au.churchId, au.email, gateway, null);
        return this.json({});
      }
    });
  }

  private normalizeSettings(settings: unknown): Record<string, unknown> | null {
    if (settings === null || settings === undefined) return null;

    if (typeof settings === "string") {
      const trimmed = settings.trim();
      if (!trimmed) return null;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
        throw new Error("Gateway settings must be a JSON object");
      } catch (error) {
        if ((error as Error | null)?.message === "Gateway settings must be a JSON object") {
          throw error;
        }
        throw new Error("Gateway settings must be valid JSON");
      }
    }

    if (typeof settings === "object" && !Array.isArray(settings)) {
      return settings as Record<string, unknown>;
    }

    throw new Error("Gateway settings must be an object or JSON string");
  }

  private normalizeEnvironment(environment: unknown): string | null {
    if (environment === null || environment === undefined) return null;
    if (typeof environment !== "string") return null;
    const trimmed = environment.trim();
    return trimmed || null;
  }

  private validateProviderSettings(provider: string | undefined, settings: unknown): Record<string, unknown> | null {
    if (!provider) {
      throw new Error("Provider is required");
    }

    const capabilities = GatewayService.getProviderCapabilities(provider);
    if (!capabilities) {
      throw new Error(`Unsupported gateway provider ${provider}`);
    }

    const normalizedSettings = this.normalizeSettings(settings);
    if (!normalizedSettings) {
      return null;
    }

    const validatedSettings = GatewayService.validateSettings({ provider, settings: normalizedSettings });
    if (!validatedSettings) {
      throw new Error(`Invalid settings for provider ${provider}`);
    }

    return validatedSettings as Record<string, unknown>;
  }
}
