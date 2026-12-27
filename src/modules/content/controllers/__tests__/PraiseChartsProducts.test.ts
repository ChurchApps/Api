import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const loadSongFromCatalog = mock.fn(async (): Promise<unknown> => undefined);
const PraiseChartsHelper = { loadUserTokens: async () => ({}), loadSongFromCatalog };
mock.module("../../helpers/PraiseChartsHelper.js", { exports: { PraiseChartsHelper } });

const { PraiseChartsController } = await import("../PraiseChartsController.js");

const products = () => Object.assign(new PraiseChartsController(), { actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({ churchId: "c1", id: "u1" }) }).products("70161.0", { query: {} } as express.Request<{}, {}, null>, {} as express.Response);

// Production log: GET /content/praiseCharts/products/:id returned 500 when the catalog had no match.
describe("PraiseChartsController.products", () => {
  it("returns no products when the catalog has no match", async () => {
    assert.deepEqual(await products(), []);
  });

  it("returns the products of the first match", async () => {
    loadSongFromCatalog.mock.mockImplementationOnce(async () => ({ arrangements: { items: [{ products: [{ sku: "p1" }] }] } }));
    assert.deepEqual(await products(), [{ sku: "p1" }]);
  });
});
