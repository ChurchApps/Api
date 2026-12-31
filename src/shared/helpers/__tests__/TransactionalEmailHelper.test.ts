import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
const sendTemplatedEmailMock = mock.fn(async (..._args: unknown[]) => undefined);
mock.module("@churchapps/apihelper", { exports: { EmailHelper: { sendTemplatedEmail: sendTemplatedEmailMock } } });
mock.module("../Environment.js", { exports: { Environment: { supportEmail: "support@churchapps.org" } } });

const { TransactionalEmailHelper } = await import("../TransactionalEmailHelper.js");

describe("TransactionalEmailHelper.sendTransactional", () => {
  beforeEach(() => {
    sendTemplatedEmailMock.mock.resetCalls();
  });

  it("passes through to EmailHelper.sendTemplatedEmail with the same argument shape", async () => {
    await TransactionalEmailHelper.sendTransactional("from@x.com", "to@x.com", "B1", "https://b1.church", "Subject", "<p>Body</p>", "ChurchEmailTemplate.html", "reply@x.com");
    assertCalledWith(sendTemplatedEmailMock, "from@x.com", "to@x.com", "B1", "https://b1.church", "Subject", "<p>Body</p>", "ChurchEmailTemplate.html", "reply@x.com", undefined);
  });

  it("passes an optional logo URL through", async () => {
    await TransactionalEmailHelper.sendTransactional("from@x.com", "to@x.com", "Grace", "https://grace.b1.church", "Subject", "<p>Body</p>", "ChurchEmailTemplate.html", undefined, "https://x.com/logo.png");
    assertCalledWith(sendTemplatedEmailMock, "from@x.com", "to@x.com", "Grace", "https://grace.b1.church", "Subject", "<p>Body</p>", "ChurchEmailTemplate.html", undefined, "https://x.com/logo.png");
  });

  it("passes template/replyTo through as undefined when omitted", async () => {
    await TransactionalEmailHelper.sendTransactional("from@x.com", "to@x.com", "B1", "https://b1.church", "Subject", "<p>Body</p>");
    assertCalledWith(sendTemplatedEmailMock, "from@x.com", "to@x.com", "B1", "https://b1.church", "Subject", "<p>Body</p>", undefined, undefined, undefined);
  });
});

describe("TransactionalEmailHelper.fromAddress", () => {
  it("puts the church name in front of the support address", () => {
    assert.equal(TransactionalEmailHelper.fromAddress("Grace Church"), '"Grace Church" <support@churchapps.org>');
  });

  it("strips quotes, backslashes and line breaks so the name cannot break the header", () => {
    assert.equal(TransactionalEmailHelper.fromAddress('  The "Grace"\\ Church\r\nBcc: x@evil.test '), '"The Grace Church Bcc: x@evil.test" <support@churchapps.org>');
  });

  it("encodes non-ASCII names as RFC 2047 UTF-8", () => {
    const from = TransactionalEmailHelper.fromAddress("Iglesia Niño");
    const match = from.match(/^"=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=" <support@churchapps\.org>$/);
    assert.notEqual(match, null);
    assert.equal(Buffer.from(match![1], "base64").toString("utf8"), "Iglesia Niño");
  });

  it("caps long names at 64 characters", () => {
    const from = TransactionalEmailHelper.fromAddress("A".repeat(100));
    assert.equal(from, `"${"A".repeat(64)}" <support@churchapps.org>`);
  });

  it("returns the bare address when there is no usable name", () => {
    assert.equal(TransactionalEmailHelper.fromAddress(), "support@churchapps.org");
    assert.equal(TransactionalEmailHelper.fromAddress(null), "support@churchapps.org");
    assert.equal(TransactionalEmailHelper.fromAddress("  \r\n\"\" "), "support@churchapps.org");
  });

  it("uses an explicit address when given", () => {
    assert.equal(TransactionalEmailHelper.fromAddress("Grace Church", "noreply@example.org"), '"Grace Church" <noreply@example.org>');
  });
});

describe("TransactionalEmailHelper.logoUrl", () => {
  it("keeps an https logo and drops anything else", () => {
    assert.equal(TransactionalEmailHelper.logoUrl("https://cdn.x.org/logo.png"), "https://cdn.x.org/logo.png");
    assert.equal(TransactionalEmailHelper.logoUrl("http://cdn.x.org/logo.png"), undefined);
    assert.equal(TransactionalEmailHelper.logoUrl(""), undefined);
    assert.equal(TransactionalEmailHelper.logoUrl(null), undefined);
  });
});

describe("TransactionalEmailHelper.replyAddress", () => {
  it("keeps a single email address, trimmed", () => {
    assert.equal(TransactionalEmailHelper.replyAddress(" office@grace.example "), "office@grace.example");
    assert.equal(TransactionalEmailHelper.replyAddress("first.o'last+help@mail.grace-church.org"), "first.o'last+help@mail.grace-church.org");
  });

  for (const stored of [
    "https://grace.example/contact", "grace.example/contact", "https://grace.example/@office", "mailto:office@grace.example", "a@x.org, b@x.org", "a@x.org;b@x.org", "Office <office@x.org>", "a@x.org\r\nBcc: b@x.org", "office@grace", "office@.org", "a..b@x.org", "niño@x.org", "", null, undefined
  ]) {
    it(`drops ${JSON.stringify(stored)}`, () => assert.equal(TransactionalEmailHelper.replyAddress(stored), undefined));
  }
});
