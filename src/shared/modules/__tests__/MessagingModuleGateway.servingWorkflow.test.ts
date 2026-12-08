import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
const email = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const repos = {
  notificationPreference: { loadByPersonId: mock.fn(async (): Promise<unknown> => undefined) },
  notificationPreferenceOverride: { loadForPerson: mock.fn(async (): Promise<unknown[]> => []) }
};
mock.module("../../../modules/messaging/helpers/NotificationHelper.js", { exports: { NotificationHelper: { sendWorkflowEmail: (...args: unknown[]) => email(...args) } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => repos } } });
const { getMessagingModuleGateway } = await import("../MessagingModuleGateway.js");
const gateway = getMessagingModuleGateway();
const person = { email: "volunteer@example.test", mobilePhone: "+15555550123" };
const message = { subject: "Serving request", html: "<p>Confirm request</p>", text: "Confirm request" };
const send = (channel: "email" | "sms", p: { email?: string; mobilePhone?: string; smsOptedOut?: boolean } = person) => gateway.sendServingWorkflowMessage("c1", "p1", "card1", channel, p, message, "Sample Church");
type SendPersonText = typeof gateway.sendPersonText;
let text: ReturnType<typeof mock.fn<SendPersonText>>;
beforeEach(() => {
  // jest.clearAllMocks()
  for (const fn of [email, repos.notificationPreference.loadByPersonId, repos.notificationPreferenceOverride.loadForPerson]) fn.mock.resetCalls();
  repos.notificationPreference.loadByPersonId.mock.mockImplementation(async () => ({ allowSms: true }));
  repos.notificationPreferenceOverride.loadForPerson.mock.mockImplementation(async () => []);
  email.mock.mockImplementation(async () => "sent");
  text = mock.method(gateway, "sendPersonText", async () => ({ ok: true }));
});
afterEach(() => text.mock.restore());
for (const pref of [undefined, { allowSms: false }, { allowSms: true, masterMute: true }]) {
  it(`requires explicit SMS opt-in and honors master mute (${JSON.stringify(pref)})`, async () => {
    repos.notificationPreference.loadByPersonId.mock.mockImplementation(async () => pref);
    assert.ok((await send("sms")).includes("skipped")); assert.equal(text.mock.callCount(), 0);
  });
}
it("honors serving-category SMS opt-out", async () => {
  repos.notificationPreferenceOverride.loadForPerson.mock.mockImplementation(async () => [{ categoryKey: "serving_schedule", channel: "sms", optedIn: false }]);
  assert.ok((await send("sms")).includes("category_opt_out")); assert.equal(text.mock.callCount(), 0);
});
it("honors person opt-out and missing phones", async () => {
  assert.ok((await send("sms", { ...person, smsOptedOut: true })).includes("skipped"));
  assert.ok((await send("sms", { ...person, mobilePhone: "" })).includes("skipped")); assert.equal(text.mock.callCount(), 0);
});
it("reports missing providers without falling back to another channel", async () => {
  text.mock.mockImplementation(async () => ({ ok: false, reason: "no_provider" }));
  assert.equal(await send("sms"), "blocked (no_provider)"); assert.equal(email.mock.callCount(), 0);
});
it("honors email preferences before reserving church allowance", async () => {
  repos.notificationPreference.loadByPersonId.mock.mockImplementation(async () => ({ emailFrequency: "never" }));
  assert.ok((await send("email")).includes("skipped")); assert.equal(email.mock.callCount(), 0);
});
it("delegates the email attempt to the notification funnel without creating a queued escalation", async () => {
  assert.equal(await send("email"), "sent");
  assertCalledWith(email, "c1", "p1", "card1", person.email, message.subject, message.html);
});
