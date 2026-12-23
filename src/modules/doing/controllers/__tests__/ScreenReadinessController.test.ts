import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });
let stored: string | null = null;
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMessagingModuleGateway: () => ({}),
    getMembershipModuleGateway: () => ({
      loadPersonIdsWithPermission: async (_c: string, contentType: string) => (contentType === "Plans" ? ["P2"] : ["P3"]),
      loadPeople: async (_c: string, ids: string[]) => ids.map((id) => ({ id, displayName: "Person " + id, photo: "x" })),
      loadSetting: async () => stored,
      saveSetting: async (_c: string, _k: string, value: string) => { stored = value; }
    })
  }
});

const { ScreenReadinessController } = await import("../ScreenReadinessController.js");
const make = (allowed: boolean) => Object.assign(new ScreenReadinessController(), { actionWrapper: (_req: unknown, _res: unknown, action: (au: AuthenticatedUser) => unknown) => action({ churchId: "c1", personId: "P1", checkAccess: () => allowed } as unknown as AuthenticatedUser) });
const post = (body: object, allowed = true) => make(allowed).save({ body } as express.Request, {} as express.Response) as Promise<{ status?: number; personIds?: string[] }>;

describe("ScreenReadinessController", () => {
  it("is off with nobody chosen until someone sets it up", async () => {
    const result = (await make(true).get({} as express.Request, {} as express.Response)) as { enabled: boolean; personIds: string[]; people: object[] };
    assert.equal(result.enabled, false);
    assert.deepEqual(result.personIds, []);
    assert.deepEqual(result.people[0], { id: "P1", displayName: "Person P1" });
  });

  it("only saves people who can manage screens", async () => {
    assert.deepEqual((await post({ enabled: true, personIds: ["P2", "outsider", "P2"] })).personIds, ["P2"]);
    assert.equal((await post({ enabled: true, personIds: ["outsider"] })).status, 400);
    assert.equal((await post({ enabled: true, personIds: ["P2"] }, false)).status, 401);
  });
});
