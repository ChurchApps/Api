import { type CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, type QueryResult } from "kysely";

export function capturingDb<Database>(source: unknown[] | ((query: CompiledQuery) => unknown[]) = []) {
  const queries: Pick<CompiledQuery, "sql" | "parameters">[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: query.sql, parameters: query.parameters });
      const rows = typeof source === "function" ? source(query) : source;
      return { rows: rows as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}
