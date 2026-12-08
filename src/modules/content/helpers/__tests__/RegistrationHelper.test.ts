import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const sendTransactional = mock.fn();
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional, fromAddress: mock.fn(() => "from@test") } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://app.test" } } });

const { RegistrationHelper } = await import("../RegistrationHelper.js");

const lastBody = () => sendTransactional.mock.calls[sendTransactional.mock.calls.length - 1].arguments[5] as string;

describe("RegistrationHelper confirmation message", () => {
  beforeEach(() => sendTransactional.mock.resetCalls());

  it("adds the event's message as escaped plain text with its line breaks", async () => {
    const event = { title: "Camp", start: new Date("2026-12-01T15:00:00Z"), confirmationMessage: "Bring <b>boots</b> & \"snacks\"\nMeet at the north lot" };
    await RegistrationHelper.sendConfirmationEmail("a@test", "Grace", event, { status: "confirmed" }, []);
    const body = lastBody();
    assert.ok(body.includes("Bring &lt;b&gt;boots&lt;/b&gt; &amp; &quot;snacks&quot;<br>Meet at the north lot"));
    assert.ok(!body.includes("<b>boots</b>"));
  });

  it("leaves the message out when the event has none", async () => {
    await RegistrationHelper.sendConfirmationEmail("a@test", "Grace", { title: "Camp", confirmationMessage: "  " }, { status: "confirmed" }, []);
    assert.doesNotMatch(lastBody(), /<p>\s*<\/p>/);
  });

  it("holds the message back from a waitlisted registrant", async () => {
    await RegistrationHelper.sendConfirmationEmail("a@test", "Grace", { title: "Camp", confirmationMessage: "Zoom link: https://example.com/j/1" }, { status: "waitlisted" }, []);
    assert.ok(!lastBody().includes("Zoom link"));
  });
});

describe("RegistrationHelper balance reminder", () => {
  beforeEach(() => sendTransactional.mock.resetCalls());

  it("lists the total, paid and balance and links to My Registrations", async () => {
    await RegistrationHelper.sendBalanceReminderEmail("a@test", "Grace", { title: "Camp <2026>" }, { total: "$45.00", paid: "$20.00", balance: "$25.00" }, "https://grace.b1.church/mobile/registrations");
    const [, to, , , subject, body] = sendTransactional.mock.calls[0].arguments as string[];
    assert.equal(to, "a@test");
    assert.equal(subject, "Balance Due: Camp <2026>");
    assert.ok(body.includes("Camp &lt;2026&gt;"));
    assert.ok(body.includes("$45.00"));
    assert.ok(body.includes("$20.00"));
    assert.ok(body.includes("$25.00"));
    assert.ok(body.includes('href="https://grace.b1.church/mobile/registrations"'));
  });

  it("asks the registrant to contact the church when there is no pay link", async () => {
    await RegistrationHelper.sendBalanceReminderEmail("a@test", "Grace", { title: "Camp" }, { total: "$45.00", paid: "$0.00", balance: "$45.00" });
    assert.ok(lastBody().includes("contact the church office"));
  });

  it("sends nothing without an email", async () => {
    await RegistrationHelper.sendBalanceReminderEmail("", "Grace", { title: "Camp" }, { total: "$1.00", paid: "$0.00", balance: "$1.00" });
    assert.equal(sendTransactional.mock.callCount(), 0);
  });
});
