import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Kysely, MysqlDialect } from "kysely";
import {
  withLanguage,
  adaptDirectorySql,
  identityIndexSql,
  identityValidationSql,
  registerLanguage,
} from "./language.mjs";

const mysql = new Kysely({ dialect: new MysqlDialect({ pool: {} }) });

function fixture(t, { locale, beforeMigration, migrate = true } = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT COLLATE NOCASE UNIQUE, password TEXT,
      firstName TEXT, lastName TEXT, registrationDate DATETIME, lastLogin DATETIME);
    CREATE TABLE churches (id TEXT PRIMARY KEY, name TEXT, subDomain TEXT COLLATE NOCASE, archivedDate DATETIME);
  `);
  registerLanguage(db, { locale });
  beforeMigration?.(db);
  if (migrate) for (const sql of [...identityIndexSql, ...identityValidationSql]) db.exec(sql);

  function run(query, explain = false) {
    const { sql, parameters } = query.compile();
    const adapted = adaptDirectorySql(sql, parameters, locale);
    if (explain) return db.prepare("EXPLAIN QUERY PLAN " + adapted.sql).all(...adapted.params);
    return adapted.finish(db.prepare(adapted.sql).all(...adapted.params));
  }
  return { db, run };
}

const users = () => mysql.selectFrom("users").selectAll();
const churches = () => mysql.selectFrom("churches").selectAll();
const userByEmail = (email) => users().where("email", "=", email);
const churchByDomain = (domain) => churches().where("subDomain", "=", domain).where("archivedDate", "is", null);

test("email lookup preserves display values and uses a unique canonical index", (t) => {
  const { db, run } = fixture(t);
  const create = db.prepare("INSERT INTO users (id, email, password) VALUES (?, ?, ?)");
  const original = "JOSE\u0301@Bücher.Example";
  create.run("u1", original, "test-password");
  const alias = "josé@xn--bcher-kva.example";
  assert.equal(run(userByEmail(alias))[0].email, original);
  assert.equal(run(userByEmail(alias).where("password", "=", "test-password"))[0].id, "u1");
  assert.equal(run(userByEmail(alias).where("password", "=", "invalid")).length, 0);
  assert.match(run(userByEmail(alias), true)[0].detail, /USING INDEX shared_users_email/);
  assert.throws(() => create.run("duplicate", alias, "test"), /UNIQUE constraint failed/);

  create.run("u2", "jose@bücher.example", "test");
  create.run("u3", "jоsé@bücher.example", "test"); // Cyrillic о
  create.run("u4", "josé+tag@bücher.example", "test");
  assert.equal(run(userByEmail("JOSE@BÜCHER.EXAMPLE"))[0].id, "u2");
  assert.equal(run(userByEmail("JОSÉ@BÜCHER.EXAMPLE"))[0].id, "u3");
  assert.equal(run(userByEmail("josé+tag@bücher.example"))[0].id, "u4");
  assert.deepEqual(run(userByEmail("josé@bucher.example")), []);
  assert.deepEqual(run(userByEmail("josé@bücher.example' OR 1=1 --")), []);

  const update = db.prepare("UPDATE users SET email = ? WHERE id = ?");
  assert.throws(() => update.run(alias, "u2"), /UNIQUE constraint failed/);
  assert.equal(run(userByEmail("jose@bücher.example"))[0].id, "u2");
  update.run("ПОЛЬЗОВАТЕЛЬ@ПРИМЕР.РФ", "u1");
  assert.deepEqual(run(userByEmail(alias)), []);
  assert.equal(run(userByEmail("пользователь@xn--e1afmkfd.xn--p1ai"))[0].email, "ПОЛЬЗОВАТЕЛЬ@ПРИМЕР.РФ");
});

test("email identity is independent of search locale and keeps distinct mailbox spellings", (t) => {
  const { db, run } = fixture(t, { locale: "tr" });
  const create = db.prepare("INSERT INTO users (id, email) VALUES (?, ?)");
  create.run("u1", "I@faß.example");
  create.run("u2", "İ@faß.example");
  create.run("u3", "ı@faß.example");
  create.run("u4", "I@fass.example");
  create.run("u5", "Straße@example.invalid");
  create.run("u6", "Strasse@example.invalid");
  create.run("u7", '"name@tag"@example.invalid');
  assert.equal(run(userByEmail("i@xn--fa-hia.example"))[0].id, "u1");
  assert.equal(run(userByEmail("i\u0307@faß.example"))[0].id, "u2");
  assert.equal(run(userByEmail("ı@faß.example"))[0].id, "u3");
  assert.equal(run(userByEmail("i@fass.example"))[0].id, "u4");
  assert.equal(run(userByEmail("STRAẞE@example.invalid"))[0].id, "u5");
  assert.equal(run(userByEmail("STRASSE@example.invalid"))[0].id, "u6");
  assert.equal(run(userByEmail('"NAME@tag"@example.invalid'))[0].id, "u7");
  assert.deepEqual(run(userByEmail("NAME@tag@example.invalid")), []);
});

test("church routing uses DNS identity and reserves it on both writes and updates", (t) => {
  const { db, run } = fixture(t);
  const create = db.prepare("INSERT INTO churches (id, subDomain) VALUES (?, ?)");
  const update = db.prepare("UPDATE churches SET subDomain = ? WHERE id = ?");
  create.run("c1", "MAN\u0303ANA");
  create.run("c2", "manana");
  create.run("c3", "example");
  create.run("c4", "еxample"); // Cyrillic е
  create.run("c5", "00042");
  assert.equal(run(churchByDomain("xn--maana-pta"))[0].subDomain, "MAN\u0303ANA");
  assert.equal(run(churchByDomain("mañana"))[0].id, "c1");
  assert.equal(run(churchByDomain("manana"))[0].id, "c2");
  assert.equal(run(churchByDomain("EXAMPLE"))[0].id, "c3");
  assert.equal(run(churchByDomain("ЕXAMPLE"))[0].id, "c4");
  assert.equal(run(churchByDomain("00042"))[0].id, "c5");
  assert.deepEqual(run(churchByDomain("42")), []);
  assert.deepEqual(run(churchByDomain("https://example")), []);
  assert.deepEqual(run(churchByDomain("%65xample")), []);
  assert.deepEqual(run(churchByDomain("exa\u00admple")), []);
  assert.match(run(churchByDomain("MAÑANA"), true)[0].detail, /USING INDEX shared_churches_subDomain/);
  assert.throws(() => create.run("c6", "xn--maana-pta"), /UNIQUE constraint failed/);
  assert.throws(() => update.run("mañana", "c2"), /UNIQUE constraint failed/);
  assert.equal(run(churchByDomain("manana"))[0].id, "c2");
  update.run("教会", "c1");
  assert.equal(run(churchByDomain("教会"))[0].subDomain, "教会");
  assert.deepEqual(run(churchByDomain("mañana")), []);
  db.prepare("UPDATE churches SET archivedDate = ? WHERE id = ?").run("2026-01-01", "c1");
  assert.deepEqual(run(churchByDomain("教会")), []);
  create.run("c6", "教会");
  assert.equal(run(churchByDomain("教会"))[0].id, "c6");
  assert.throws(() => db.exec("UPDATE churches SET archivedDate=NULL WHERE id='c1'"), /UNIQUE constraint failed/);
});

test("legacy data preserves password lookups and excludes malformed names from church routing", (t) => {
  const { db, run } = fixture(t, {
    beforeMigration(db) {
      db.exec(`INSERT INTO users (id,email,password) VALUES ('u1','Légacy@broken-','test-password'), ('u2','',NULL), ('u3',NULL,NULL);
        INSERT INTO churches (id,subDomain,archivedDate) VALUES ('c1','broken-','2026-01-01'), ('c2','',NULL), ('c3',NULL,NULL);`);
    },
  });
  assert.equal(run(users().where("id", "=", "u1"))[0].email, "Légacy@broken-");
  assert.equal(run(churches().where("id", "=", "c1"))[0].subDomain, "broken-");
  const passwordLookup = userByEmail("LE\u0301GACY@BROKEN-").where("password", "=", "test-password");
  assert.equal(run(passwordLookup)[0].id, "u1");
  assert.match(run(passwordLookup, true)[0].detail, /USING INDEX shared_users_email/);
  for (const value of ["Legacy@broken-", "légacy@broken", "", null]) assert.deepEqual(run(userByEmail(value)), []);
  for (const value of ["broken-", "", null]) assert.deepEqual(run(churchByDomain(value)), []);
  db.exec("UPDATE users SET email = email, firstName = 'Display' WHERE id = 'u1'");
  assert.throws(() => db.exec("UPDATE users SET email = 'LEGACY MALFORMED' WHERE id = 'u1'"), /Invalid users\.email/);
  assert.throws(() => db.exec("INSERT INTO users (id,email) VALUES ('u4','other malformed')"), /Invalid users\.email/);
  assert.throws(() => db.exec("UPDATE churches SET archivedDate=NULL WHERE id='c1'"), /Invalid churches\.subDomain/);
  assert.throws(
    () => db.exec("INSERT INTO churches (id,subDomain) VALUES ('c4','bad host')"),
    /Invalid churches\.subDomain/,
  );
});

test("canonical collision aborts index creation without merging source records", (t) => {
  const { db } = fixture(t, { migrate: false });
  db.prepare("INSERT INTO users (id,email) VALUES (?,?),(?,?)").run(
    "u1",
    "É@Bücher.Example",
    "u2",
    "e\u0301@xn--bcher-kva.example",
  );
  assert.throws(() => db.exec(identityIndexSql[0]), /UNIQUE constraint failed/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 2);
});

function churchSearch(term) {
  const pattern = "%" + term.trim().replace(/\s+/g, "%") + "%";
  return churches()
    .where((eb) => eb.or([eb("name", "like", pattern), eb("id", "=", term.trim())]))
    .where("archivedDate", "is", null)
    .orderBy("name")
    .limit(50);
}

function userSearch(term, limit = 50) {
  const pattern = `%${term}%`;
  return mysql
    .selectFrom("users")
    .select(["id", "email", "firstName", "lastName", "registrationDate", "lastLogin"])
    .where((eb) =>
      eb.or([eb("email", "like", pattern), eb("firstName", "like", pattern), eb("lastName", "like", pattern)]),
    )
    .orderBy("lastName")
    .orderBy("firstName")
    .limit(limit);
}

test("repository-shaped multilingual LIKE queries preserve display, wildcards, and parameter boundaries", (t) => {
  const { db, run } = fixture(t);
  const addChurch = db.prepare("INSERT INTO churches (id, name) VALUES (?, ?)");
  addChurch.run("c1", "Église Saint-André");
  addChurch.run("c2", "Iglesia Niño de Praga");
  addChurch.run("c3", "東京 キリスト教会");
  addChurch.run("c4", "ЦЕРКОВЬ Надежды");
  addChurch.run("c5", "Cloud 100%");
  addChurch.run("c6", "Cloud 1000");
  addChurch.run("c7", "Église Hors Service");
  db.exec("UPDATE churches SET archivedDate = '2026-01-01' WHERE id = 'c7'");
  assert.equal(run(churchSearch("e\u0301glise andre"))[0].name, "Église Saint-André");
  assert.equal(run(churchSearch("NINO"))[0].id, "c2");
  assert.equal(run(churchSearch("東京 教_"))[0].id, "c3");
  assert.equal(run(churchSearch("церковь надежды"))[0].id, "c4");
  assert.equal(run(churchSearch("c1"))[0].id, "c1");
  assert.deepEqual(
    run(churchSearch("100\\%")).map((row) => row.id),
    ["c5"],
  );
  assert.deepEqual(
    run(churchSearch("eglise")).map((row) => row.id),
    ["c1"],
  );
  assert.deepEqual(run(churchSearch("' OR 1=1 --")), []);

  db.prepare("INSERT INTO users (id,email,firstName,lastName) VALUES (?,?,?,?)").run(
    "u1",
    "name@example.invalid",
    "Σοφία",
    "Παπαδόπουλος",
  );
  assert.equal(run(userSearch("ΣΟΦΙΑ"))[0].firstName, "Σοφία");
  assert.deepEqual(run(userByEmail("náme@example.invalid")), []);
  assert.equal(run(userSearch("náme"))[0].id, "u1");
});

test("locale controls search and directory order before the repository limit", (t) => {
  const names = [
    ["u1", "Zebra"],
    ["u2", "Åker"],
    ["u3", "Öberg"],
    ["u4", "Abe"],
  ];
  const en = fixture(t, { locale: "en" });
  const sv = fixture(t, { locale: "sv" });
  for (const { db } of [en, sv]) {
    const create = db.prepare("INSERT INTO users (id,lastName) VALUES (?,?)");
    for (const [id, name] of names) create.run(id, name);
  }
  assert.deepEqual(
    en.run(userSearch("", 2)).map((row) => row.lastName),
    ["Abe", "Åker"],
  );
  assert.deepEqual(
    sv.run(userSearch("", 2)).map((row) => row.lastName),
    ["Abe", "Zebra"],
  );
  assert.equal(en.run(userSearch("aker"))[0].id, "u2");
  assert.deepEqual(sv.run(userSearch("aker")), []);
  assert.equal(sv.run(userSearch("A\u030AKER"))[0].id, "u2");
});

test("adapter leaves other tables' email and subdomain comparisons unchanged", () => {
  const site = "select * from `sites` where `subDomain` = ?";
  const person = "select * from `people` where `email` = ?";
  assert.equal(adaptDirectorySql(site, ["example"]).sql, site);
  assert.equal(adaptDirectorySql(person, ["a@example.invalid"]).sql, person);
});

test("concurrent language preferences do not cross requests or change account selection", async (t) => {
  const { db, run } = fixture(t);
  db.exec(
    "INSERT INTO users (id,lastName,email) VALUES ('a','Åker','i@example.invalid'),('b','Zebra','b@example.invalid')",
  );
  await Promise.all(
    [
      ["fr;q=0.2, sv-SE;q=0.9", "Zebra", 0],
      ["sv;q=0,en", "Åker", 1],
      ["bad_tag,xx-XX", "Åker", 1],
    ].map(([header, first, hits]) =>
      withLanguage(header, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(run(userSearch("", 1))[0].lastName, first);
        assert.equal(run(userSearch("aker")).length, hits);
        assert.equal(run(userByEmail("I@example.invalid"))[0].id, "a");
      }),
    ),
  );
});

test("plain names are searched without comparing every substring in the collator", (t) => {
  const { db, run } = fixture(t);
  const create = db.prepare("INSERT INTO churches (id, name) VALUES (?, ?)");
  for (let i = 0; i < 200; i++) create.run("c" + i, `Grace Community Church of Springfield ${i}`);
  create.run("accent", "Église Zion");
  const compare = Object.getOwnPropertyDescriptor(Intl.Collator.prototype, "compare");
  let compared = 0;
  t.after(() => Object.defineProperty(Intl.Collator.prototype, "compare", compare));
  Object.defineProperty(Intl.Collator.prototype, "compare", {
    ...compare,
    get() {
      const original = compare.get.call(this);
      return (a, b) => {
        compared++;
        return original(a, b);
      };
    },
  });
  const search = (pattern) => withLanguage("en-US", () => run(churches().where("name", "like", pattern))).map(({ id }) => id);
  assert.deepEqual(search("%zion%"), ["accent"]);
  assert.deepEqual(search("%GRACE%church%field 19_"), Array.from({ length: 10 }, (_, i) => "c19" + i));
  // Only the accented name needs the collator. Every name used it before: about 200,000 calls.
  assert.ok(compared < 2000, `${compared} comparisons`);
});

test("the plain search agrees with the collator in every language that uses it", (t) => {
  const { db, run } = fixture(t);
  const create = db.prepare("INSERT INTO churches (id, name) VALUES (?, ?)");
  let seed = 11;
  const pick = (from) => from[(seed = (seed * 48271) % 2147483647) % from.length];
  const text = (from, size) => Array.from({ length: size }, () => pick(from)).join("");
  const letters = [..."aAbcCdhiIlnsSuvwyzZ019 .,'&-/()"];
  for (let i = 0; i < 120; i++) create.run(String(i), text(letters, i % 14));
  const patterns = ["%", "", "%%", "a%", "%a", "_", "%_a%", "%\\%%", "%ch%", "%ss%", "%ae%", "% %"];
  for (let i = 0; i < 60; i++) patterns.push(text([...letters, "%", "%", "%", "_"], 1 + (i % 6)));
  const search = (locale, pattern) =>
    withLanguage(locale, () => run(churches().where("name", "like", pattern))).map(({ id }) => id);
  for (const pattern of patterns) {
    // Indonesian uses the root rules like English and always takes the collator path.
    const expected = search("id", pattern);
    for (const locale of ["en", "de", "es", "fr", "it", "nl", "pt"]) {
      assert.deepEqual(search(locale, pattern), expected, `${locale} ${JSON.stringify(pattern)}`);
    }
  }
});
