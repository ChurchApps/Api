// Issue #1137: importSong returned the church's existing arrangement on a CCLI or
// PraiseCharts match without recording the new show's freeShowId, so B1 showed one
// song per match and /freeShow/missing re-sent the rest on every sync.
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { Arrangement, ArrangementKey } from "../../models/index.js";

mock.module("../PraiseChartsHelper.js", { exports: { PraiseChartsHelper: { findBestMatch: mock.fn(async () => null) } } });
const getRepos = mock.fn();
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: (...args: unknown[]) => getRepos(...args) } } });

const { SongHelper } = await import("../SongHelper.js");

describe("SongHelper.importSong on an existing match", () => {
  const existing = { id: "arr-1", churchId: "CHURCH1", songId: "song-1", songDetailId: "sd-1", name: "Default", freeShowId: "fs-1" };
  const saveArrangement = mock.fn(async (a: Arrangement) => ({ ...a, id: a.id || "arr-2" }));
  const saveKey = mock.fn(async (k: ArrangementKey) => k);

  beforeEach(() => {
    saveArrangement.mock.resetCalls();
    saveKey.mock.resetCalls();
    getRepos.mock.mockImplementation(async () => ({
      arrangement: {
        loadByFreeShowId: mock.fn(async () => null),
        loadBySongDetailId: mock.fn(async () => [{ ...existing }]),
        save: saveArrangement
      },
      arrangementKey: { save: saveKey },
      songDetailLink: { loadByServiceAndKey: mock.fn(async () => ({ songDetailId: "sd-1" })) },
      songDetail: { loadGlobal: mock.fn(async () => ({ id: "sd-1", title: "Amazing Grace" })) }
    }));
  });

  it("adds a second arrangement for a different show of the same CCLI song", async () => {
    const result = await SongHelper.importSong("CHURCH1", { freeShowId: "fs-2", title: "Amazing Grace (slow)", ccliNumber: "22025", lyrics: "[Verse]\nAmazing grace" });

    assert.equal(saveArrangement.mock.callCount(), 1);
    assertObjectContains(saveArrangement.mock.calls[0].arguments[0], { songId: "song-1", songDetailId: "sd-1", freeShowId: "fs-2", name: "Amazing Grace (slow)" });
    assertCalledWithMatching(saveKey, { arrangementId: "arr-2" });
    assert.equal(result.freeShowId, "fs-2");
  });

  it("returns the existing arrangement untouched when it already carries this show", async () => {
    const result = await SongHelper.importSong("CHURCH1", { freeShowId: "fs-1", title: "Amazing Grace", ccliNumber: "22025" });

    assert.equal(saveArrangement.mock.callCount(), 0);
    assert.equal(result.id, "arr-1");
  });
});
