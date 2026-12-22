import "reflect-metadata";
import assert from "node:assert/strict";
import { it, mock } from "node:test";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../../../shared/infrastructure/demo/ChurchStore.js", { exports: { readAcrossChurches: mock.fn() } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: {},
    EncryptionHelper: { decrypt: (v: string) => { if (!v.startsWith("enc:")) throw new Error("bad key"); return v.slice(4); } }
  }
});
const { GatewayRepo } = await import("../GatewayRepo.js");

it("tells whether a usable signing key is stored without returning any key", () => {
  const repo = new GatewayRepo();
  const model = (webhookKey: string | null) => repo.convertToModel("CHU1", { id: "g1", provider: "kingdomfunding", privateKey: "enc:priv", webhookKey } as never);
  assert.deepEqual(["enc:key", "enc:", "", null, "broken"].map((k) => model(k).webhookKeyConfigured), [true, false, false, false, false]);
  assert.equal("webhookKey" in model("enc:key"), false);
  assert.equal("privateKey" in model("enc:key"), false);
});
