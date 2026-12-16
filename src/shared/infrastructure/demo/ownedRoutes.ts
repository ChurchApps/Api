import { directoryTables } from "./directoryTables.js";
import { sql } from "kysely";
import { demoStore } from "./ChurchStore.js";
import { inPilot, reservedPilot } from "./productionPilot.js";

export type OwnedRouteKind = "apiKey" | "site" | "domain" | "device" | "pairing";
export type OwnedRoute = { churchId: string; entityId: string };

export const ownedRouteKey = (value: string) => (value || "").trim().toLowerCase();

export async function findOwnedRoute(kind: OwnedRouteKind, value: string): Promise<OwnedRoute | undefined> {
  const store = demoStore();
  const routeKey = ownedRouteKey(value);
  if (!store || !routeKey) return;
  const { rows } = await sql<OwnedRoute>`
    SELECT churchId, entityId FROM ${directoryTables.routes} WHERE kind = ${kind} AND routeKey = ${routeKey}
  `.execute(store.directory());
  if (reservedPilot(rows[0]?.churchId) && !inPilot()) throw Error("Internal church");
  return rows[0];
}

export async function reserveOwnedRoute(kind: OwnedRouteKind, value: string, route: OwnedRoute) {
  const routeKey = ownedRouteKey(value);
  if (!routeKey) return;
  await sql`
    INSERT INTO ${directoryTables.routes} (kind, routeKey, churchId, entityId)
    VALUES (${kind}, ${routeKey}, ${route.churchId}, ${route.entityId})
    ON DUPLICATE KEY UPDATE routeKey = routeKey
  `.execute(demoStore().directory());
  const owner = await findOwnedRoute(kind, routeKey);
  if (owner?.churchId !== route.churchId || owner?.entityId !== route.entityId) {
    throw new Error("Demo " + kind + " routing key is already in use");
  }
}

export async function releaseOwnedRoute(kind: OwnedRouteKind, value: string, route: OwnedRoute) {
  const routeKey = ownedRouteKey(value);
  if (!routeKey) return;
  await sql`
    DELETE FROM ${directoryTables.routes} WHERE kind = ${kind} AND routeKey = ${routeKey}
      AND churchId = ${route.churchId} AND entityId = ${route.entityId}
  `.execute(demoStore().directory());
}

export async function replaceOwnedRoute(kind: OwnedRouteKind, value: string, from: OwnedRoute, to: OwnedRoute) {
  const routeKey = ownedRouteKey(value);
  const { numAffectedRows } = await sql`
    UPDATE ${directoryTables.routes} SET churchId = ${to.churchId}, entityId = ${to.entityId}
    WHERE kind = ${kind} AND routeKey = ${routeKey} AND churchId = ${from.churchId} AND entityId = ${from.entityId}
  `.execute(demoStore().directory());
  if (numAffectedRows !== 1n) throw new Error("Demo " + kind + " routing changed during transfer");
}

export function inDirectory<T>(action: () => Promise<T>) {
  const store = demoStore();
  return store ? store.run("0", action) : action();
}

export async function writeOwnedNamespace<T>(
  kind: OwnedRouteKind,
  value: string,
  route: OwnedRoute,
  legacy: () => Promise<OwnedRoute | undefined>,
  write: () => Promise<T>
): Promise<T> {
  const store = demoStore();
  if (!store) return write();
  const owned = await store.owns(route.churchId);
  if (store.sqliteDirectory && !owned) throw new Error("Owned route requires an assigned church");
  const writeToOwner = () => owned ? withActiveOwnedChurch(route.churchId, write) : inDirectory(write);
  if (!ownedRouteKey(value)) return writeToOwner();

  const previous = await findOwnedRoute(kind, value);
  await reserveOwnedRoute(kind, value, route);
  const collision = store.sqliteDirectory ? undefined : await inDirectory(legacy);
  if (collision && (collision.churchId !== route.churchId || collision.entityId !== route.entityId)) {
    if (!previous) await releaseOwnedRoute(kind, value, route);
    throw new Error("Demo " + kind + " routing key is already in use");
  }
  const result = await writeToOwner();
  if (!owned) await releaseOwnedRoute(kind, value, route);
  return result;
}

export async function withActiveOwnedChurch<T>(churchId: string, action: () => Promise<T>): Promise<T> {
  const store = demoStore();
  return inDirectory(() => store.run(churchId, async () => {
    if (!store.current()?.owned) throw new Error("Demo church ownership changed");
    return action();
  }));
}
