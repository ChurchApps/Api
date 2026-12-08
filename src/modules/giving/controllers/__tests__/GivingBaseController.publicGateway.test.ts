import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class {} } });
mock.module("../../../../shared/helpers/ExchangeRateHelper.js", { exports: { ExchangeRateHelper: {} } });
mock.module("../../repositories/index.js", { exports: {} });

const { GivingBaseController } = await import("../GivingBaseController.js");

describe("GivingBaseController.toPublicGateway", () => {
  it("drops keys and every setting except the sandbox flag", () => {
    const settings = JSON.stringify({ sandbox: true, secret: "x" });
    const pub = GivingBaseController.toPublicGateway({ id: "G1", provider: "stripe", publicKey: "pk", privateKey: "sk", webhookKey: "wh", currency: "usd", settings });
    assertObjectContains(pub, { id: "G1", provider: "stripe", publicKey: "pk", currency: "usd", settings: { sandbox: true } });
    assert.ok(!("privateKey" in pub));
    assert.ok(!("webhookKey" in pub));
  });
});
