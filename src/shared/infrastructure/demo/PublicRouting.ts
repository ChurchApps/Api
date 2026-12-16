import { directoryTables } from "./directoryTables.js";
import { discoverIronwood, inIronwoodScope, ironwoodRuntime } from "./ironwood.js";
import { productionChurchStorageEnabled } from "./productionChurchStorage.js";
import { sql } from "kysely";
import { demoStore } from "./ChurchStore.js";

const resources = {
  form: ["membership", "forms"],
  planType: ["doing", "planTypes"],
  file: ["content", "files"],
  conversation: ["messaging", "conversations"]
} as const;
type Kind = keyof typeof resources;

// These public URLs carry a resource ID and may be opened while signed into a
// different church. A miss must look in the original, unscoped MySQL directory.
export async function withDemoOwner<T>(kind: Kind, id: string, action: (owner?: string) => Promise<T>, missing: T = null): Promise<T> {
  if (ironwoodRuntime() && !inIronwoodScope() && !productionChurchStorageEnabled()) return discoverIronwood(() => withDemoOwner(kind, id, action, missing));
  const store = demoStore();
  if (!store) return action();

  let owner: string;
  if (typeof id === "string" && /^[A-Za-z0-9_-]{1,11}$/.test(id)) {
    const { rows } = await sql<{ churchId: string; engine: string | null }>`
      select f.churchId, s.engine from ${directoryTables.publicOwners} f
      left join ${directoryTables.assignments} s on s.churchId=f.churchId
      where f.kind=${kind} and f.resourceId=${id}
    `.execute(store.directory());
    if (rows.length && (rows.length !== 1 || !["sqlite", "sqlite2"].includes(rows[0].engine))) throw new Error("Invalid demo resource assignment");
    owner = rows[0]?.churchId;
  }
  if (!owner && store.sqliteDirectory) return missing;
  return store.run(owner ?? "", () => {
    if (owner && !store.current()?.sqlite) throw new Error("Demo resource assignment changed");
    return action(owner);
  });
}

export async function createDemoResource<T>(kind: Kind, id: string, churchId: string, create: () => Promise<T>): Promise<T> {
  const store = demoStore();
  if (!store) return create();
  return store.run(churchId, async () => {
    if (store.current()?.sqlite) {
      if (!store.sqliteDirectory) {
        const [module, table] = resources[kind];
        const db = store.directory(module);
        const query = sql`select id from ${sql.table(table)} where id=${id}`;
        const existing = await store.run("", () => query.execute(db));
        if (existing.rows.length) throw new Error("Demo resource ID already exists");
      }
      // Reserve before creating. An ambiguous write leaves a route to a
      // missing resource and cannot fall through to another church.
      await sql`insert into ${directoryTables.publicOwners} (kind, resourceId, churchId) values (${kind}, ${id}, ${churchId})`.execute(store.directory());
    }
    return create();
  });
}
