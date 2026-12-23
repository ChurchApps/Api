import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Donation } from "../../models/index.js";

// Environment is ESM-only (import.meta.url) and the email helper must not reach SES under test.
const sendTransactional = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
const getRepos = mock.fn(async (_name: string): Promise<unknown> => undefined);
mock.module("@churchapps/apihelper", { exports: { CurrencyHelper: { formatCurrencyWithLocale: (amount: number) => `$${amount.toFixed(2)}` } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { appEnv: "prod", supportEmail: "support@test" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional, fromAddress: (name?: string) => (name ? `"${name}" <support@test>` : "support@test") } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos } } });

const { DunningHelper } = await import("../DunningHelper.js");

const failedDonation = { id: "don1", churchId: "ch1", personId: "per1", amount: 25, currency: "usd", donationDate: new Date("2026-09-01") };

const makeGivingRepos = (byAge: Record<number, Donation[]> = {}) => ({
  eventLog: { loadByProviderId: mock.fn(async (..._args: unknown[]): Promise<unknown> => null), save: mock.fn(async (_log: { provider?: string; providerId?: string }) => ({})) },
  donation: { loadFailedByAge: mock.fn(async (days: number) => byAge[days] || []) }
});

const makeMembershipRepos = (person: { id: string; email?: string } | null = { id: "per1", email: "donor@test" }) => ({
  person: { load: mock.fn(async () => person) },
  church: { loadById: mock.fn(async () => ({ id: "ch1", name: "Grace Church", subDomain: "grace" })) }
});

describe("DunningHelper", () => {
  beforeEach(() => {
    // jest.clearAllMocks(): forget earlier calls, keep implementations.
    sendTransactional.mock.resetCalls();
    getRepos.mock.resetCalls();
    getRepos.mock.mockImplementation(async (name: string) => (name === "membership" ? makeMembershipRepos() : makeGivingRepos()));
  });

  describe("notify", () => {
    it("emails the donor and records the send so a rerun cannot double-send", async () => {
      const repos = makeGivingRepos();
      assert.equal(await DunningHelper.notify("ch1", failedDonation, 0, repos), true);

      assert.equal(sendTransactional.mock.callCount(), 1);
      const [from, to, appName, , subject, contents] = sendTransactional.mock.calls[0].arguments as string[];
      assert.deepEqual(from, '"Grace Church" <support@test>');
      assert.deepEqual(to, "donor@test");
      assert.deepEqual(appName, "Grace Church");
      assert.ok(subject.includes("Recurring Donation"));
      assert.ok(contents.includes("https://grace.b1.church/mobile/donate"));
      assert.ok(!contents.includes("/member/donate"));

      const logged = repos.eventLog.save.mock.calls[0].arguments[0];
      assert.deepEqual(logged.provider, "dunning");
      assert.deepEqual(logged.providerId, "don1:0");
    });

    it("tells a one-time donor the gift did not go through, without calling it recurring", async () => {
      assert.equal(await DunningHelper.notify("ch1", { ...failedDonation, transactionId: "pi_1" }, 0, makeGivingRepos()), true);
      const [, , , , subject, contents] = sendTransactional.mock.calls[0].arguments as string[];
      assert.equal(subject, "Your Donation Could Not Be Processed");
      assert.ok(contents.includes("$25.00"));
      assert.ok(!/recurring/i.test(contents));
    });

    it("skips a day that was already sent", async () => {
      const repos = makeGivingRepos();
      repos.eventLog.loadByProviderId.mock.mockImplementation(async () => ({ id: "log1", providerId: "don1:3" }));

      assert.equal(await DunningHelper.notify("ch1", failedDonation, 3, repos), false);
      assert.equal(sendTransactional.mock.callCount(), 0);
    });

    it("skips donors with no email and anonymous gifts", async () => {
      getRepos.mock.mockImplementation(async (name: string) => (name === "membership" ? makeMembershipRepos({ id: "per1", email: null }) : makeGivingRepos()));
      assert.equal(await DunningHelper.notify("ch1", failedDonation, 0, makeGivingRepos()), false);
      assert.equal(await DunningHelper.notify("ch1", { ...failedDonation, personId: undefined }, 0, makeGivingRepos()), false);
      assert.equal(sendTransactional.mock.callCount(), 0);
    });
  });

  describe("notifyCanceled", () => {
    it("emails the donor once when Stripe cancels after failed retries", async () => {
      const repos = makeGivingRepos();
      const sub = { id: "sub_1", churchId: "ch1", personId: "per1" };
      assert.equal(await DunningHelper.notifyCanceled("ch1", sub, repos), true);

      const [, to, , , subject, contents] = sendTransactional.mock.calls[0].arguments as string[];
      assert.deepEqual(to, "donor@test");
      assert.ok(subject.includes("Canceled"));
      assert.ok(contents.includes("https://grace.b1.church/mobile/donate"));
      assert.deepEqual(repos.eventLog.save.mock.calls[0].arguments[0].providerId, "sub_1:canceled");

      repos.eventLog.loadByProviderId.mock.mockImplementation(async () => ({ id: "log1" }));
      assert.equal(await DunningHelper.notifyCanceled("ch1", sub, repos), false);
      assert.equal(await DunningHelper.notifyCanceled("ch1", { id: "sub_2" }, makeGivingRepos()), false);
      assert.equal(sendTransactional.mock.callCount(), 1);
    });
  });

  describe("run", () => {
    it("selects donations that are 3 and 7 days old and emails each once", async () => {
      const givingRepos = makeGivingRepos({ 3: [failedDonation], 7: [{ ...failedDonation, id: "don2" }] });
      getRepos.mock.mockImplementation(async (name: string) => (name === "membership" ? makeMembershipRepos() : givingRepos));

      const result = await DunningHelper.run();

      assert.deepEqual(givingRepos.donation.loadFailedByAge.mock.calls.map((c) => c.arguments[0]), [3, 7]);
      assert.deepEqual(result, { sent: 2 });
      assert.equal(sendTransactional.mock.callCount(), 2);
      assert.deepEqual(givingRepos.eventLog.save.mock.calls.map((c) => c.arguments[0].providerId), ["don1:3", "don2:7"]);
    });

    it("does not remind one-time donors, who have no schedule to rescue", async () => {
      getRepos.mock.mockImplementation(async (name: string) => (name === "membership" ? makeMembershipRepos() : makeGivingRepos({ 3: [{ ...failedDonation, transactionId: "pi_1" }] })));
      assert.deepEqual(await DunningHelper.run(), { sent: 0 });
    });

    it("keeps going when one donor's email throws", async () => {
      const givingRepos = makeGivingRepos({ 3: [failedDonation, { ...failedDonation, id: "don2" }], 7: [] });
      getRepos.mock.mockImplementation(async (name: string) => (name === "membership" ? makeMembershipRepos() : givingRepos));
      sendTransactional.mock.mockImplementationOnce(async () => { throw new Error("SES down"); });
      mock.method(console, "error", () => {});

      assert.deepEqual(await DunningHelper.run(), { sent: 1 });
    });
  });

  describe("church name in the email body", () => {
    const markupChurch = { id: "ch1", name: "<a href=\"https://x.test\">Grace</a>", subDomain: "grace" };
    beforeEach(() => {
      getRepos.mock.mockImplementation(async (name: string) => (name === "membership"
        ? { ...makeMembershipRepos(), church: { loadById: mock.fn(async () => markupChurch) } }
        : makeGivingRepos()));
    });

    it("is escaped in the failed-payment email", async () => {
      await DunningHelper.notify("ch1", failedDonation, 0, makeGivingRepos());
      const contents = sendTransactional.mock.calls[0].arguments[5] as string;
      assert.ok(!contents.includes("<a href=\"https://x.test\">"));
      assert.ok(contents.includes("&lt;a href=&quot;https://x.test&quot;&gt;Grace&lt;/a&gt;"));
    });

    it("is escaped in the cancellation email", async () => {
      await DunningHelper.notifyCanceled("ch1", { id: "sub1", personId: "per1" }, makeGivingRepos());
      const contents = sendTransactional.mock.calls[0].arguments[5] as string;
      assert.ok(!contents.includes("<a href=\"https://x.test\">"));
      assert.ok(contents.includes("&lt;a href=&quot;https://x.test&quot;&gt;Grace&lt;/a&gt;"));
    });
  });
});
