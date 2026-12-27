import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { Domain } from "../models/index.js";
import { directoryTables } from "../../../shared/infrastructure/demo/directoryTables.js";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { findOwnedRoute, inDirectory, ownedRouteKey, releaseOwnedRoute, replaceOwnedRoute, withActiveOwnedChurch, writeOwnedNamespace } from "../../../shared/infrastructure/demo/ownedRoutes.js";
import { runOwnedTenantJob } from "../../../shared/infrastructure/demo/tenantJobs.js";

type DomainCandidate = { id: string; churchId: string; domainName: string; siteId: string; site: string | null };
type DomainOwner = { routeKey: string; churchId: string; entityId: string; subDomain: string };

export function verifiedHostPairs(candidates: DomainCandidate[], routes: DomainOwner[]) {
  const owners = new Map(routes.map(row => [row.routeKey, row]));
  const pairs: { host: string; dial: string | null }[] = [];
  for (const domain of candidates) {
    const host = domain.domainName;
    if (!host || host.toLowerCase().includes("www.") || host.includes(" ")) continue;
    const owner = owners.get(ownedRouteKey(host));
    if (!owner || owner.churchId !== domain.churchId || owner.entityId !== domain.id) continue;
    const subDomain = (domain.siteId && domain.site) || owner.subDomain;
    pairs.push({ host, dial: subDomain == null ? null : subDomain + ".b1.church:443" });
  }
  return pairs;
}

@injectable()
export class DomainRepo {
  public async save(model: Domain) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Domain): Promise<Domain> {
    model.id = UniqueIdHelper.shortId();
    await this.writeNamespace(model, () => getDb().insertInto("domains").values({
      id: model.id,
      churchId: model.churchId,
      domainName: model.domainName,
      lastChecked: model.lastChecked,
      isStale: model.isStale,
      siteId: model.siteId ?? ""
    }).execute());
    return model;
  }

  private async update(model: Domain): Promise<Domain> {
    const owned = await demoStore()?.owns(model.churchId);
    const previous = owned ? await this.load(model.churchId, model.id) : null;
    if (owned && !previous) return model;
    // ?? "" is deliberate: Kysely drops undefined keys and B1Admin always resends full rows.
    const domainName = model.domainName === undefined ? previous?.domainName : model.domainName;
    if (previous && ownedRouteKey(previous.domainName) === ownedRouteKey(domainName) && (previous.siteId || "") !== (model.siteId || "")) {
      const duplicate = (await this.loadAll(model.churchId)).some(row => row.id !== model.id && ownedRouteKey(row.domainName) === ownedRouteKey(domainName));
      if (duplicate) throw Object.assign(new Error("Remove duplicate domain records before changing this domain's site"), { statusCode: 409 });
    }
    // Imported duplicate records can share a route to the same site. A health
    // check only changes metadata and must never claim another row's route.
    if (previous && previous.domainName === domainName && (previous.siteId || "") === (model.siteId || "")) {
      const owner = await findOwnedRoute("domain", domainName);
      if (owner?.churchId === model.churchId && owner.entityId !== model.id) {
        const primary = await this.load(model.churchId, owner.entityId);
        if (primary && ownedRouteKey(primary.domainName) === ownedRouteKey(domainName) && (primary.siteId || "") === (previous.siteId || "")) {
          if (model.lastChecked !== undefined || model.isStale !== undefined) {
            await getDb().updateTable("domains").set({ lastChecked: model.lastChecked, isStale: model.isStale })
              .where("churchId", "=", model.churchId).where("id", "=", model.id).where("domainName", "=", domainName).execute();
          }
          return model;
        }
      }
    }
    await this.writeNamespace({ ...model, domainName }, () => getDb().updateTable("domains").set({
      domainName: model.domainName,
      lastChecked: model.lastChecked,
      isStale: model.isStale,
      siteId: model.siteId ?? ""
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute());
    if (previous && ownedRouteKey(previous.domainName) !== ownedRouteKey(domainName)) {
      await this.releaseRoute(model.churchId, model.id, previous.domainName);
    }
    return model;
  }

  public async delete(churchId: string, id: string) {
    const existing = await demoStore()?.owns(churchId) ? await this.load(churchId, id) : null;
    await getDb().deleteFrom("domains").where("id", "=", id).where("churchId", "=", churchId).execute();
    if (existing) await this.releaseRoute(churchId, id, existing.domainName);
  }

  private async releaseRoute(churchId: string, entityId: string, name: string) {
    const owner = await findOwnedRoute("domain", name);
    if (owner?.churchId !== churchId || owner.entityId !== entityId) return;
    const next = (await this.loadAll(churchId)).filter(row => row.domainName?.trim() === row.domainName && ownedRouteKey(row.domainName) === ownedRouteKey(name))
      .sort((a, b) => a.id.localeCompare(b.id))[0];
    if (next) await replaceOwnedRoute("domain", name, owner, { churchId, entityId: next.id });
    else await releaseOwnedRoute("domain", name, owner);
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("domains").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("domains").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadByName(domainName: string) {
    const name = (domainName || "").toLowerCase().trim();
    const store = demoStore();
    const query = async (n: string) => {
      const route = await findOwnedRoute("domain", n);
      if (route && await store.owns(route.churchId)) {
        return withActiveOwnedChurch(route.churchId, async () => {
          const row = await this.load(route.churchId, route.entityId);
          if (!row || ownedRouteKey(row.domainName) !== n) return null;
          const subDomain = await this.resolveSubDomain(row.churchId, row.siteId);
          return { ...row, subDomain };
        });
      }
      if (store?.sqliteDirectory) return null;
      const row = await inDirectory(() => getDb().selectFrom("domains as d")
        .leftJoin("churches as c", "c.id", "d.churchId")
        .leftJoin("sites as s", "s.id", "d.siteId")
        .select([
          "d.id",
          "d.churchId",
          "d.domainName",
          "d.lastChecked",
          "d.isStale",
          "d.siteId",
          sql`COALESCE(NULLIF(s.subDomain,''), c.subDomain)`.as("subDomain")
        ])
        .where("d.domainName", "=", n)
        .executeTakeFirst());
      return row && !(await store?.owns(row.churchId)) ? row : null;
    };
    let row = await query(name);
    // Single retry (not recursion) for a bare-domain fallback when a www.* lookup misses.
    if (!row && name.startsWith("www.")) row = await query(name.substring(4));
    return row ?? null;
  }

  public async loadPairs() {
    const store = demoStore();
    const pairs: { host: string; dial: unknown }[] = [];
    const candidates: DomainCandidate[] = [];
    const listed = store?.sqliteDirectory ? await store.sqliteChurches(true, false, "domainPairs") : [];
    const opened = new Set<string>();
    await runOwnedTenantJob(async () => {
      const current = store?.current();
      if (store?.sqliteDirectory) {
        if (!current?.owned) throw new Error("Missing domain owner");
        opened.add(current.church);
        // One tenant read per owner that has a site. A site in a different church can never
        // override the fallback address, even with a matching site ID.
        const domains = await getDb().selectFrom("domains as d")
          .leftJoin("sites as s", join => join.onRef("s.id", "=", "d.siteId").onRef("s.churchId", "=", "d.churchId"))
          .select(["d.id", "d.churchId", "d.domainName", "d.siteId", "s.subDomain as site"])
          .where("d.churchId", "=", current.church).execute();
        for (const domain of domains) candidates.push(domain);
        return;
      }
      if (current?.owned) {
        const domains = await this.loadAll(current.church);
        for (const domain of domains) {
          const host = domain.domainName;
          if (!host || host.toLowerCase().includes("www.") || host.includes(" ")) continue;
          const owner = await findOwnedRoute("domain", host);
          if (owner?.churchId !== domain.churchId || owner.entityId !== domain.id) continue;
          const subDomain = await this.resolveSubDomain(domain.churchId, domain.siteId);
          pairs.push({ host, dial: subDomain == null ? null : subDomain + ".b1.church:443" });
        }
        return;
      }
      const rows = await getDb().selectFrom("domains as d")
        .innerJoin("churches as c", "c.id", "d.churchId")
        .leftJoin("sites as s", "s.id", "d.siteId")
        .select(["d.churchId", "d.domainName as host", sql`CONCAT(COALESCE(NULLIF(s.subDomain,''), c.subDomain), '.b1.church:443')`.as("dial")])
        .where("d.domainName", "not like", "%www.%")
        .where("d.domainName", "<>", "")
        .where("d.domainName", "not like", "% %")
        .execute();
      for (const { churchId, host, dial } of rows) {
        if (!(await store?.owns(churchId))) pairs.push({ host, dial });
      }
    }, store?.sqliteDirectory ? "domainSites" : "owned");
    if (listed.length) {
      // Validate the current directory mapping after all tenant reads. Do not
      // publish a stale route or fail over to a different record of the same name.
      const { rows } = await sql<DomainOwner>`
        SELECT r.routeKey, r.churchId, r.entityId, c.subDomain FROM ${directoryTables.routes} r
        JOIN churches c ON c.id = r.churchId
        WHERE r.kind='domain' AND c.archivedDate IS NULL
          AND NOT EXISTS (SELECT 1 FROM ${directoryTables.routes} a WHERE a.kind='cold' AND a.routeKey=r.churchId)
      `.execute(store.directory());
      // Without a site, every domain of a church goes to the church's own address. The directory has both, so
      // those churches' files stay closed; opening every one took this route 6 to 18 seconds.
      const direct = new Set(listed.filter(church => !opened.has(church)));
      for (const row of rows) {
        if (direct.has(row.churchId)) candidates.push({ id: row.entityId, churchId: row.churchId, domainName: row.routeKey, siteId: "", site: null });
      }
      return verifiedHostPairs(candidates, rows);
    }
    return pairs;
  }

  private async resolveSubDomain(churchId: string, siteId: string) {
    const site = siteId ? await getDb().selectFrom("sites").select("subDomain")
      .where("churchId", "=", churchId).where("id", "=", siteId).executeTakeFirst() : null;
    if (site?.subDomain) return site.subDomain;
    const church = await getDb().selectFrom("churches").select("subDomain").where("id", "=", churchId).executeTakeFirst();
    return church?.subDomain ?? null;
  }

  private writeNamespace<T>(model: Domain, write: () => Promise<T>) {
    return writeOwnedNamespace("domain", model.domainName, { churchId: model.churchId, entityId: model.id }, () => getDb().selectFrom("domains").select(["churchId", "id as entityId"])
      .where("domainName", "=", model.domainName).executeTakeFirst(), write);
  }
  public async clearSiteId(churchId: string, siteId: string) {
    await getDb().updateTable("domains").set({ siteId: "" }).where("churchId", "=", churchId).where("siteId", "=", siteId).execute();
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (!ids.length) return [];
    return getDb().selectFrom("domains").selectAll().where("churchId", "=", churchId).where("id", "in", ids).orderBy("domainName").execute();
  }

  public async loadUnchecked() {
    return getDb().selectFrom("domains").selectAll()
      .where((eb) => eb.or([
        eb("lastChecked", "is", null),
        eb("lastChecked", "<", sql<Date>`DATE_SUB(NOW(), INTERVAL 24 HOUR)`)
      ]))
      .execute();
  }

  public saveAll(models: Domain[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public insert(model: Domain): Promise<Domain> {
    return this.create(model);
  }

  protected rowToModel(row: Domain): Domain {
    return {
      id: row.id,
      churchId: row.churchId,
      domainName: row.domainName,
      lastChecked: row.lastChecked,
      isStale: row.isStale,
      siteId: row.siteId
    };
  }

  public convertToModel(_churchId: string, data: Domain) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: Domain[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
