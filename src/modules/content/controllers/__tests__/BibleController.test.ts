import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const BibleSourceFactory = { getVerses: mock.fn() };
mock.module("../../helpers/BibleSourceFactory.js", { exports: { BibleSourceFactory } });
mock.module("../../helpers/index.js", { exports: { Permissions: { server: { admin: "serverAdmin" } } } });
mock.module("../../repositories/BibleVerseTextRepo.js", { exports: { BibleVerseTextRepo: { coversRange: mock.fn() } } });

const { BibleController } = await import("../BibleController.js");

describe("BibleController key validation", () => {
  it("accepts real translation, chapter and verse keys", () => {
    for (const k of ["de4e12af7f28f599-02", "YOUVERSION-111", "JHN.3", "JHN.intro", "JHN.3.16", "1CO"]) assert.equal(BibleController.isSafeKey(k), true);
  });

  it("rejects keys that could rewrite the upstream URL", () => {
    for (const k of ["../admin", "x?y=1", "a/b", "a#b", "", "JHN..3"]) assert.equal(BibleController.isSafeKey(k), false);
  });

  it("returns 400 before calling upstream on a bad key", async () => {
    const controller = new BibleController();
    Object.assign(controller, {
      actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
      json: (obj: unknown, status: number) => ({ obj, status })
    });
    const result = (await controller.getVerses("ENG", "JHN.3?x=1", {} as express.Request, {} as express.Response)) as { obj: unknown; status: number };
    assert.equal(result.status, 400);
    assert.equal(BibleSourceFactory.getVerses.mock.callCount(), 0);
  });
});
