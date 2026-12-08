import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Reviewer } from "../helpers/ReviewerHelper.js";
import type { SubmissionPayload } from "../models/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
const mockEnv = { commonsMusicEditors: "" };
mock.module("../../../shared/helpers/index.js", {
  exports: {
    Permissions: { server: { admin: { contentType: "Server", action: "Admin" } } },
    Environment: mockEnv
  }
});

const { ReviewerHelper } = await import("../helpers/ReviewerHelper.js");

const user = (over: Partial<Reviewer> = {}) => ({ id: "user0000001", email: "someone@example.com", checkAccess: () => false, ...over });

describe("ReviewerHelper.isMusicEditor / canReview", () => {
  beforeEach(() => { mockEnv.commonsMusicEditors = ""; });

  it("matches a listed user id or email, ignoring spacing and email case", () => {
    mockEnv.commonsMusicEditors = " user0000001 ,Editor@Example.com, ";
    assert.equal(ReviewerHelper.isMusicEditor(user()), true);
    assert.equal(ReviewerHelper.isMusicEditor(user({ id: "other000001", email: "editor@example.com" })), true);
    assert.equal(ReviewerHelper.isMusicEditor(user({ id: "other000001", email: "nobody@example.com" })), false);
  });

  it("is nobody when the list is empty or the user is anonymous", () => {
    assert.equal(ReviewerHelper.isMusicEditor(user()), false);
    mockEnv.commonsMusicEditors = "user0000001";
    assert.equal(ReviewerHelper.isMusicEditor(user({ id: undefined })), false);
    assert.equal(ReviewerHelper.isMusicEditor(undefined), false);
  });

  it("does not let a blank email match a blank list entry", () => {
    mockEnv.commonsMusicEditors = ", ,";
    assert.equal(ReviewerHelper.isMusicEditor(user({ email: "" })), false);
  });

  it("canReview is server admin or music editor, never anonymous", () => {
    assert.equal(ReviewerHelper.canReview(user({ checkAccess: () => true })), true);
    assert.equal(ReviewerHelper.canReview(user()), false);
    mockEnv.commonsMusicEditors = "user0000001";
    assert.equal(ReviewerHelper.canReview(user()), true);
    assert.equal(ReviewerHelper.canReview(user({ id: "", checkAccess: () => true })), false);
  });
});

describe("ReviewerHelper.rightsChange", () => {
  const live = () => ({ name: "Live", license: "WC", licenseVersion: "1.0", detail: { writer: "A", proAnswer: "No", recordingOwned: false } });

  it("is quiet for a proofreading correction", () => {
    assert.equal(ReviewerHelper.rightsChange(live(), { ...live(), name: "Fixed", detail: { ...live().detail, writer: "B", chordPro: "[G]x" } }, [{ name: "tune.abc", action: "add" }]), undefined);
  });

  it("treats a first publish as a rights decision", () => {
    assert.equal(ReviewerHelper.rightsChange(undefined, { name: "New", license: "WC" }), "license");
  });

  for (const [key, patch] of [
    ["license", { license: "CC-BY" }],
    ["licenseVersion", { licenseVersion: "4.0" }],
    ["recordingOwned", { detail: { proAnswer: "No", recordingOwned: true } }],
    ["proAnswer", { detail: { proAnswer: "Yes, PRS", recordingOwned: false } }]
  ] as const) {
    it(`names ${key} when it changes`, () => {
      assert.equal(ReviewerHelper.rightsChange(live(), { ...live(), ...patch }), key);
    });
  }

  it("ignores a licenseVersion that is only being filled in for a legacy song", () => {
    const legacy: SubmissionPayload = { ...live(), licenseVersion: undefined };
    assert.equal(ReviewerHelper.rightsChange(legacy, { ...live(), licenseVersion: "1.0" }), undefined);
  });

  it("treats unset and blank proAnswer alike", () => {
    assert.equal(ReviewerHelper.rightsChange({ ...live(), detail: { recordingOwned: false } }, { ...live(), detail: { proAnswer: "  ", recordingOwned: false } }), undefined);
  });

  it("flags a new or replaced demo recording or stems on a live song, but not their removal", () => {
    assert.equal(ReviewerHelper.rightsChange(live(), live(), [{ name: "demoAudio.mp3", action: "add" }]), "demoAudio.mp3");
    assert.equal(ReviewerHelper.rightsChange(live(), live(), [{ name: "stemsZip.zip", action: "replace" }]), "stemsZip.zip");
    assert.equal(ReviewerHelper.rightsChange(live(), live(), [{ name: "demoAudio.mp3", action: "remove" }, { name: "sheetPdf.pdf", action: "add" }]), undefined);
  });
});

describe("ReviewerHelper.parseDeclined", () => {
  const proposed = [{ name: "tune.abc", action: "add" }, { name: "sheetPdf.pdf", action: "replace" }, { name: "demoAudio.mp3", action: "remove" }];

  it("accepts nothing, trims and clips reasons", () => {
    assert.deepEqual(ReviewerHelper.parseDeclined(undefined, proposed, [], []), { declined: [] });
    assert.deepEqual(ReviewerHelper.parseDeclined([{ name: " sheetPdf.pdf ", reason: ` ${"r".repeat(250)} ` }], proposed, [], []), { declined: [{ name: "sheetPdf.pdf", reason: "r".repeat(200) }] });
  });

  for (const [what, raw, message] of [
    ["a non-list", "sheetPdf.pdf", "must be a list"],
    ["an unknown file", [{ name: "cover.webp", reason: "x" }], "not a proposed file"],
    ["a removal", [{ name: "demoAudio.mp3", reason: "x" }], "not a proposed file"],
    ["a missing reason", [{ name: "tune.abc", reason: "  " }], "reason is required"],
    ["a duplicate", [{ name: "tune.abc", reason: "a" }, { name: "tune.abc", reason: "b" }], "listed twice"]
  ] as const) {
    it(`refuses ${what}`, () => {
      const out = ReviewerHelper.parseDeclined(raw, proposed, [], []);
      assert.deepEqual(out.declined, []);
      assert.ok(out.error.includes(message));
    });
  }

  it("refuses to decline a required file unless a live copy remains", () => {
    const files = [{ name: "content.fstemplate", action: "replace" }];
    assert.ok((ReviewerHelper.parseDeclined([{ name: "content.fstemplate", reason: "x" }], files, [], ["content"]).error).includes("required"));
    assert.equal(ReviewerHelper.parseDeclined([{ name: "content.fstemplate", reason: "x" }], files, ["content.fstemplate"], ["content"]).error, undefined);
  });
});
