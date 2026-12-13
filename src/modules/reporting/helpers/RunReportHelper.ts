import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { sqliteReport, sqliteReportTypes } from "../../../shared/infrastructure/demo/sqliteSql.js";
import { ArrayHelper } from "@churchapps/apihelper";
import { Parameter, Query, Report } from "../models/index.js";
import { Repos } from "../repositories/Repos.js";
import { RepoManager } from "../../../shared/infrastructure/index.js";

export class RunReportHelper {
  public static async runAllQueries(report: Report) {
    let depth = 0;
    let keepGoing = true;
    while (keepGoing) {
      keepGoing = await RunReportHelper.runQueries(report, depth);
      if (keepGoing) RunReportHelper.populateQueryResultParameters(report, depth);
      depth++;
    }
  }

  private static populateQueryResultParameters(report: Report, depth: number) {
    report.parameters?.forEach((p) => {
      if (p.source === "query") {
        const table = p.sourceKey.split(".")[0];
        const field = p.sourceKey.split(".")[1];
        report.queries.forEach((q) => {
          if (q.keyName === table && q.depth === depth && q.value) {
            const values: unknown[] = [];
            p.value = values;
            q.value.forEach((v) => {
              values.push(v[field]);
            });
          }
        });
      }
    });
  }

  private static async runQueries(report: Report, depth: number) {
    const queries: Query[] = ArrayHelper.getAll(report.queries, "depth", depth);
    if (queries.length > 0) {
      const promises: Promise<void>[] = [];
      queries.forEach((q) => {
        promises.push(this.runQuery(q, report));
      });
      await Promise.all(promises);
      return true;
    } else return false;
  }

  private static async runQuery(query: Query, report: Report) {
    const parameters: unknown[] = [];

    const sqlite = demoStore()?.current()?.sqlite;
    const storedSql = query.sqlLines.join(" ");
    const template = sqlite ? sqliteReport(storedSql) : storedSql;
    const sql = template.replace(/:[A-Za-z0-9]{1,99}/g, (m) => {
      const p: Parameter = ArrayHelper.getOne(report.parameters, "keyName", m.slice(1));
      const value = Array.isArray(p.value) && p.value.length === 0 ? [null] : p.value;
      // mysql2 expands lists, while SQLite needs one binding per element.
      if (sqlite && Array.isArray(value)) {
        parameters.push(...value);
        return value.map(() => "?").join(", ");
      }
      parameters.push(value);
      return "?";
    });

    const repos = await RepoManager.getRepos<Repos>("reporting");
    query.value = await repos.report.run(query.db, sql, parameters);
    if (sqlite) sqliteReportTypes(storedSql, query.value);
  }
}
