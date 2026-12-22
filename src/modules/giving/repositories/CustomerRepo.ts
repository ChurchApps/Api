import { injectable } from "inversify";
import { getDb } from "../db/index.js";
import type { CustomerRow } from "./types.js";
import { Customer } from "../models/index.js";

@injectable()
export class CustomerRepo {

  public async save(model: Customer): Promise<Customer> {
    // A person can have one customer record per provider; keying on personId alone lets a second provider clobber the first.
    const provider = model.provider ?? "stripe";
    const existing = await this.loadByPersonAndProvider(model.churchId!, model.personId!, provider);

    if (existing) {
      const oldId = existing.id;
      const newId = model.id || existing.id;

      if (newId !== oldId) {
        // Already on file beside the primary one (a guest's, or a merged person's): replacing the primary would lose it.
        const onFile = await this.load(model.churchId!, newId!);
        if (onFile?.personId === model.personId) return onFile;
        await this.delete(model.churchId!, oldId!);
        return await this.create(model);
      } else {
        model.id = existing.id;
        return await this.update(model);
      }
    } else {
      return await this.create(model);
    }
  }

  // Guests name their person by a client-supplied id, so their customer is added beside the person's existing one, never replacing it.
  public async addGuest(model: Customer): Promise<Customer> {
    if (await this.load(model.churchId!, model.id!)) return model;
    return await this.create({ ...model, metadata: { ...(model.metadata || {}), guest: true } });
  }

  // Customer ID comes from external system, don't auto-generate
  private async create(model: Customer): Promise<Customer> {
    const provider = model.provider ?? "stripe";
    const metadata = model.metadata ? JSON.stringify(model.metadata) : null;
    await getDb().insertInto("customers").values({
      id: model.id,
      churchId: model.churchId,
      personId: model.personId,
      provider,
      metadata
    }).execute();
    return model;
  }

  private async update(model: Customer): Promise<Customer> {
    const provider = model.provider ?? "stripe";
    const metadata = model.metadata ? JSON.stringify(model.metadata) : null;
    await getDb().updateTable("customers").set({
      personId: model.personId,
      provider,
      metadata
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string): Promise<void> {
    await getDb().deleteFrom("customers").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    const row = (await getDb().selectFrom("customers").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
    return row ? this.rowToModel(row) : null;
  }

  public async loadAll(churchId: string) {
    const rows = await getDb().selectFrom("customers").selectAll().where("churchId", "=", churchId).execute();
    return rows.map(r => this.rowToModel(r));
  }

  public async loadByPersonId(churchId: string, personId: string) {
    return this.pickPrimary(await getDb().selectFrom("customers").selectAll().where("personId", "=", personId).where("churchId", "=", churchId).execute());
  }

  public async loadByPersonAndProvider(churchId: string, personId: string, provider: string) {
    return this.pickPrimary(await getDb().selectFrom("customers").selectAll()
      .where("personId", "=", personId)
      .where("churchId", "=", churchId)
      .where("provider", "=", provider)
      .execute());
  }

  private pickPrimary(rows: CustomerRow[]): Customer | null {
    const models = rows.map(r => this.rowToModel(r));
    return models.find(m => !m.metadata?.guest) ?? models[0] ?? null;
  }

  public convertToModel(_churchId: string, data: CustomerRow) {
    return data ? this.rowToModel(data) : null;
  }

  public convertAllToModel(_churchId: string, data: CustomerRow[]) {
    return data.map((d) => this.rowToModel(d));
  }

  private rowToModel(row: CustomerRow): Customer {
    return {
      id: row.id,
      churchId: row.churchId,
      personId: row.personId,
      // Legacy rows predate the provider column and were all Stripe customers.
      provider: row.provider || "stripe",
      metadata: this.parseJson(row.metadata)
    };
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
