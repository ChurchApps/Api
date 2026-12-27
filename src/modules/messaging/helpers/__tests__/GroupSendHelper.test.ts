import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Kysely } from "kysely";

// Group email and texts that outlast the request, on a real church file: every person once, whatever goes wrong.
const home = mkdtempSync(join(tmpdir(), "group-send-"));
const root = resolve(import.meta.dirname, "../../../../..");
mkdirSync(join(home, "churches"));
Object.assign(process.env, { ENVIRONMENT: "selfhost", SELF_HOSTED: "1", STORE_DIR: join(home, "churches"), STORE_LAYOUT: join(root, "tools/shared-trial/tenants-v1.json"), FILE_STORE: "disk", JWT_SECRET: "x".repeat(32), ENCRYPTION_KEY: "x".repeat(32) });

const provider = { name: "Bulk", sendBulk: mock.fn(), sendMessage: mock.fn(), addSubscriber: mock.fn(), capabilities: { addSubscriber: false } };
mock.module("@churchapps/texting", { exports: { getProvider: () => provider } });
mock.module("../TextingConfigHelper.js", { exports: { TextingConfigHelper: { load: async () => ({ providerName: "bulk" }) } } });

const { execute } = createRequire(import.meta.url)(join(root, "deploy/church-store/store.cjs"));
const { upgrade } = await import(join(root, "tools/shared-trial/schema.mjs"));
const { directory } = await import(join(root, "deploy/demo-directory/service.mjs"));
const { installLocalDirectory } = await import("../../../../shared/infrastructure/localSQLite.js");
const { registerLocalWorker, demoStore } = await import("../../../../shared/infrastructure/demo/ChurchStore.js");
const { KyselyPool } = await import("../../../../shared/infrastructure/KyselyPool.js");
const { Environment } = await import("../../../../shared/helpers/Environment.js");
const { ChurchEmailLimiter } = await import("../../../../shared/helpers/ChurchEmailLimiter.js");
const { TransactionalEmailHelper } = await import("../../../../shared/helpers/TransactionalEmailHelper.js");
const { Repos } = await import("../../repositories/index.js");
const { GroupSendHelper } = await import("../GroupSendHelper.js");
const { WhatsAppHelper } = await import("../WhatsAppHelper.js");
const { GroupEmailOptOutHelper } = await import("../GroupEmailOptOutHelper.js");
const { UnsubscribeController } = await import("../../controllers/UnsubscribeController.js");

type Row = Record<string, unknown>;
const KEY = "0123456789abcdef0123";
let church = "";
const db = (module: string) => KyselyPool.getDb<Record<string, Row>>(module) as Kysely<Record<string, Row>>;
const inChurch = <T>(fn: () => Promise<T>) => demoStore().runOwned(church, fn) as Promise<T>;
const allowance = { approved: true, paused: false, remaining: 1000 };
const status = mock.method(ChurchEmailLimiter, "status", async () => allowance);
// The approval and daily allowance live in the shared directory and have tests of their own.
mock.method(ChurchEmailLimiter as unknown as { check: () => Promise<unknown> }, "check", async () => allowance);
const email = mock.method(TransactionalEmailHelper, "sendTransactional", async (..._args: unknown[]): Promise<void> => undefined);
const recipients = (n: number, field: "email" | "phone" = "email") => Array.from({ length: n }, (_x, i) => ({ personId: "PERSON" + String(i).padStart(5, "0"), address: field === "email" ? `p${i}@example.com` : `+1555000${1000 + i}` }));
const skipped = { totalMembers: 0, noAddressCount: 0, optedOutCount: 0 };
const queueEmail = (n: number, extra: Row = {}) => GroupSendHelper.queueEmail(new Repos(), { churchId: church, subject: "Hi {{firstName}}", html: "<p>News</p>", recipients: recipients(n), skipped, sendKey: KEY, ...extra });
const queueText = (n: number, message = "Practice at 7") => GroupSendHelper.queueText(new Repos(), { churchId: church, message, recipients: recipients(n, "phone"), optedOut: [], skipped, sendKey: KEY });
const sentTo = () => email.mock.calls.map((c) => c.arguments[1]);
const texted = () => provider.sendBulk.mock.calls.flatMap((c) => c.arguments[1] as string[]);
const job = () => db("messaging").selectFrom("scheduledNotifications").selectAll().executeTakeFirst();
const ageClaim = () => db("messaging").updateTable("scheduledNotifications").set({ claimedAt: "2020-01-01 00:00:00" }).execute();
const progress = async () => GroupSendHelper.progress(new Repos(), church, (await job()).id as string);

// Moves the clock past the request's share once n messages have gone out.
function slowAfter(n: number, fn: { mock: { callCount(): number } }) {
  const real = Date.now.bind(Date);
  return mock.method(Date, "now", () => real() + (fn.mock.callCount() >= n ? 15000 : 0));
}

before(async () => {
  const file = join(home, "shared.sqlite");
  const shared = new DatabaseSync(file);
  const layout = upgrade(shared);
  shared.close();
  const service = directory(file);
  installLocalDirectory((input: unknown) => service.execute(input));
  registerLocalWorker(async (input) => {
    try {
      return await execute(input);
    } catch (e) {
      return { ok: false, church: input.church, code: [1555, 2067].includes((e as { errcode?: number }).errcode) ? "ER_DUP_ENTRY" : "SQLITE_ERROR" };
    }
  }, { sqliteDirectory: true, layout });
  Environment.jwtSecret = "x".repeat(32);
  Environment.messagingApi = "https://api.test/messaging";
});

after(() => {
  rmSync(home, { recursive: true, force: true });
  // The store keeps its maintenance timers and connections open.
  setImmediate(() => process.exit());
});

beforeEach(async () => {
  email.mock.resetCalls();
  email.mock.mockImplementation(async () => undefined);
  status.mock.mockImplementation(async () => allowance);
  provider.sendBulk = mock.fn(async (_c: unknown, to: string[]) => to.map(() => ({ success: true })));
  church = randomUUID().replaceAll("-", "").slice(0, 11);
  await demoStore().provision(church);
  const shared = new DatabaseSync(join(home, "shared.sqlite"));
  shared.prepare("INSERT INTO demoChurchStorage(churchId,engine) VALUES(?,'sqlite2')").run(church);
  shared.close();
  await inChurch(() => db("membership").insertInto("people").values(recipients(3).map((r, i) => ({ id: r.personId, churchId: church, firstName: "Person" + i, email: r.address, removed: 0 }))).execute());
});

describe("group email", () => {
  it("finishes a small send in the request, with each person's own fields", () => inChurch(async () => {
    const result = await queueEmail(3);
    assert.deepEqual({ finished: result.finished, sent: result.successCount, pending: result.pendingCount }, { finished: true, sent: 3, pending: 0 });
    assert.deepEqual(email.mock.calls.map((c) => c.arguments[4]).sort(), ["Hi Person0", "Hi Person1", "Hi Person2"]);
    assert.doesNotMatch(String((await job()).message), /News/);
  }));

  it("leaves the rest of a large send to the timer and reaches everyone once", () => inChurch(async () => {
    const clock = slowAfter(5, email);
    const first = await queueEmail(23);
    clock.mock.restore();
    assert.deepEqual({ finished: first.finished, sent: first.successCount, pending: first.pendingCount }, { finished: false, sent: 5, pending: 18 });
    await GroupSendHelper.processDue(new Repos());
    assert.deepEqual([...sentTo()].sort(), recipients(23).map((r) => r.address).sort());
    const done = await progress();
    assert.deepEqual({ finished: done.finished, sent: done.successCount, total: done.recipientCount }, { finished: true, sent: 23, total: 23 });
  }));

  it("answers a repeated request with the first send", () => inChurch(async () => {
    const first = await queueEmail(3);
    const again = await queueEmail(3);
    assert.equal(again.jobId, first.jobId);
    assert.equal(email.mock.callCount(), 3);
  }));

  it("never sends twice to a person whose attempt was cut off", () => inChurch(async () => {
    const settle = mock.method(ChurchEmailLimiter, "settle", async () => { throw new Error("worker died"); });
    await queueEmail(8);
    settle.mock.restore();
    assert.equal(email.mock.callCount(), 1);
    await GroupSendHelper.processDue(new Repos());
    assert.equal(email.mock.callCount(), 1, "the claim is still held");
    await ageClaim();
    await GroupSendHelper.processDue(new Repos());
    assert.equal(new Set(sentTo()).size, email.mock.callCount());
    const done = await progress();
    assert.deepEqual({ finished: done.finished, sent: done.successCount, failed: done.failCount }, { finished: true, sent: 3, failed: 5 });
  }));

  it("lets only one of two workers run a job", () => inChurch(async () => {
    const clock = slowAfter(5, email);
    await queueEmail(20);
    clock.mock.restore();
    await Promise.all([GroupSendHelper.processDue(new Repos()), GroupSendHelper.processDue(new Repos())]);
    assert.equal(email.mock.callCount(), 20);
  }));

  it("records a refused address as failed and carries on", () => inChurch(async () => {
    email.mock.mockImplementationOnce(async () => { throw new Error("Bad address"); });
    const result = await queueEmail(3);
    assert.deepEqual({ sent: result.successCount, failed: result.failCount }, { sent: 2, failed: 1 });
  }));

  it("stops when the church is paused part-way", () => inChurch(async () => {
    const clock = slowAfter(5, email);
    await queueEmail(12);
    clock.mock.restore();
    status.mock.mockImplementation(async () => ({ approved: true, paused: true, remaining: 0 }));
    await GroupSendHelper.processDue(new Repos());
    assert.equal(email.mock.callCount(), 5);
    assert.equal((await progress()).failCount, 7);
  }));

  it("sends the sender one copy, after the last person", () => inChurch(async () => {
    const clock = slowAfter(5, email);
    await queueEmail(8, { copyTo: { email: "pastor@example.com", firstName: "Pat" } });
    clock.mock.restore();
    assert.ok(!sentTo().includes("pastor@example.com"));
    await GroupSendHelper.processDue(new Repos());
    assert.equal(sentTo().filter((a) => a === "pastor@example.com").length, 1);
    assert.equal((await progress()).copySent, true);
  }));

  it("keeps the message left aligned and dark inside the centered, pale church layout", () => inChurch(async () => {
    await queueEmail(1, { html: "<p>Hi {{firstName}}</p>", copyTo: { email: "pastor@example.com", firstName: "Pat" } });
    const [received, copy] = email.mock.calls.map((c) => String(c.arguments[5]));
    assert.match(received, /^<div style="text-align:left;color:#222222;"><p>Hi Person0<\/p><\/div><p [^>]*>.*Unsubscribe/);
    assert.equal(copy, '<div style="text-align:left;color:#222222;"><p>Hi Pat</p></div>');
  }));

  it("sends nothing when the allowance does not cover it, and lets the same press be tried later", () => inChurch(async () => {
    const reserve = mock.method(ChurchEmailLimiter, "reserve", async (): Promise<string[] | null> => null);
    assert.equal(await queueEmail(3), null);
    reserve.mock.restore();
    assert.equal(await job(), undefined);
    assert.equal((await queueEmail(3)).successCount, 3);
  }));
});

describe("group texts", () => {
  it("takes back a WhatsApp message that Meta accepted but could not deliver", () => inChurch(async () => {
    provider.sendBulk = mock.fn(async (_c: unknown, to: string[]) => to.map((_t, i) => ({ success: true, providerMessageId: "wamid." + i })));
    const first = await queueText(3);
    assert.equal(first.successCount, 3);
    assert.equal(await WhatsAppHelper.recordFailures(new Repos(), church, [{ messageId: "wamid.1", error: "131026: Unable to deliver message." }], 0), 1);
    const after = await progress();
    assert.deepEqual({ sent: after.successCount, failed: after.failCount }, { sent: 2, failed: 1 });
    const text = await db("messaging").selectFrom("sentTexts").selectAll().executeTakeFirst();
    assert.deepEqual({ sent: text.successCount, failed: text.failCount, total: text.recipientCount }, { sent: 2, failed: 1, total: 3 });
  }));

  it("sends a large text in batches, each number once, and keeps the sent text's totals", () => inChurch(async () => {
    const clock = slowAfter(1, provider.sendBulk);
    const first = await queueText(250);
    clock.mock.restore();
    assert.deepEqual({ finished: first.finished, sent: first.successCount, pending: first.pendingCount }, { finished: false, sent: 100, pending: 150 });
    await GroupSendHelper.processDue(new Repos());
    assert.equal(texted().length, 250);
    assert.equal(new Set(texted()).size, 250);
    const row = await db("messaging").selectFrom("sentTexts").selectAll().executeTakeFirst();
    assert.deepEqual([row.recipientCount, row.successCount, row.failCount], [250, 250, 0]);
  }));

  it("stops asking once the account is out of credit", () => inChurch(async () => {
    provider.sendBulk = mock.fn(async (_c: unknown, to: string[]) => to.map(() => ({ success: false, error: "insufficient_credits" })));
    const result = await queueText(250);
    assert.equal(provider.sendBulk.mock.callCount(), 1);
    assert.equal(result.failCount, 250);
    assert.equal(await GroupSendHelper.outOfCredits(new Repos(), church, result.jobId), true);
  }));

  it("records people who had already opted out and still texts everyone else once", () => inChurch(async () => {
    const [stopped, ...eligible] = recipients(3, "phone");
    const result = await GroupSendHelper.queueText(new Repos(), { churchId: church, message: "Practice at 7", recipients: eligible, optedOut: [stopped], skipped, sendKey: KEY });
    assert.deepEqual(texted().sort(), eligible.map((r) => r.address));
    assert.deepEqual({ finished: result.finished, sent: result.successCount, optedOut: result.optedOutCount }, { finished: true, sent: 2, optedOut: 1 });
    const row = await db("messaging").selectFrom("deliveryLogs").selectAll().where("personId", "=", stopped.personId).executeTakeFirst();
    assert.deepEqual([row.success, row.errorMessage], [false, "Opted out of text messages"]);
  }));

  it("skips someone who replied STOP while the send was waiting", () => inChurch(async () => {
    await db("membership").updateTable("people").set({ smsOptedOut: 1 }).where("id", "=", "PERSON00001").execute();
    const result = await queueText(3);
    assert.deepEqual(texted().sort(), ["+15550001000", "+15550001002"]);
    assert.equal(result.optedOutCount, 1);
  }));
});

describe("unsubscribe link", () => {
  const answer = () => {
    const seen = { status: 0, html: "" };
    const res = { status(code: number) { seen.status = code; return res; }, send(html: string) { seen.html = html; return res; } };
    return { seen, res: res as unknown as express.Response };
  };
  const request = (personId: string, token: string, query: Row = {}) => ({ params: { churchId: church, personId, token }, query }) as unknown as Parameters<InstanceType<typeof UnsubscribeController>["apply"]>[0];
  const optedOut = () => inChurch(() => GroupEmailOptOutHelper.loadOptedOut(new Repos(), church));

  it("changes nothing when it is only opened, and opts out everyone on that address when confirmed", async () => {
    await inChurch(() => db("membership").updateTable("people").set({ email: "P0@example.com" }).where("id", "=", "PERSON00001").execute());
    const token = GroupEmailOptOutHelper.token(church, "PERSON00000");
    const opened = answer();
    await new UnsubscribeController().confirm(request("PERSON00000", token), opened.res);
    assert.equal(opened.seen.status, 200);
    assert.equal((await optedOut()).size, 0);

    const applied = answer();
    await new UnsubscribeController().apply(request("PERSON00000", token), applied.res);
    assert.equal(applied.seen.status, 200);
    assert.deepEqual([...(await optedOut())].sort(), ["PERSON00000", "PERSON00001"]);
    const result = await inChurch(() => queueEmail(3));
    assert.deepEqual(sentTo(), ["p2@example.com"]);
    assert.equal(result.optedOutCount, 2);

    await new UnsubscribeController().apply(request("PERSON00000", token, { action: "subscribe" }), answer().res);
    assert.equal((await optedOut()).size, 0);
  });

  it("refuses a link made for someone else", async () => {
    const { seen, res } = answer();
    await new UnsubscribeController().apply(request("PERSON00001", GroupEmailOptOutHelper.token(church, "PERSON00000")), res);
    assert.equal(seen.status, 400);
    assert.equal((await optedOut()).size, 0);
  });
});
