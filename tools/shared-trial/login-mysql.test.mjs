import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "kysely";
import { sourceConfig } from "./copy.mjs";
import { createKysely } from "../../src/shared/infrastructure/KyselyConnection.ts";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.ts";
import { LoginRateLimiter } from "../../src/modules/membership/helpers/LoginRateLimiter.ts";
import { LoginAttemptRepo } from "../../src/modules/membership/repositories/LoginAttemptRepo.ts";
import { UserRepo } from "../../src/modules/membership/repositories/UserRepo.ts";

// Connection-private tables shadow the application tables until disconnect.
test(
  "MySQL checks every limit and only changes the login timestamp",
  { skip: !process.env.MEMBERSHIP_CONNECTION_STRING },
  async () => {
    sourceConfig("membership", false);
    const db = createKysely("membership");
    try {
      await db.connection().execute(async (conn) => {
        await sql`CREATE TEMPORARY TABLE loginAttempts (id varchar(32) primary key, attemptKey varchar(255) unique, attemptCount int, windowStart datetime)`.execute(
          conn,
        );
        await sql`CREATE TEMPORARY TABLE users (id varchar(32) primary key, password varchar(50), lastLogin datetime)`.execute(
          conn,
        );
        await KyselyPool.withDatabases(new Map([["membership", conn]]), async () => {
          const repo = new LoginAttemptRepo(),
            repos = { loginAttempt: repo };
          const ip = "192.0.2.37",
            account = "example@example.invalid";
          const allow = () => LoginRateLimiter.allow(repos, ip, account);
          assert.equal(await allow(), true);
          for (const [attemptKey, attemptCount] of [
            ["acctip|" + account + "|" + ip, LoginRateLimiter.maxPerAccountIp],
            ["account|" + account, LoginRateLimiter.maxPerAccount],
            ["ip|" + ip, LoginRateLimiter.maxPerIp],
          ]) {
            await sql`insert into loginAttempts values ('id',${attemptKey},${attemptCount},now())`.execute(conn);
            assert.equal(await allow(), false);
            await sql`update loginAttempts set windowStart=date_sub(now(),interval 1 day)`.execute(conn);
            assert.equal(await allow(), true);
            await sql`delete from loginAttempts where id='id'`.execute(conn);
          }
          await sql`insert into users (id,password) values ('one','new'),('two','unchanged')`.execute(conn);
          await new UserRepo().recordLogin("one", new Date());
          const rows = await conn.selectFrom("users").selectAll().orderBy("id").execute();
          assert.ok(rows[0].lastLogin);
          assert.equal(rows[0].password, "new");
          assert.equal(rows[1].lastLogin, null);
        });
      });
    } finally {
      await db.destroy();
    }
  },
);
