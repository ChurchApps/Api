// Issue #1111: a large FreeShow sync (~2500 songs) only imported a few dozen.
// importSongs fired one unbounded Promise.all over the whole array, so every
// song hit PraiseCharts at once; the rate-limited failures were then swallowed
// by importSong's empty catch and silently dropped from the result.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { FreeShowSong } from "../SongHelper.js";

mock.module("../PraiseChartsHelper.js", { exports: { PraiseChartsHelper: { findBestMatch: mock.fn(async () => null) } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({})) } } });

const { SongHelper } = await import("../SongHelper.js");

describe("SongHelper.importSongs concurrency", () => {
  const SONG_COUNT = 250;
  // Stands in for PraiseCharts' rate limit: reject anything over 10 in flight.
  const RATE_LIMIT = 10;

  let inFlight = 0;
  let peakInFlight = 0;
  let rateLimited = 0;

  const songs: FreeShowSong[] = Array.from({ length: SONG_COUNT }, (_, i) => ({
    freeShowId: `fs-${i}`,
    title: `Song ${i}`,
    artist: "Demo Artist"
  }));

  beforeEach(() => {
    inFlight = 0;
    peakInFlight = 0;
    rateLimited = 0;
    mock.method(SongHelper, "importSong", async (_churchId: string, song: FreeShowSong) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await new Promise(resolve => setImmediate(resolve));
        if (inFlight > RATE_LIMIT) {
          rateLimited++;
          // Mirrors importSong's own catch block: the error never escapes.
          return null;
        }
        return { id: song.freeShowId, churchId: _churchId, freeShowId: song.freeShowId, name: "Default" } as never;
      } finally {
        inFlight--;
      }
    });
  });

  afterEach(() => mock.restoreAll());

  it("keeps concurrent imports bounded so a large sync is not rate limited", async () => {
    const result = await SongHelper.importSongs("CHURCH1", songs);

    assert.ok(peakInFlight <= RATE_LIMIT);
    assert.equal(rateLimited, 0);
    assert.equal(result.filter(Boolean).length, SONG_COUNT);
  });
});
