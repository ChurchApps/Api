import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { arrayContaining, assertMatches } from "./matchers.js";
import type { SongView } from "../models/index.js";

mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: { openAiApiKey: "" } } });

const { QualityHelper } = await import("../helpers/QualityHelper.js");

describe("QualityHelper", () => {
  const origKey = process.env.OPENAI_API_KEY;
  afterEach(() => {
    if (origKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = origKey;
  });

  it("returns a completeness breakdown without treating the score as an AI judgment", async () => {
    delete process.env.OPENAI_API_KEY;
    const result = await QualityHelper.score({
      title: "Hope",
      chordPro: "Verse 1\n[G]Sing",
      scripture: "Isaiah 40:4",
      themes: "Hope, Mercy",
      bpm: 72,
      songKey: "G",
      fileRoles: ["demoAudio"]
    });
    assert.equal(result.qualityScore, QualityHelper.heuristicScore({
      chordPro: "Verse 1\n[G]Sing",
      scripture: "Isaiah 40:4",
      themes: "Hope, Mercy",
      bpm: 72,
      songKey: "G",
      fileRoles: ["demoAudio"]
    }));
    const detail = JSON.parse(result.qualityDetail as string);
    assert.equal(detail.llm, 0);
    assertMatches(detail.parts, arrayContaining(["demo", "scripture", "themes", "bpm", "key"]));
    assert.match(detail.notes, /completeness heuristic only/i);
    assert.match(detail.notes, /not an AI judgment/i);
  });
});

describe("demoted gate", () => {
  it("exposes demoted as a boolean on the public summary and never the score", async () => {
    const { SongPackageHelper } = await import("../helpers/SongPackageHelper.js");
    // the DB hands demoted back as a tinyint, which SongView does not model
    const row: SongView = { id: "x", title: "T", qualityScore: 20 };
    Object.assign(row, { demoted: 1 });
    const out = SongPackageHelper.summary(row, {});
    assert.equal(out.demoted, true);
    assert.ok(!("qualityScore" in out));
  });
});
