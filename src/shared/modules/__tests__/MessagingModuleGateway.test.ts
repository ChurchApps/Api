import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";

type EmailOptions = { emailByPerson: Record<string, { subject: string; html: string }> };
const createNotificationsMock = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
mock.module("../../../modules/messaging/helpers/NotificationHelper.js", { exports: { NotificationHelper: { createNotifications: (...args: unknown[]) => createNotificationsMock(...args) } } });

let loadByIdMock = mock.fn(async (): Promise<unknown> => undefined);
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ emailTemplate: { loadById: (...args: []) => loadByIdMock(...args) } })) } } });

const remainingMock = mock.fn(async (..._args: unknown[]): Promise<unknown> => 150);
mock.module("../../helpers/ChurchEmailLimiter.js", { exports: { ChurchEmailLimiter: { remaining: (...args: unknown[]) => remainingMock(...args) } } });

const { getMessagingModuleGateway } = await import("../MessagingModuleGateway.js");

describe("MessagingModuleGateway.sendTemplatedEmail", () => {
  beforeEach(() => {
    createNotificationsMock.mock.resetCalls();
    // mockReset: no calls, no implementation (returns undefined).
    loadByIdMock = mock.fn(async (): Promise<unknown> => undefined);
    remainingMock.mock.mockImplementation(async () => 150);
  });

  // #1338: an unapproved church's email is dropped downstream, so the card must not record "Email sent".
  it("returns false without notifying when the church has no email allowance (not approved)", async () => {
    loadByIdMock.mock.mockImplementation(async () => ({ subject: "Hi", htmlContent: "<p>Hi</p>" }));
    remainingMock.mock.mockImplementation(async () => 0);
    const result = await getMessagingModuleGateway().sendTemplatedEmail("c1", "p1", "t1", { email: "pat@example.com" }, "Church");
    assert.equal(result, false);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("returns false without notifying when the recipient has no email", async () => {
    const result = await getMessagingModuleGateway().sendTemplatedEmail("c1", "p1", "t1", { email: "" }, "Church");
    assert.equal(result, false);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("returns false without notifying when the template is missing", async () => {
    loadByIdMock.mock.mockImplementation(async () => null);
    const result = await getMessagingModuleGateway().sendTemplatedEmail("c1", "p1", "missing", { email: "a@b.com" }, "Church");
    assert.equal(result, false);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("renders merge fields and routes the rendered email through NotificationHelper.createNotifications", async () => {
    loadByIdMock.mock.mockImplementation(async () => ({ subject: "Hi {{firstName}}", htmlContent: "<p>Welcome {{firstName}} to {{churchName}}</p>" }));

    const result = await getMessagingModuleGateway().sendTemplatedEmail(
      "c1",
      "p1",
      "t1",
      { email: "pat@example.com", firstName: "Pat", displayName: "Pat Person" },
      "Grace Church"
    );

    assert.equal(result, true);
    assert.equal(createNotificationsMock.mock.callCount(), 1);
    const [
      personIds,
      churchId,
      contentType,
      contentId,
      message,
      link,
      triggeredBy,
      options
    ] = createNotificationsMock.mock.calls[0].arguments as [unknown, unknown, unknown, unknown, unknown, unknown, unknown, EmailOptions];
    assert.deepEqual(personIds, ["p1"]);
    assert.equal(churchId, "c1");
    assert.equal(contentType, "email");
    assert.equal(contentId, "t1");
    assert.equal(message, "Hi Pat");
    assert.equal(link, undefined);
    assert.equal(triggeredBy, undefined);
    assertObjectContains(options, { category: "announcements", deliveryStartLevel: 2, emailImmediate: true });
    assert.deepEqual(options.emailByPerson.p1, { subject: "Hi Pat", html: "<p>Welcome Pat to Grace Church</p>" });
  });

  it("escapes person, church and gift merge fields in the HTML body but not in the subject", async () => {
    loadByIdMock.mock.mockImplementation(async () => ({ subject: "Hi {{firstName}} {{fund}}", htmlContent: "<p>{{firstName}} {{lastName}} {{churchName}} {{fund}}</p>{{receipt}}" }));
    await getMessagingModuleGateway().sendTemplatedEmail("c1", "p1", "t1", { email: "pat@example.com", firstName: "<a href=\"x\">Pat</a>", lastName: "O'Brien & Co" }, "A<B", undefined, { fund: "<i>Missions</i>", receipt: "<table>r</table>" });
    const options = createNotificationsMock.mock.calls[0].arguments[7] as EmailOptions;
    assert.equal(options.emailByPerson.p1.html, "<p>&lt;a href=&quot;x&quot;&gt;Pat&lt;/a&gt; O&#39;Brien &amp; Co A&lt;B &lt;i&gt;Missions&lt;/i&gt;</p><table>r</table>");
    assert.equal(options.emailByPerson.p1.subject, "Hi <a href=\"x\">Pat</a> <i>Missions</i>");
  });

  // #1259: contentId is the email template id, so a "task" row sent the bell click to a missing task.
  it("does not label the template notification as a task", async () => {
    loadByIdMock.mock.mockImplementation(async () => ({ subject: "Thanks", htmlContent: "<p>Body</p>" }));

    await getMessagingModuleGateway().sendTemplatedEmail("c1", "p1", "TPL1", { email: "pat@example.com" }, "Grace Church");

    assert.notEqual(createNotificationsMock.mock.calls[0].arguments[2], "task");
  });

  it("uses subjectOverride instead of the template's saved subject when provided", async () => {
    loadByIdMock.mock.mockImplementation(async () => ({ subject: "Default subject", htmlContent: "<p>Body</p>" }));

    await getMessagingModuleGateway().sendTemplatedEmail("c1", "p1", "t1", { email: "pat@example.com" }, "Grace Church", "Custom subject");

    const options = createNotificationsMock.mock.calls[0].arguments[7] as EmailOptions;
    assert.equal(options.emailByPerson.p1.subject, "Custom subject");
  });
});
