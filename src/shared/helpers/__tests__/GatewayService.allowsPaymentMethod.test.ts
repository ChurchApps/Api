import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Gateway } from "../../../modules/giving/models/index.js";
import type { Repos } from "../../../modules/giving/repositories/Repos.js";
import { GatewayService } from "../GatewayService.js";

const repos = {
  customer: { load: async (_c: string, id: string) => (id === "cusMine" ? { id, personId: "p1" } : { id, personId: "p2" }) },
  gatewayPaymentMethod: { loadByExternalId: async (_c: string, _g: string, id: string) => ({ externalId: id, customerId: id === "111" ? "cusMine" : "cusTheirs" }) }
} as unknown as Repos;
const kf: Gateway = { id: "g1", churchId: "c1", provider: "KingdomFunding" };
const member = { id: "u1", personId: "p1" };

describe("GatewayService.allowsPaymentMethod", () => {
  it("charges a new card whose token was sent in both fields", async () => {
    const data = { id: "tok-abc", paymentMethodId: "tok-abc" };
    assert.equal(await GatewayService.allowsPaymentMethod(kf, data, {}, false, repos), true);
    assert.deepEqual(data, { id: "tok-abc" });
  });

  it("lets a member use only their own saved method", async () => {
    assert.equal(await GatewayService.allowsPaymentMethod(kf, { id: "111", paymentMethodId: "111", customerId: "cusMine" }, member, false, repos), true);
    assert.equal(await GatewayService.allowsPaymentMethod(kf, { id: "222", paymentMethodId: "222" }, member, false, repos), false);
  });

  it("never charges a saved method for a guest", async () => {
    assert.equal(await GatewayService.allowsPaymentMethod(kf, { id: "111" }, {}, false, repos), false);
  });
});
