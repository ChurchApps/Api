import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, before, it } from "node:test";
import { Kysely, SqliteDialect } from "kysely";
import { KyselyPool } from "../../../../shared/infrastructure/KyselyPool.js";
import { HouseholdActorHelper } from "../HouseholdActorHelper.js";

const file = new DatabaseSync(":memory:");
let db: Kysely<unknown>;

const years = (n: number) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - n); return d.toISOString().slice(0, 10); };

// id, church, household, role, first name, birth date, removed, email
const people: [string, string, string | null, string | null, string, string | null, number, string][] = [
  [
    "mom", "c1", "h1", "Head", "Sarah", years(40), 0, "home@example.com"
  ],
  [
    "dad", "c1", "h1", "Spouse", "Sam", null, 0, "dad@example.com"
  ],
  [
    "emma", "c1", "h1", "Child", "Emma", years(10), 0, "home@example.com"
  ],
  [
    "noah", "c1", "h1", "Child", "Noah", null, 0, ""
  ],
  [
    "grown", "c1", "h1", "Child", "Grown", years(19), 0, ""
  ],
  [
    "gone", "c1", "h1", "Child", "Gone", years(9), 1, ""
  ],
  [
    "gran", "c1", "h1", "Other", "Gran", years(70), 0, ""
  ],
  [
    "cousin", "c1", "h2", "Child", "Cousin", years(8), 0, ""
  ],
  [
    "teen", "c1", "h3", "Head", "Teen", years(17), 0, ""
  ],
  [
    "teenkid", "c1", "h3", "Child", "Kid", years(1), 0, ""
  ],
  [
    "elsewhere", "c2", "h1", "Child", "Else", years(8), 0, ""
  ],
  [
    "loose", "c1", "", "Head", "Loose", years(50), 0, ""
  ],
  [
    "loosekid", "c1", "", "Child", "Lost", years(5), 0, ""
  ],
  [
    "exmom", "c1", "h1", "Spouse", "Ex", years(41), 1, ""
  ]
];

before(() => {
  file.exec("CREATE TABLE people (id TEXT, churchId TEXT, householdId TEXT, householdRole TEXT, firstName TEXT, lastName TEXT, displayName TEXT, birthDate TEXT, removed INTEGER, email TEXT, mobilePhone TEXT, smsOptedOut INTEGER)");
  const insert = file.prepare("INSERT INTO people (id, churchId, householdId, householdRole, firstName, birthDate, removed, email, displayName) VALUES (?,?,?,?,?,?,?,?,?)");
  people.forEach((p) => insert.run(...p, p[4]));
  const bind = (v: unknown) => (typeof v === "boolean" ? Number(v) : v) as SQLInputValue;
  const database = { prepare: (text: string) => { const s = file.prepare(text); return { reader: true, all: (args: unknown[]) => s.all(...args.map(bind)), run: () => ({ changes: 0, lastInsertRowid: 0 }), iterate: () => [][Symbol.iterator]() }; }, close: () => undefined };
  db = new Kysely<unknown>({ dialect: new SqliteDialect({ database: database as unknown as ConstructorParameters<typeof SqliteDialect>[0]["database"] }) });
});
after(() => file.close());

const actFor = async (churchId: string, personId: string) => (await KyselyPool.withDatabases(new Map([["membership", db]]), () => HouseholdActorHelper.loadActFor(churchId, personId))).map((p) => p.id);

it("lists only live children of this household in this church, including one with no birth date", async () => {
  assert.deepEqual(await actFor("c1", "mom"), ["emma", "noah"]);
  assert.deepEqual(await actFor("c1", "dad"), ["emma", "noah"]);
});

it("gives nothing to children, other relatives, under-18 heads, removed adults or people without a household", async () => {
  for (const id of [
    "emma", "grown", "gran", "teen", "exmom", "loose", "", "missing"
  ]) assert.deepEqual(await actFor("c1", id), [], id);
  assert.deepEqual(await actFor("c2", "mom"), []);
});

it("finds each child's parents and nobody's for an adult", async () => {
  const parents = await KyselyPool.withDatabases(new Map([["membership", db]]), () => HouseholdActorHelper.loadParents("c1", ["emma", "dad", "cousin", "teenkid"]));
  assert.deepEqual(parents.map((p) => [p.childId, p.personId, p.childName, p.childEmail, p.email]), [
    ["emma", "dad", "Emma", "home@example.com", "dad@example.com"],
    ["emma", "mom", "Emma", "home@example.com", "home@example.com"]
  ]);
});
