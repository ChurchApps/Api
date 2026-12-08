import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";
import type { VisibilityPreference } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });

const { VisibilityPreferenceController } = await import("../VisibilityPreferenceController.js");

const res = {} as express.Response;
const asRequest = <B>(partial: Partial<express.Request<{}, {}, B>>) => partial as express.Request<{}, {}, B>;

function vpController(opts: { pref?: VisibilityPreference } = {}) {
  const repos = {
    visibilityPreference: {
      loadForPerson: mock.fn(async () => opts.pref ?? null),
      save: mock.fn(async (v: VisibilityPreference) => ({ ...v, id: v.id || "genV" }))
    }
  };
  const au = { churchId: "c1", personId: "p1" };
  const controller = new VisibilityPreferenceController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au)
  });
  return { controller, repos };
}

describe("VisibilityPreferenceController.loadMy", () => {
  it("returns the caller's stored preference row so the profile page can show the chosen levels", async () => {
    const pref = { id: "v1", churchId: "c1", personId: "p1", address: "leaders", phoneNumber: "staff", email: "staff" };
    const { controller, repos } = vpController({ pref });
    const result = await controller.loadMy(asRequest<[]>({}), res);
    assertCalledWith(repos.visibilityPreference.loadForPerson, "c1", "p1");
    assert.deepEqual(result, pref);
  });

  it("returns an empty list when the caller has never saved a preference", async () => {
    const { controller } = vpController();
    const result = await controller.loadMy(asRequest<[]>({}), res);
    assert.deepEqual(result, []);
  });
});

describe("VisibilityPreferenceController.save", () => {
  it("stamps churchId and personId from the token and accepts the new levels", async () => {
    const { controller, repos } = vpController();
    const result = (await controller.save(asRequest<VisibilityPreference[]>({ body: [{ address: "leaders", phoneNumber: "staff", email: "staff" }] }), res)) as VisibilityPreference[];
    assertCalledWithMatching(repos.visibilityPreference.save, { churchId: "c1", personId: "p1", address: "leaders", phoneNumber: "staff", email: "staff" });
    assert.equal(result[0].id, "genV");
  });
});
