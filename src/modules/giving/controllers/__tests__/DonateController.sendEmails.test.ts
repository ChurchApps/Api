import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const sendTransactionalMock = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "donationsEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@b1.church", appEnv: "prod" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: sendTransactionalMock, fromAddress: (name?: string) => (name ? `"${name}" <support@b1.church>` : "support@b1.church") } } });
mock.module("../../models/index.js", { exports: {} });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: { formatCurrencyWithLocale: (amount: number) => "$" + amount } } });
mock.module("axios", { exports: { default: { get: mock.fn(), post: mock.fn() } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: {} } });

const { DonateController } = await import("../DonateController.js");

describe("DonateController donation confirmation email", () => {
  beforeEach(() => sendTransactionalMock.mock.resetCalls());

  it("passes the church logo as a URL instead of embedding <img> HTML in the app name", async () => {
    const controller = new DonateController();
    const church = { name: "Grace Church", subDomain: "grace", churchURL: "https://grace.b1.church", logo: "https://content.churchapps.org/logo.png" };
    await controller["sendEmails"]("donor@x.com", church, [{ name: "General", amount: 25 }], 25, undefined, undefined, "one-time", "USD");

    assert.equal(sendTransactionalMock.mock.callCount(), 1);
    const args = sendTransactionalMock.mock.calls[0].arguments;
    assert.equal(args[0], '"Grace Church" <support@b1.church>');
    assert.equal(args[2], "Grace Church");
    assert.equal(args[8], "https://content.churchapps.org/logo.png");
  });

  it("escapes fund names and hides a fee row that is only rounding noise", async () => {
    const controller = new DonateController();
    await controller["sendEmails"]("donor@x.com", { name: "Grace Church", subDomain: "grace" }, [{ name: "<a href=x>Win</a>", amount: 0.1 }, { name: "B", amount: 0.2 }], 0.3, undefined, undefined, "one-time", "USD");
    const contents = sendTransactionalMock.mock.calls[0].arguments[5] as string;
    assert.ok(contents.includes("&lt;a href=x&gt;Win&lt;/a&gt;"));
    assert.ok(!contents.includes("<a href=x>"));
    assert.ok(!contents.includes("Transaction Fee"));
  });

  it("sends no logo when the church has none", async () => {
    const controller = new DonateController();
    await controller["sendEmails"]("donor@x.com", { name: "Grace Church", subDomain: "grace" }, [{ name: "General", amount: 25 }], 25, undefined, undefined, "one-time", "USD");
    const args = sendTransactionalMock.mock.calls[0].arguments;
    assert.equal(args[2], "Grace Church");
    assert.equal(args[8], undefined);
  });

  it("links the recurring receipt at the live member donation page", async () => {
    const controller = new DonateController();
    await controller["sendEmails"]("donor@x.com", { name: "Grace Church", subDomain: "grace" }, [{ name: "General", amount: 25 }], 25, { interval_count: 1, interval: "month" }, Date.now(), "recurring", "USD");
    const contents = sendTransactionalMock.mock.calls[0].arguments[5] as string;
    assert.ok(contents.includes("https://grace.b1.church/mobile/donate"));
    assert.ok(!contents.includes("/member/donate"));
  });

  it("renders only a fixed interval label in recurring receipts", async () => {
    const controller = new DonateController();
    await controller["sendEmails"]("donor@x.com", { name: "Grace Church", subDomain: "grace" }, [{ name: "General", amount: 25 }], 25, { interval_count: "<b>2</b>", interval: "<img src=x>" }, Date.now(), "recurring", "USD");
    const contents = sendTransactionalMock.mock.calls[0].arguments[5] as string;
    assert.ok(!contents.includes("<img"));
    assert.ok(!contents.includes("<b>2</b>"));
  });
});
