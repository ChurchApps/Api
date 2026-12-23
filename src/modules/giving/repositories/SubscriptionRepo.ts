import { injectable } from "inversify";
import { getDb } from "../db/index.js";
import { Subscription, SubscriptionFund } from "../models/index.js";
import { SubscriptionFundsRepo } from "./SubscriptionFundsRepo.js";
import { withChurchTransaction } from "../../../shared/infrastructure/ChurchTransaction.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";

@injectable()
export class SubscriptionRepo {

  // Subscriptions are typically immutable - save always creates, so subscription.created fires once
  // per new subscription. Changes to an existing one go to the gateway, never through here.
  public async save(subscription: Subscription, subscriptionFunds?: SubscriptionFund[]) {
    // Together, so a failed save leaves nothing behind and can be tried again.
    const saved = await withChurchTransaction(async () => {
      const row = await this.create(subscription);
      if (subscriptionFunds?.length) {
        const fundsRepo = new SubscriptionFundsRepo();
        for (const sf of subscriptionFunds) {
          sf.churchId = row.churchId;
          sf.subscriptionId = row.id;
          await fundsRepo.save(sf);
        }
      }
      return row;
    });
    // Fund rows are written before the emit, as with donation.created, so trigger conditions see them.
    await WebhookDispatcher.emit(saved.churchId, "subscription.created", { ...saved, subscriptionFunds: subscriptionFunds || [] });
    return saved;
  }

  // External ID from payment provider, don't auto-generate
  private async create(model: Subscription): Promise<Subscription> {
    await getDb().insertInto("subscriptions").values({
      id: model.id,
      churchId: model.churchId,
      personId: model.personId,
      customerId: model.customerId,
      currency: model.currency
    }).execute();
    return model;
  }

  private async update(model: Subscription): Promise<Subscription> {
    await getDb().updateTable("subscriptions").set({
      personId: model.personId,
      customerId: model.customerId,
      currency: model.currency
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  // Called once the recurring gift has stopped at the gateway. A cancel here and the gateway's own webhook both arrive, so
  // only the call that removes the row announces it.
  public async delete(churchId: string, id: string) {
    const row = await this.load(churchId, id);
    if (!row) return;
    const subscriptionFunds = (await new SubscriptionFundsRepo().loadBySubscriptionId(churchId, id)).map((f) => ({ fundId: f.fundId, amount: f.amount }));
    const result = await getDb().deleteFrom("subscriptions").where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst();
    if (Number(result?.numDeletedRows ?? 0) > 0) await WebhookDispatcher.emit(churchId, "subscription.cancelled", { ...this.rowToModel(row), subscriptionFunds });
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("subscriptions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("subscriptions").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadByCustomerId(churchId: string, customerId: string) {
    return (await getDb().selectFrom("subscriptions").selectAll()
      .where("customerId", "=", customerId)
      .where("churchId", "=", churchId)
      .executeTakeFirst()) ?? null;
  }

  private rowToModel(row: Subscription): Subscription {
    return { id: row.id, churchId: row.churchId, personId: row.personId, customerId: row.customerId, currency: row.currency };
  }
}
