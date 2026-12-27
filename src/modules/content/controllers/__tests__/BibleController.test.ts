import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const BibleSourceFactory = { getVerses: mock.fn() };
const coversRange = mock.fn(() => true);
mock.module("../../helpers/BibleSourceFactory.js", { exports: { BibleSourceFactory } });
mock.module("../../helpers/index.js", { exports: { Permissions: { server: { admin: "serverAdmin" } } } });
mock.module("../../repositories/BibleVerseTextRepo.js", { exports: { BibleVerseTextRepo: { coversRange } } });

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

// Production log: "Failed to log bible lookup AbortError" about 200 times a week. The write was still
// running when the response went out, so Lambda froze it half way.
describe("BibleController lookup log", () => {
  function verseController(save: () => Promise<void>) {
    const controller = new BibleController();
    Object.assign(controller, {
      actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
      repos: {
        bibleTranslation: { loadBySourceKey: async () => ({ source: "api.bible", sourceKey: "ENG" }) },
        bibleVerseText: { loadRange: async () => [{ verseKey: "JHN.3.16" }] },
        bibleLookup: { save }
      }
    });
    const req = { headers: { "x-forwarded-for": "192.0.2.1" }, socket: {} } as unknown as express.Request;
    return () => controller.getVerseText("ENG", "JHN.3.16", "JHN.3.16", req, {} as express.Response);
  }

  it("finishes the write before the verses are returned", async () => {
    let saved = false;
    const get = verseController(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      saved = true;
    });
    assert.deepEqual(await get(), [{ verseKey: "JHN.3.16" }]);
    assert.equal(saved, true);
  });

  it("still returns the verses, and logs the error, when the write fails", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    assert.deepEqual(await verseController(async () => { throw new Error("write failed"); })(), [{ verseKey: "JHN.3.16" }]);
    assert.equal(logged.mock.callCount(), 1);
  });
});
