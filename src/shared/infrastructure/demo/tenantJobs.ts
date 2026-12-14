import { inIronwoodScope } from "./ironwood.js";
import { sql } from "kysely";
import { demoStore, withDemoChurch } from "./ChurchStore.js";
import { withActiveOwnedChurch } from "./ownedRoutes.js";

const sqliteConcurrency = 3;

export function runOwnedTenantJob<T>(action: () => Promise<T>): Promise<T> {
  return runTenantJob(action, true);
}

export async function runTenantJob<T>(action: () => Promise<T>, ownedOnly = false): Promise<T> {
  const store = demoStore();
  if (!store) return action();

  const errors: Error[] = [];
  let result: T;
  try {
    result = await (ownedOnly ? store.run("0", action) : action());
  } catch (cause) {
    errors.push(new Error("Tenant job failed in MySQL", { cause }));
  }

  let churches: { churchId: string }[] = [];
  try {
    if (ownedOnly || inIronwoodScope()) {
      churches = (await store.ownedChurches()).map((churchId) => ({ churchId }));
    } else {
      const { rows } = await sql<{ churchId: string }>`
        SELECT s.churchId
        FROM demoChurchStorage s
        JOIN churches c ON c.id = s.churchId
        WHERE s.engine IN ('sqlite','sqlite2') AND c.archivedDate IS NULL
        ORDER BY s.churchId
      `.execute(store.directory());
      churches = rows;
    }
  } catch (cause) {
    errors.push(new Error("Tenant job could not list active demo churches", { cause }));
  }

  let next = 0;
  const runChurches = async () => {
    while (next < churches.length) {
      const { churchId } = churches[next++];
      try {
        if (ownedOnly) {
          await withActiveOwnedChurch(churchId, action);
        } else {
          await withDemoChurch(churchId, async () => {
            if (!store.current()?.sqlite) throw new Error("Demo church assignment changed during tenant job");
            await action();
          });
        }
      } catch (cause) {
        errors.push(new Error("Tenant job failed for demo church " + churchId, { cause }));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(sqliteConcurrency, churches.length) }, runChurches));

  if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
  return result!;
}
