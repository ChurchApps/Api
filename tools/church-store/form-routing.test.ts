import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test, mock } from "node:test";
import { Kysely } from "kysely";
import { createPool } from "mysql2";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { withDemoOwner } from "../../src/shared/infrastructure/demo/PublicRouting.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { demoStore, registerLocalWorker, withDemoChurch } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { UserChurchHelper } from "../../src/modules/membership/helpers/UserChurchHelper.js";
import { FormRepo } from "../../src/modules/membership/repositories/FormRepo.js";
import { QuestionRepo } from "../../src/modules/membership/repositories/QuestionRepo.js";
import { FormSubmissionRepo } from "../../src/modules/membership/repositories/FormSubmissionRepo.js";
import { AnswerRepo } from "../../src/modules/membership/repositories/AnswerRepo.js";
import { MemberPermissionRepo } from "../../src/modules/membership/repositories/MemberPermissionRepo.js";
import { FormSubmissionController } from "../../src/modules/membership/controllers/FormSubmissionController.js";
import { WebhookDispatcher } from "../../src/shared/webhooks/index.js";
import { Environment } from "../../src/shared/helpers/Environment.js";
import { ensurePublicRegistry, indexResources } from "../../deploy/church-store/registry.mjs";

const source = process.env.MEMBERSHIP_CONNECTION_STRING;
const require = createRequire(import.meta.url);

test(
  "demo form lookup and authenticated cross-church submission use the registered owner",
  { skip: !source },
  async () => {
    const connection = new URL(source);
    assert(["localhost", "127.0.0.1"].includes(connection.hostname));
    assert.match(connection.pathname, /^\/\w+$/);
    assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
    const sourceSchema = connection.pathname.slice(1);
    const db = await createConnection(connection.toString());
    const schema = "form_route_" + randomBytes(6).toString("hex");
    const directory = mkdtempSync(join(tmpdir(), "form-route-test-"));
    const owner = "CHU00000001";
    const caller = "CHU00000002";
    const legacy = "CHU00000003";
    const existingForm = "FOR00000001";
    const deleted = "FOR00000002";
    const legacyForm = "FOR00000003";
    const existingQuestion = "QUE00000001";
    const legacyQuestion = "QUE00000003";
    const person = "PER00000001";
    const otherPerson = "PER00000002";
    const removedPerson = "PER00000003";
    let scoped: Kysely<unknown>;
    try {
      await db.query("CREATE DATABASE " + schema + " CHARACTER SET utf8mb4");
      await db.changeUser({ database: schema });
      const tenantTables = ["forms", "questions", "formSubmissions", "answers", "people"];
      for (const table of [...tenantTables, "memberPermissions", "userChurches", "churches", "users"]) {
        await db.query("CREATE TABLE `" + table + "` LIKE `" + sourceSchema + "`.`" + table + "`");
      }
      await db.query(
        "CREATE TABLE demoChurchStorage (churchId VARCHAR(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine VARCHAR(8) NOT NULL)",
      );
      await ensurePublicRegistry(db);
      await db.execute("INSERT INTO demoChurchStorage VALUES (?, 'sqlite'), (?, 'sqlite')", [owner, caller]);
      await db.execute(
        "INSERT INTO forms (id, churchId, name, contentType, removed, archived, restricted) VALUES (?, ?, 'Legacy', 'form', 0, 0, 0)",
        [legacyForm, legacy],
      );
      await db.execute(
        "INSERT INTO questions (id, churchId, formId, title, removed) VALUES (?, ?, ?, 'Legacy question', 0)",
        [legacyQuestion, legacy, legacyForm],
      );

      process.env.STORE_DIR = directory;
      process.env.ENVIRONMENT = "dev";
      const worker = require("../../deploy/church-store/store.cjs");
      registerLocalWorker(async (input) => await worker.execute(input));
      const store = demoStore();
      assert(store);
      connection.pathname = "/" + schema;
      scoped = new Kysely({
        dialect: new DemoDialect({ pool: createPool(connection.toString()) }, store, "membership"),
      });
      const [columns] = await db.query<RowDataPacket[]>(
        `SELECT table_name AS tbl, column_name AS name, data_type AS kind, is_nullable='NO' AS required, column_key='PRI' AS pk, column_default AS def
        FROM information_schema.columns WHERE table_schema=? AND table_name IN (?) ORDER BY table_name,ordinal_position`,
        [schema, tenantTables],
      );
      const layout = tenantTables.map((name) => ({
        module: "membership",
        name,
        columns: columns.filter((c) => c.tbl === name),
        indexes: [],
      }));
      for (const church of [owner, caller]) {
        await store.call({ op: "create", church, layout });
      }

      const query = (church: string, sql: string, args = []) =>
        store.call({ op: "query", church, module: "membership", sql, args });
      await query(
        owner,
        "INSERT INTO forms (id,churchId,name,contentType,removed,archived,restricted) VALUES (?,?,'Public','form',0,0,0),(?,?,'Removed','form',1,0,0)",
        [existingForm, owner, deleted, owner],
      );
      await query(owner, "INSERT INTO questions (id,churchId,formId,title,removed) VALUES (?,?,?,'Owner question',0)", [
        existingQuestion,
        owner,
        existingForm,
      ]);
      await query(
        owner,
        "INSERT INTO questions (id,churchId,formId,title,removed) VALUES ('QUE00000002',?,?,'Removed question',0)",
        [owner, deleted],
      );
      // Deliberately reuse the ID in the caller's file. Only the registry owner is authoritative.
      await query(
        caller,
        "INSERT INTO forms (id,churchId,name,contentType,removed,archived,restricted) VALUES (?,?,'Caller shadow','form',0,0,0)",
        [existingForm, caller],
      );
      await query(
        caller,
        "INSERT INTO questions (id,churchId,formId,title,removed) VALUES (?,?,?,'Caller question',0)",
        [existingQuestion, caller, existingForm],
      );
      await query(
        owner,
        "INSERT INTO people (id,churchId,displayName,lastName,removed) VALUES (?,?,'Person Z','Z',0),(?,?,'Person A','A',NULL),(?,?,'Removed','B',1)",
        [person, owner, otherPerson, owner, removedPerson, owner],
      );
      await db.beginTransaction();
      await indexResources(db, owner, [existingForm, deleted]);
      await indexResources(db, owner, [existingForm, deleted]);
      await assert.rejects(indexResources(db, caller, [existingForm]), /another church/);
      await db.commit();
      await db.execute(
        "INSERT INTO memberPermissions (id,churchId,contentId,memberId,action) VALUES ('MAP00000001',?,?,?,'view'),('MAP00000002',?,?,?,'admin')",
        [owner, existingForm, person, caller, existingForm, person],
      );
      await db.execute(
        "INSERT INTO memberPermissions (id,churchId,contentId,memberId,action) VALUES ('MAP00000003',?,?,?,'edit'),('MAP00000004',?,?,?,'admin'),('MAP00000005',?,?,?,'admin')",
        [owner, existingForm, otherPerson.toLowerCase(), owner, existingForm, removedPerson, owner, deleted, person],
      );

      const form = new FormRepo();
      const question = new QuestionRepo();
      const formSubmission = new FormSubmissionRepo();
      const answer = new AnswerRepo();
      const memberPermission = new MemberPermissionRepo();
      const controller = new FormSubmissionController();
      mock.method(WebhookDispatcher, "emit", async () => {});
      Environment.captchaEnforce = false;
      Object.assign(controller, { repos: { form, question, formSubmission, answer }, sendEmails: async () => {} });

      await KyselyPool.withDatabases(new Map([["membership", scoped]]), async () => {
        assert.equal((await form.access(existingForm))?.churchId, owner);
        // A duplicate at signup must not cause discovery of either the other SQLite church or MySQL.
        await db.execute("INSERT INTO churches (id, name) VALUES (?, 'Assigned'), (?, 'Other'), (?, 'MySQL')", [
          owner,
          caller,
          legacy,
        ]);
        const email = "member@example.test";
        await db.execute("INSERT INTO users(id,email) VALUES ('USER0000001',?)", [email]);
        await query(owner, "UPDATE people SET email=? WHERE id=?", [email, person]);
        await db.execute(
          "INSERT INTO people (id, churchId, email, removed) VALUES ('STALE000001', ?, ?, 0), ('MYSQL000001', ?, ?, 0)",
          [owner, email, legacy, email],
        );
        await query(
          caller,
          "INSERT INTO people (id, churchId, email, removed) VALUES ('DUP00000001', ?, ?, 0), ('DUP00000002', ?, ?, 0)",
          [caller, email, caller, email],
        );
        for (let i = 0; i < 2; i++) {
          await withDemoChurch(caller, () => UserChurchHelper.createForNewUser("USER0000001", email));
        }
        const [links] = await db.query<RowDataPacket[]>(
          "SELECT churchId, personId FROM userChurches ORDER BY churchId",
        );
        assert.deepEqual(links, []);
        await UserChurchHelper.createForNewUser("USER0000001", email, owner);
        const [selected] = await db.query<RowDataPacket[]>("SELECT churchId, personId FROM userChurches");
        assert.deepEqual(selected.map(r => [r.churchId,r.personId]), [[owner,person]]);
        assert.equal(await form.access(deleted), null);
        assert.deepEqual(await question.loadForUnrestrictedForm(deleted), []);
        const questions = await question.loadForUnrestrictedForm(existingForm);
        assert.deepEqual(
          questions.map((q) => q.title),
          ["Owner question"],
        );
        await withDemoChurch(caller, async () => {
          assert.equal((await form.access(existingForm))?.name, "Public");
          assert.equal((await form.loadStandalone(owner, existingForm))?.name, "Public");
          assert.equal(await form.loadStandalone(caller, existingForm), null);
          assert.equal((await form.access(legacyForm))?.churchId, legacy);
          assert.deepEqual(
            (await question.loadForUnrestrictedForm(legacyForm)).map((q) => q.title),
            ["Legacy question"],
          );
        });
        await withDemoChurch(owner, async () => {
          assert.deepEqual(
            (await form.loadMemberForms(owner, person)).map((f) => f.action),
            ["view"],
          );
          assert.equal((await form.loadWithMemberPermissions(owner, existingForm, person))?.action, "view");
          assert.deepEqual(await form.loadMemberArchivedForms(owner, person), []);
          await query(owner, "UPDATE forms SET archived=1 WHERE id=?", [existingForm]);
          assert.deepEqual(
            (await form.loadMemberArchivedForms(owner, person)).map((f) => f.id),
            [existingForm],
          );
          assert.deepEqual(await form.loadMemberArchivedForms(owner, "UNRELATED01"), []);
          await query(owner, "UPDATE forms SET archived=0 WHERE id=?", [existingForm]);
          assert.deepEqual(
            (await memberPermission.loadFormsByPerson(owner, person)).map((p) => [p.action, p.personName]),
            [
              ["admin", "Person Z"],
              ["view", "Person Z"],
            ],
          );
          assert.deepEqual(await memberPermission.loadFormsByPerson(owner, removedPerson), []);
          assert.deepEqual(
            (await memberPermission.loadPeopleByForm(owner, existingForm)).map((p) => [p.action, p.personName]),
            [
              ["edit", "Person A"],
              ["view", "Person Z"],
            ],
          );
        });
        const created = await withDemoChurch(owner, () =>
          form.save({ churchId: owner, name: "Restricted", contentType: "form", restricted: true }),
        );
        await query(
          owner,
          "INSERT INTO questions (id,churchId,formId,title,removed) VALUES ('QUE00000004',?,?,'Restricted question',0)",
          [owner, created.id],
        );
        assert.equal((await form.access(created.id))?.churchId, owner);
        assert.equal((await form.access(created.id))?.restricted, true);
        assert.deepEqual(await question.loadForUnrestrictedForm(created.id), []);

        function submit(churchId: string, adminId: string, formId: string, content: string) {
          const auth = { churchId, id: adminId, checkAccess: () => false };
          Object.assign(controller, {
            actionWrapper: (_req, _res, action) => withDemoChurch(churchId, () => action(auth)),
          });
          const req = {
            body: [{ formId, churchId: caller, answers: [{ questionId: existingQuestion, value: content }] }],
          };
          return controller.save(
            req as Parameters<typeof controller.save>[0],
            {} as Parameters<typeof controller.save>[1],
          );
        }
        await submit("", "", existingForm, "anonymous");
        await submit(caller, "signed-in", existingForm, "other church");
        const denied = (await submit(caller, "signed-in", created.id, "denied")) as { error?: string }[];
        assert.match(denied[0].error, /not allowed/);
      });

      const owners = await query(owner, "SELECT value FROM answers ORDER BY value");
      assert.deepEqual(
        owners.rows.map((a) => a.value),
        ["anonymous", "other church"],
      );
      assert.equal((await query(caller, "SELECT id FROM formSubmissions")).rows.length, 0);
      const [mysqlSubmissions] = await db.query<RowDataPacket[]>("SELECT id FROM formSubmissions");
      assert.equal(mysqlSubmissions.length, 0);
      await db.execute("DELETE FROM demoChurchStorage WHERE churchId=?", [owner]);
      await KyselyPool.withDatabases(new Map([["membership", scoped]]), async () => {
        await assert.rejects(
          withDemoOwner("form", existingForm, async () => "unexpected fallback"),
          /Invalid demo resource assignment/,
        );
      });
    } finally {
      mock.restoreAll();
      await scoped?.destroy();
      try {
        await db.query("DROP DATABASE IF EXISTS " + schema);
      } finally {
        await db.end();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  },
);
