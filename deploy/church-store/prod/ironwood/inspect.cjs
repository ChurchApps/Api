const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { createConnection } = require("mysql2/promise");
const { ca } = require("aws-ssl-profiles");
const { DatabaseUrlParser } = require("../../../../src/shared/helpers/DatabaseUrlParser.ts");
const church = "Hchi650pfrH";
exports.handler = async (event) => {
  let phase = "challenge";
  try {
    assert(
      typeof event === "string" &&
        Date.now() < Number(process.env.EXPIRES) &&
        createHash("sha256").update(event).digest("hex") === process.env.CHALLENGE,
    );
    const { urls, layout, compareGroups } = JSON.parse(event);
    const modules = ["membership", "attendance", "content", "doing", "giving", "messaging"];
    const configs = modules.map((m) => DatabaseUrlParser.parseConnectionString(urls[m]));
    const shared = configs.every((c) => ["host", "port", "user", "password"].every((k) => c[k] === configs[0][k]));
    const report = { shared, counts: {}, totals: {}, triggers: 0, foreignKeys: 0, misspelled: 0 };
    assert(layout.length === 134);
    for (const [i, module] of modules.entries()) {
      phase = module;
      const db = await createConnection({
        ...configs[i],
        connectTimeout: 5000,
        ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
        multipleStatements: false,
      });
      try {
        await db.query("SET SESSION MAX_EXECUTION_TIME=5000");
        await db.query("START TRANSACTION READ ONLY");
        const rows = async (q, args = []) => (await db.execute(q, args))[0];
        if (i === 0) {
          const targets = await rows("SELECT id,name,archivedDate FROM churches WHERE id=?", [church]);
          assert(
            targets.length === 1 &&
              targets[0].id === church &&
              targets[0].name.trim() === "Ironwood Church" &&
              !targets[0].archivedDate,
          );
          report.matched = true;
          report.links = Number((await rows("SELECT COUNT(*) n FROM userChurches WHERE churchId=?", [church]))[0].n);
          report.assigned =
            !!(
              await rows(
                "SELECT 1 FROM information_schema.tables WHERE table_schema=database() AND table_name='demoChurchStorage'",
              )
            ).length && !!(await rows("SELECT 1 FROM demoChurchStorage WHERE churchId=?", [church])).length;
        }
        if (i === 0 && compareGroups) {
          const [assignment] = await rows("SELECT engine FROM demoChurchStorage WHERE churchId=?", [church]);
          assert(assignment?.engine === "sqlite2");
          report.groups = await require("./groups.cjs").compareGroups(db);
        }
        report.triggers += Number(
          (await rows("SELECT COUNT(*) n FROM information_schema.triggers WHERE trigger_schema=database()"))[0].n,
        );
        report.foreignKeys += Number(
          (
            await rows(
              "SELECT COUNT(*) n FROM information_schema.referential_constraints WHERE constraint_schema=database()",
            )
          )[0].n,
        );
        let total = 0;
        const tables = layout.filter((t) => t.module === module).map((t) => t.name);
        if (module === "doing") tables.push("notes");
        for (const t of tables) {
          assert(/^[a-zA-Z0-9_]+$/.test(t));
          const [{ n, exact }] = await rows(
            "SELECT COUNT(*) n,SUM(CAST(churchId AS BINARY)=CAST(? AS BINARY)) exact FROM `" + t + "` WHERE churchId=?",
            [church, church],
          );
          report.misspelled += Number(n) - Number(exact);
          if (Number(n) > 0) report.counts[module + "." + t] = Number(n);
          total += Number(n);
        }
        report.totals[module] = total;
        await db.rollback();
      } finally {
        await db.end();
      }
    }
    return { ok: true, report };
  } catch (e) {
    return { phase, code: /^(ER_[A-Z_]+|ERR_ASSERTION)$/.test(e.code) ? e.code : "CHECK_FAILED" };
  }
};
