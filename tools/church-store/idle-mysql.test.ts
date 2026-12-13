import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPool } from "mysql2";
import { demoWebPool, trackDemoSessions, drainDemoSessions } from "../../src/shared/infrastructure/demo/idleMysql.js";

test(
  "demo web drain closes only idle sessions and keeps queued and active work usable",
  { skip: !process.env.MEMBERSHIP_CONNECTION_STRING },
  async (t) => {
    const uri = new URL(process.env.MEMBERSHIP_CONNECTION_STRING!);
    assert(["localhost", "127.0.0.1"].includes(uri.hostname));
    assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
    const saved = { ...process.env };
    t.after(() => {
      process.env = saved;
    });
    Object.assign(process.env, {
      STAGE: "demo",
      ENVIRONMENT: "demo",
      AWS_REGION: "us-east-2",
      AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web",
    });
    assert.equal(demoWebPool(), false);
    process.env.AWS_LAMBDA_FUNCTION_NAME = "api-demo-web";
    assert.equal(demoWebPool(), true);
    const pool = createPool({ uri: uri.href, connectionLimit: 1, gracefulEnd: true });
    trackDemoSessions(pool);
    const client = pool.promise();
    t.after(() => client.end());
    const first = await client.getConnection();
    const id = first.threadId;
    first.release();
    const active = await client.getConnection();
    assert.equal(active.threadId, id);
    drainDemoSessions();
    await active.query("select 1");
    const pending = client.getConnection();
    active.release();
    drainDemoSessions();
    const queued = await pending;
    assert.equal(queued.threadId, id);
    await queued.query("select 1");
    queued.release();
    drainDemoSessions();
    const next = await client.getConnection();
    assert.notEqual(next.threadId, id);
    await next.query("select 1");
    next.release();
    drainDemoSessions();
  },
);
