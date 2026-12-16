import { demoStore, withDemoChurch } from "./ChurchStore.js";
import { withActiveOwnedChurch } from "./ownedRoutes.js";

const sqliteConcurrency = 3;

export function runOwnedTenantJob<T>(action: () => Promise<T>): Promise<T> {
  return runTenantJob(action, true, "owned");
}

export async function runTenantJob<T>(action: () => Promise<T>, ownedOnly = false, scan?: string): Promise<T> {
  const store = demoStore();
  if (!store) return action();

  const errors: Error[] = [];
  let result: T;
  if (!store.sqliteDirectory) {
    try {
      result = await (ownedOnly ? store.run("0", action) : action());
    } catch (cause) {
      errors.push(new Error("Tenant job failed in MySQL", { cause }));
    }
  }

  let churches: string[] = [];
  try {
    churches = await store.sqliteChurches(ownedOnly, false, scan);
  } catch (cause) {
    errors.push(new Error("Tenant job could not list active demo churches", { cause }));
  }

  let next = 0;
  const runChurches = async () => {
    while (next < churches.length) {
      const churchId = churches[next++];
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
