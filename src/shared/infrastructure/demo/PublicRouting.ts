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
export async function withDemoOwner<T>(kind: Kind, id: string, action: (owner?: string) => Promise<T>): Promise<T> {
  const store = demoStore();
  if (!store) return action();

  let owner: string;
  if (typeof id === "string" && /^[A-Za-z0-9_-]{1,11}$/.test(id)) {
    const { rows } = await sql<{ churchId: string }>`
      select f.churchId from demoPublicOwners f
      join demoChurchStorage s on s.churchId=f.churchId
      where f.kind=${kind} and f.resourceId=${id} and s.engine IN ('sqlite','sqlite2')
    `.execute(store.directory());
    owner = rows[0]?.churchId;
  }
  return store.run(owner ?? "", () => action(owner));
}

export async function createDemoResource<T>(kind: Kind, id: string, churchId: string, create: () => Promise<T>): Promise<T> {
  const store = demoStore();
  if (!store) return create();
  return store.run(churchId, async () => {
    if (store.current()?.sqlite) {
      const [module, table] = resources[kind];
      const db = store.directory(module);
      const query = sql`select id from ${sql.table(table)} where id=${id}`;
      const existing = await store.run("", () => query.execute(db));
      if (existing.rows.length) throw new Error("Demo resource ID already exists");
      // Reserve before creating. An ambiguous write leaves a route to a
      // missing resource and cannot fall through to another church.
      await sql`insert into demoPublicOwners (kind, resourceId, churchId) values (${kind}, ${id}, ${churchId})`.execute(store.directory());
    }
    return create();
  });
}
