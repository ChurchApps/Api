import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { WhatsAppHelper } from "../WhatsAppHelper.js";
import type { DeliveryLog, SentText } from "../../models/index.js";

const webhook = (value: unknown) => ({ object: "whatsapp_business_account", entry: [{ id: "WABA1", changes: [{ field: "messages", value }] }] });
const failure = { messageId: "wamid.1", error: "131026: Unable to deliver message." };

function fakeRepos(rows: (Partial<DeliveryLog> | null)[]) {
  const failByMessageId = mock.fn(async (_c: string, _id: string, _e: string) => (rows.length ? rows.shift() : null) as DeliveryLog | null);
  const countOutcomes = mock.fn(async () => ({ sent: 3, waiting: 0, optedOut: 1, failed: 2 }));
  const save = mock.fn(async (m: SentText) => m);
  const repos = { deliveryLog: { failByMessageId, countOutcomes }, sentText: { save } } as unknown as Parameters<typeof WhatsAppHelper.recordFailures>[0];
  return { repos, failByMessageId, save };
}

describe("WhatsAppHelper", () => {
  it("reads every reply and failure in one post", () => {
    const body = webhook({
      messages: [{ from: "2348031234567", type: "text", text: { body: "STOP" } }, { from: "254712000000", type: "button", button: { text: "Start" } }, { type: "text", text: { body: "STOP" } }],
      statuses: [{ id: "wamid.0", status: "delivered" }, { id: "wamid.1", status: "failed", errors: [{ code: 131026, title: "Message undeliverable", error_data: { details: "Unable to deliver message." } }] }]
    });
    assert.equal(WhatsAppHelper.isWebhook(body), true);
    assert.deepEqual(WhatsAppHelper.parse(body), { replies: [{ from: "+2348031234567", text: "STOP" }, { from: "+254712000000", text: "Start" }], failures: [failure] });
  });

  it("leaves other providers' posts and odd bodies alone", () => {
    assert.equal(WhatsAppHelper.isWebhook({ From: "+15550101000", Body: "STOP" }), false);
    assert.equal(WhatsAppHelper.isWebhook(undefined), false);
    assert.deepEqual(WhatsAppHelper.parse({ object: "whatsapp_business_account" }), { replies: [], failures: [] });
  });

  it("keeps only WhatsApp ids and errors on the log row", () => {
    assert.equal(WhatsAppHelper.note({ success: true, providerMessageId: "wamid.1" }), "wamid.1");
    assert.equal(WhatsAppHelper.note({ success: true, providerMessageId: "SM1" }), undefined);
    // Some SMS services answer with a number, which passes straight through the provider.
    assert.equal(WhatsAppHelper.note({ success: true, providerMessageId: 12345 as unknown as string }), undefined);
    assert.equal(WhatsAppHelper.note({ success: false, error: "no" }), "no");
    assert.equal(WhatsAppHelper.note(undefined), undefined);
  });

  it("marks the row failed and recounts its send", async () => {
    const { repos, failByMessageId, save } = fakeRepos([{ contentType: "sentText", contentId: "S1" }]);
    assert.equal(await WhatsAppHelper.recordFailures(repos, "c1", [failure], 0), 1);
    assert.deepEqual(failByMessageId.mock.calls[0].arguments, ["c1", "wamid.1", failure.error]);
    assert.deepEqual(save.mock.calls[0].arguments[0], { id: "S1", churchId: "c1", recipientCount: 5, successCount: 3, failCount: 2 });
  });

  it("looks once more when Meta answers before the row is written, then gives up", async () => {
    const late = fakeRepos([null, { contentType: "sentText", contentId: "S1" }]);
    assert.equal(await WhatsAppHelper.recordFailures(late.repos, "c1", [failure], 0), 1);
    const unknown = fakeRepos([]);
    assert.equal(await WhatsAppHelper.recordFailures(unknown.repos, "c1", [failure], 0), 0);
    assert.equal(unknown.failByMessageId.mock.callCount(), 2);
    assert.equal(unknown.save.mock.callCount(), 0);
  });
});
