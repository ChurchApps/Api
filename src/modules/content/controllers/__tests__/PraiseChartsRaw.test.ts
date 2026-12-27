import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const loadRaw = mock.fn(async (): Promise<unknown> => undefined);
mock.module("../../helpers/PraiseChartsHelper.js", { exports: { PraiseChartsHelper: { loadRaw } } });

const { PraiseChartsController } = await import("../PraiseChartsController.js");
const controller = Object.assign(new PraiseChartsController(), { actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({}) });
const raw = () => controller.raw("70161.0", {} as express.Request<{}, {}, null>, {} as express.Response);

// Production: requests for an id the catalog no longer has ran into the 30 s Lambda limit. A handler that
// returns undefined never writes a response.
describe("PraiseChartsController.raw", () => {
  it("answers when the catalog has no match", async () => {
    assert.deepEqual(await raw(), {});
  });

  it("returns the first match unchanged", async () => {
    loadRaw.mock.mockImplementationOnce(async () => ({ id: "1", details: { lyrics: "x" } }));
    assert.deepEqual(await raw(), { id: "1", details: { lyrics: "x" } });
  });
});
