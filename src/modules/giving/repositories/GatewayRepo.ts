import { readAcrossChurches } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import type { GatewayRow } from "./types.js";
import { EncryptionHelper, UniqueIdHelper } from "@churchapps/apihelper";
import { Gateway } from "../models/index.js";

@injectable()
export class GatewayRepo {

  public async save(model: Gateway) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(gateway: Gateway): Promise<Gateway> {
    gateway.id = UniqueIdHelper.shortId();
    // One record per provider per church; other providers' gateways must survive
    await getDb().deleteFrom("gateways").where("churchId", "=", gateway.churchId).where("provider", "=", gateway.provider).where("id", "<>", gateway.id).execute();
    const settings = gateway.settings ? JSON.stringify(gateway.settings) : null;
    await getDb().insertInto("gateways").values({
      id: gateway.id,
      churchId: gateway.churchId,
      provider: gateway.provider,
      publicKey: gateway.publicKey,
      privateKey: gateway.privateKey,
      webhookKey: gateway.webhookKey,
      productId: gateway.productId,
      payFees: gateway.payFees,
      currency: gateway.currency,
      settings,
      environment: gateway.environment
    }).execute();
    return gateway;
  }

  private async update(gateway: Gateway): Promise<Gateway> {
    const settings = gateway.settings ? JSON.stringify(gateway.settings) : null;
    await getDb().updateTable("gateways").set({
      provider: gateway.provider,
      publicKey: gateway.publicKey,
      privateKey: gateway.privateKey,
      webhookKey: gateway.webhookKey,
      productId: gateway.productId,
      payFees: gateway.payFees,
      currency: gateway.currency,
      settings,
      environment: gateway.environment
    }).where("id", "=", gateway.id).where("churchId", "=", gateway.churchId).execute();
    return gateway;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("gateways").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("gateways").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    const rows = await getDb().selectFrom("gateways").selectAll().where("churchId", "=", churchId).execute();
    return rows.map(r => this.rowToModel(r));
  }

  public async loadByProvider(provider: string): Promise<Gateway[]> {
    const results = await readAcrossChurches(() => sql<GatewayRow>`SELECT * FROM gateways WHERE LOWER(provider) = LOWER(${provider})`.execute(getDb()), false, "gateway");
    return results.flatMap(result => result.rows.map((r) => this.rowToModel(r)));
  }

  private rowToModel(data: GatewayRow): Gateway {
    return {
      id: data.id,
      churchId: data.churchId,
      provider: data.provider,
      publicKey: data.publicKey,
      privateKey: data.privateKey,
      webhookKey: data.webhookKey,
      productId: data.productId,
      payFees: data.payFees,
      currency: data.currency,
      settings: this.parseJson(data.settings),
      environment: data.environment,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt
    };
  }

  public convertToModel(_churchId: string, data: GatewayRow) {
    const model = this.rowToModel(data);
    // Strip sensitive fields - privateKey/webhookKey should never be returned to clients
    const { privateKey: _privateKey, webhookKey: _webhookKey, ...safeModel } = model;
    return { ...safeModel, webhookKeyConfigured: this.hasSecret(model.webhookKey) };
  }

  // A blank key used to be stored encrypted too, so only the decrypted value tells whether there is one.
  private hasSecret(encrypted: string | null | undefined): boolean {
    if (!encrypted) return false;
    try {
      return !!EncryptionHelper.decrypt(encrypted);
    } catch {
      return false;
    }
  }

  public convertAllToModel(churchId: string, data: GatewayRow[]) {
    return data.map((row) => this.convertToModel(churchId, row));
  }

  private parseJson(value: unknown) {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value as Record<string, unknown>;
  }
}
