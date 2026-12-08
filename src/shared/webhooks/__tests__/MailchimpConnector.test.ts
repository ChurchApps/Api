import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import crypto from "crypto";
import type { Webhook, WebhookDelivery } from "../../../modules/membership/models/index.js";

mock.module("@churchapps/apihelper", {
  exports: {
    EncryptionHelper: {
      encrypt: (v: string) => "enc:" + Buffer.from(v).toString("base64"),
      decrypt: (v: string) => (v.startsWith("enc:") ? Buffer.from(v.slice(4), "base64").toString() : "")
    }
  }
});

const { MailchimpConnector, MAILCHIMP_EVENTS } = await import("../MailchimpConnector.js");

const config = { apiKey: "abc123-us21", audienceId: "aud1" };
const webhook: Webhook = { connectorType: "mailchimp", connectorConfig: "enc:" + Buffer.from(JSON.stringify(config)).toString("base64") };
const BASE = "https://us21.api.mailchimp.com/3.0/lists/aud1";
const hashOf = (email: string) => crypto.createHash("md5").update(email.toLowerCase()).digest("hex");

type FetchInit = { method: string; body: string };
const mockFetch = (responses: Array<{ status: number; body?: string }>) => {
  const fn = mock.fn(async (_url: string, _init: FetchInit): Promise<unknown> => undefined);
  responses.forEach((r, i) => fn.mock.mockImplementationOnce(async () => ({ status: r.status, text: async () => r.body ?? "{}" }), i));
  global.fetch = fn as unknown as typeof fetch;
  return fn;
};
const emptyFetch = () => {
  const fn = mock.fn();
  global.fetch = fn as unknown as typeof fetch;
  return fn;
};

const delivery = (event: string, data: Record<string, unknown>): WebhookDelivery => ({ payload: JSON.stringify({ event, churchId: "c1", occurredAt: "2026-08-18T00:00:00.000Z", data }) });

describe("MailchimpConnector.dataCenter", () => {
  it("extracts the dc suffix", () => assert.equal(MailchimpConnector.dataCenter("xyz-us21"), "us21"));
  it("returns null without a suffix", () => assert.equal(MailchimpConnector.dataCenter("xyz"), null));
});

describe("MailchimpConnector.parseConfig", () => {
  it("round-trips the encrypted config", () => assert.deepEqual(MailchimpConnector.parseConfig(webhook), config));
  it("returns null for missing config", () => assert.equal(MailchimpConnector.parseConfig({}), null));
});

describe("MailchimpConnector.deliver", () => {
  it("upserts a subscriber on person.created with only safe merge fields", async () => {
    const fetch = mockFetch([{ status: 200 }]);
    const d = delivery("person.created", { name: { first: "Jane", last: "Doe" }, contactInfo: { email: "Jane@Example.com", mobilePhone: "555" } });
    const result = await MailchimpConnector.deliver(webhook, d);
    assert.equal(result.status, 200);
    const [url, init] = fetch.mock.calls[0].arguments;
    assert.equal(url, `${BASE}/members/${hashOf("jane@example.com")}`);
    assert.equal(init.method, "PUT");
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { email_address: "jane@example.com", status_if_new: "subscribed", merge_fields: { FNAME: "Jane", LNAME: "Doe", PHONE: "555" } });
  });

  it("reads flat row shapes too", async () => {
    const fetch = mockFetch([{ status: 200 }]);
    await MailchimpConnector.deliver(webhook, delivery("person.updated", { email: "a@b.co", firstName: "A", lastName: "B" }));
    const body = JSON.parse(fetch.mock.calls[0].arguments[1].body);
    assert.deepEqual(body.merge_fields, { FNAME: "A", LNAME: "B" });
  });

  it("skips a person with no email as success", async () => {
    const fetch = emptyFetch();
    const result = await MailchimpConnector.deliver(webhook, delivery("person.created", { name: { first: "X" } }));
    assert.equal(result.status, 200);
    assert.match(result.responseBody, /Skipped/);
    assert.equal(fetch.mock.callCount(), 0);
  });

  it("archives on person.destroyed and treats 404 as success", async () => {
    const fetch = mockFetch([{ status: 404 }]);
    const result = await MailchimpConnector.deliver(webhook, delivery("person.destroyed", { id: "p1", email: "gone@x.co" }));
    assert.equal(result.status, 200);
    assert.equal(fetch.mock.calls[0].arguments[0], `${BASE}/members/${hashOf("gone@x.co")}`);
    assert.equal(fetch.mock.calls[0].arguments[1].method, "DELETE");
  });

  it("upserts then tags on group.member.added", async () => {
    const fetch = mockFetch([{ status: 200 }, { status: 204, body: "" }]);
    const result = await MailchimpConnector.deliver(webhook, delivery("group.member.added", { groupId: "g1", personId: "p1", groupName: "Youth", personEmail: "kid@x.co" }));
    assert.equal(result.status, 204);
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(fetch.mock.calls[1].arguments[0], `${BASE}/members/${hashOf("kid@x.co")}/tags`);
    assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body), { tags: [{ name: "Youth", status: "active" }] });
  });

  it("does not tag when the upsert fails", async () => {
    const fetch = mockFetch([{ status: 400, body: "bad" }]);
    const result = await MailchimpConnector.deliver(webhook, delivery("group.member.added", { groupName: "Youth", personEmail: "kid@x.co" }));
    assert.equal(result.status, 400);
    assert.equal(fetch.mock.callCount(), 1);
  });

  it("untags on list.member.removed and treats 404 as success", async () => {
    const fetch = mockFetch([{ status: 404 }]);
    const result = await MailchimpConnector.deliver(webhook, delivery("list.member.removed", { listId: "l1", listName: "Newsletter", personEmail: "a@b.co" }));
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), { tags: [{ name: "Newsletter", status: "inactive" }] });
  });

  it("skips unmapped events as success", async () => {
    emptyFetch();
    const result = await MailchimpConnector.deliver(webhook, delivery("donation.created", { amount: 5 }));
    assert.equal(result.status, 200);
    assert.match(result.responseBody, /not mapped/);
  });

  it("fails without retryable side effects when unconfigured", async () => {
    const result = await MailchimpConnector.deliver({ connectorType: "mailchimp" }, delivery("person.created", { email: "a@b.co" }));
    assert.equal(result.status, 0);
  });
});

describe("MailchimpConnector.verify", () => {
  it("passes on 200", async () => {
    mockFetch([{ status: 200 }]);
    assert.equal(await MailchimpConnector.verify(config), null);
  });
  it("names the failure on 401 and 404", async () => {
    mockFetch([{ status: 401 }]);
    assert.match(await MailchimpConnector.verify(config), /API key/);
    mockFetch([{ status: 404 }]);
    assert.match(await MailchimpConnector.verify(config), /[Aa]udience/);
  });
  it("rejects a key without a dc suffix without calling out", async () => {
    const fetch = emptyFetch();
    assert.match(await MailchimpConnector.verify({ apiKey: "nope", audienceId: "a" }), /data center/);
    assert.equal(fetch.mock.callCount(), 0);
  });
});

describe("MAILCHIMP_EVENTS", () => {
  it("every supported event has a mapping in deliver", async () => {
    for (const event of MAILCHIMP_EVENTS) {
      mockFetch([{ status: 200 }, { status: 200 }]);
      const result = await MailchimpConnector.deliver(webhook, delivery(event, { email: "a@b.co", personEmail: "a@b.co", groupName: "G", listName: "L", name: { first: "A" } }));
      assert.doesNotMatch(result.responseBody, /not mapped/);
      assert.ok(result.status >= 200);
      assert.ok(result.status < 300);
    }
  });
});
