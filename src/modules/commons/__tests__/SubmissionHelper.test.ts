import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import { any, asMock, assertCalledWithArgs, assertLastCalledWith, clearMocksIn, objectContaining } from "./matchers.js";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import type { Outcome } from "../helpers/SubmissionHelper.js";
import type { Asset, AssetFile, Song, SongView, Submission, SubmissionPayload } from "../models/index.js";
import type { Repos } from "../repositories/Repos.js";
import type { AssetRepo } from "../repositories/AssetRepo.js";
import type { AssetFileRepo } from "../repositories/AssetFileRepo.js";
import type { SongRepo } from "../repositories/SongRepo.js";
import type { SubmissionRepo } from "../repositories/SubmissionRepo.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../helpers/ContentLibraryHelper.js", {
  exports: {
    ContentLibraryHelper: {
      pendingKey: (id: string, name: string) => `commons/pending/${id}/${name}`,
      storePending: mock.fn(async () => {}),
      exists: mock.fn(async () => true),
      removeKey: mock.fn(async () => {}),
      contentTypeFor: () => "application/octet-stream",
      sha256: () => "hash",
      readPending: mock.fn(async (): Promise<null> => null)
    }
  }
});
mock.module("../helpers/QualityHelper.js", { exports: { QualityHelper: { score: mock.fn(async () => ({ qualityScore: 21, qualityDetail: JSON.stringify({ heuristic: 21, parts: ["demo"], llm: 0, notes: "completeness heuristic only — not an AI judgment" }) })) } } });
mock.module("../helpers/CommonsMailHelper.js", { exports: { CommonsMailHelper: { notifyReceived: mock.fn(async () => {}) } } });

mock.module("../../../shared/helpers/index.js", { exports: { Environment: { commonsSongLimits: "", supportEmail: "support@example.com" }, Permissions: { server: { admin: { contentType: "Server", action: "Admin" } } } } });

const { SubmissionHelper } = await import("../helpers/SubmissionHelper.js");
const { songLimitFor } = await import("../helpers/SubmitValidation.js");
const { ContentLibraryHelper } = await import("../helpers/ContentLibraryHelper.js");
const { QualityHelper } = await import("../helpers/QualityHelper.js");
const { CommonsMailHelper } = await import("../helpers/CommonsMailHelper.js");
const clearAllMocks = () => clearMocksIn(ContentLibraryHelper, QualityHelper, CommonsMailHelper);

const au = { id: "user0000001", churchId: "church00001" };
const payload = { name: "New Hymn", license: "WC", tags: "Grace", detail: { writer: "Anon", chordPro: "Verse 1\n[G]Sing", certified: true, videoUrl: "https://youtu.be/demo" } };

type RepoFns = {
  asset: Pick<AssetRepo, "create" | "loadById" | "isPublisher" | "loadPublisherIds">;
  submission: Pick<SubmissionRepo, "create" | "countByUser" | "countSongsByUser" | "submit" | "update" | "loadPendingForAsset" | "loadById">;
  song: Pick<SongRepo, "loadById" | "loadSatellite">;
  assetFile: Pick<AssetFileRepo, "loadOne" | "upsert" | "loadBySubmission" | "loadLive" | "loadLiveByHash">;
};
type RepoMocks = { [K in keyof RepoFns]: { [F in keyof RepoFns[K]]: Mock<RepoFns[K][F] extends (...args: never[]) => unknown ? RepoFns[K][F] : never> } };
type RepoOverrides = { [K in keyof RepoFns]?: Partial<RepoFns[K]> };
// loose view of an Outcome so a test can read whichever branch came back
type Result<T = unknown> = { ok?: boolean; value?: T; status?: number; error?: string; errors?: string[] };
const res = <T>(o: Outcome<T>): Result<T> => o;

function repos(overrides: RepoOverrides = {}) {
  const r: RepoFns = {
    asset: {
      create: mock.fn(async (a: Asset) => { a.id = "asset000001"; return a; }),
      loadById: mock.fn(async (id: string): Promise<Asset | undefined> => ({ id, assetType: "song", status: "published", publisherUserId: "owner000001" })),
      isPublisher: mock.fn(async (a: Asset | undefined, u?: string) => !!u && a?.publisherUserId === u),
      loadPublisherIds: mock.fn(async (a: Asset) => [a?.publisherUserId].filter(Boolean))
    },
    submission: {
      create: mock.fn(async (s: Submission) => { s.id = "sub00000001"; s.status = "draft"; return s; }),
      countByUser: mock.fn(async () => 0),
      countSongsByUser: mock.fn(async () => 0),
      submit: mock.fn(async () => true),
      update: mock.fn(async (_id: string, _fields: Partial<Submission>) => {}),
      loadPendingForAsset: mock.fn(async (): Promise<Submission | undefined> => undefined),
      loadById: mock.fn(async (): Promise<Submission | undefined> => undefined)
    },
    song: { loadById: mock.fn(async (): Promise<SongView | undefined> => undefined), loadSatellite: mock.fn(async (): Promise<Song | undefined> => undefined) },
    assetFile: {
      loadOne: mock.fn(async (): Promise<AssetFile | undefined> => undefined),
      upsert: mock.fn(async (f: AssetFile) => ({ ...f, id: "file0000001" })),
      loadBySubmission: mock.fn(async (): Promise<AssetFile[]> => []),
      loadLive: mock.fn(async (): Promise<AssetFile[]> => []),
      loadLiveByHash: mock.fn(async (): Promise<AssetFile | undefined> => undefined)
    }
  };
  for (const [k, v] of Object.entries(overrides)) Object.assign(r[k as keyof RepoFns], v);
  // every repo function above is a mock.fn; SubmissionHelper only touches these four repos
  return r as RepoMocks & Repos;
}

describe("SubmissionHelper.createDraft", () => {
  beforeEach(() => clearAllMocks());

  it("creates a pending asset seeded from the payload plus a draft submission for a new asset", async () => {
    const r = repos();
    const result = res(await SubmissionHelper.createDraft(r, au, { assetType: "song", payload }));
    assert.equal(result.ok, true);
    assertCalledWithArgs(r.asset.create, objectContaining({ assetType: "song", name: "New Hymn", status: "pending", publisherUserId: "user0000001", license: "WC" }));
    assertCalledWithArgs(r.submission.create, objectContaining({ assetId: "asset000001", submittedBy: "user0000001", payload }));
    assert.equal(result.value.submission.status, "draft");
  });

  it("hides another person's unpublished asset", async () => {
    const r = repos({ asset: { loadById: mock.fn(async () => ({ id: "asset000008", status: "pending", publisherUserId: "someoneElse" }) as Asset) } });
    assert.equal(res(await SubmissionHelper.createDraft(r, au, { assetId: "asset000008", payload })).status, 404);
    assert.equal(r.submission.create.mock.callCount(), 0);
  });

  it("targets an existing asset for a modification without touching the asset row", async () => {
    const r = repos({ asset: { loadById: mock.fn(async () => ({ id: "asset000009", status: "published", publishedSubmissionId: "sub00000009", publisherUserId: "someoneElse" }) as Asset) } });
    const result = res(await SubmissionHelper.createDraft(r, au, { assetId: "asset000009", payload, note: "fixed a chord" }));
    assert.equal(result.ok, true);
    assert.equal(r.asset.create.mock.callCount(), 0);
    assertCalledWithArgs(r.submission.create, objectContaining({ assetId: "asset000009", submittedBy: "user0000001", note: "fixed a chord" }));
  });

  it("refuses unknown types and removed assets", async () => {
    assert.equal(res(await SubmissionHelper.createDraft(repos(), au, { assetType: "nope", payload })).status, 400);
    const r = repos({ asset: { loadById: mock.fn(async () => ({ id: "x", status: "removed" })) } });
    assert.equal(res(await SubmissionHelper.createDraft(r, au, { assetId: "x", payload })).status, 404);
  });
});

describe("SubmissionHelper files", () => {
  beforeEach(() => clearAllMocks());
  const sub: Submission = { id: "sub00000001", status: "draft", submittedBy: "user0000001" };
  const asset: Asset = { id: "asset000001", assetType: "song" };

  it("infers add vs replace from the live file set and stores pending bytes privately", async () => {
    const r = repos();
    const added = res(await SubmissionHelper.storeInline(r, sub, asset, "tune.abc", "text/plain", Buffer.from("X:1"), "user0000001"));
    assert.equal(added.ok, true);
    assertCalledWithArgs(ContentLibraryHelper.storePending, "commons/pending/sub00000001/tune.abc", "text/plain", any(Buffer));
    assertCalledWithArgs(r.assetFile.upsert, objectContaining({ submissionId: "sub00000001", name: "tune.abc", action: "add", uploadedBy: "user0000001" }));

    // the live copy sits in its package folder; the proposed name is flat
    r.assetFile.loadLive.mock.mockImplementationOnce(async () => ([{ id: "live0000001", name: "sources/demoAudio.mp3" }]));
    await SubmissionHelper.recordFile(r, sub, asset, { name: "demoAudio.mp3", sizeBytes: 10 });
    assertLastCalledWith(r.assetFile.upsert, objectContaining({ name: "demoAudio.mp3", action: "replace" }));
    r.assetFile.loadLive.mock.mockImplementationOnce(async () => ([{ id: "live0000001", name: "sources/demoAudio.mp3" }]));
    await SubmissionHelper.recordFile(r, sub, asset, { name: "demoAudio.mp3", action: "remove" });
    assertLastCalledWith(r.assetFile.upsert, objectContaining({ name: "demoAudio.mp3", action: "remove" }));
  });

  it("rejects names the registry does not know and removals of files that are not live", async () => {
    const r = repos();
    assert.equal(res(await SubmissionHelper.recordFile(r, sub, asset, { name: "virus.exe", sizeBytes: 1 })).status, 400);
    assert.equal(res(await SubmissionHelper.recordFile(r, sub, asset, { name: "tune.abc", action: "remove" })).status, 400);
  });
});

describe("SubmissionHelper.submit", () => {
  beforeEach(() => clearAllMocks());
  const draft = (): Submission => ({ id: "sub00000001", assetId: "asset000001", status: "draft", submittedBy: "user0000001", payload });
  const asset: Asset = { id: "asset000001", assetType: "song", publisherUserId: "user0000001" };

  it("moves a valid draft to pending with a triage score", async () => {
    const r = repos({ assetFile: { loadBySubmission: mock.fn(async () => [{ name: "demoAudio.mp3", sizeBytes: 100, action: "add" }]) } });
    const sub = draft();
    sub.payload = { ...payload, detail: { ...payload.detail, recordingOwned: true } };
    const result = res(await SubmissionHelper.submit(r, sub, asset));
    assert.deepEqual(result, { ok: true, value: { status: "pending" } });
    assertCalledWithArgs(QualityHelper.score, objectContaining({ title: "New Hymn", fileRoles: ["demoAudio"] }));
    const qualityDetail = { heuristic: 21, parts: ["demo"], llm: 0, notes: "completeness heuristic only — not an AI judgment" };
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ payload: objectContaining({ qualityDetail }) }));
    assertCalledWith(r.submission.submit, "sub00000001", "asset000001", 21);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ payload: objectContaining({ licenseVersion: "1.0", attestationVersion: "1.1", attestedAt: any(String) }) }));
    assertCalledWithArgs(CommonsMailHelper.notifyReceived, objectContaining({ id: "sub00000001" }));
  });

  it("defaults PD licenseVersion to CC0 and keeps an existing attestation stamp", async () => {
    const r = repos({ assetFile: { loadBySubmission: mock.fn(async () => [{ name: "demoAudio.mp3", sizeBytes: 100, action: "add" }]) } });
    const sub = draft();
    sub.payload = { name: "Old Hymn", license: "PD", attestationVersion: "1.0", attestedAt: "2026-01-01T00:00:00.000Z", detail: { writer: "Anon", chordPro: "[C]x", certified: true, recordingOwned: true } };
    await SubmissionHelper.submit(r, sub, asset);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ payload: objectContaining({ license: "PD", licenseVersion: "CC0", attestationVersion: "1.0", attestedAt: "2026-01-01T00:00:00.000Z", name: "Old Hymn" }) }));
  });

  it("does not email the writer when submit is refused", async () => {
    await SubmissionHelper.submit(repos(), { ...draft(), status: "pending" }, asset);
    assert.equal(CommonsMailHelper.notifyReceived.mock.callCount(), 0);
  });

  it("returns 400 with every registry message when validation fails", async () => {
    const sub = draft();
    sub.payload = { name: " ", license: "CC0", detail: { writer: "" } };
    const result = res(await SubmissionHelper.submit(repos(), sub, asset));
    assert.equal(result.status, 400);
    assert.match(result.errors.join("\n"), /name/);
    assert.match(result.errors.join("\n"), /license/);
    assert.match(result.errors.join("\n"), /Writer/);
    assert.match(result.error, /name/);
  });

  it("normalizes tags onto the stored payload", async () => {
    const r = repos();
    const sub = draft();
    sub.payload = { ...payload, tags: " hope ,  grace,Hope" };
    await SubmissionHelper.submit(r, sub, asset);
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ payload: objectContaining({ tags: "Hope, Grace" }) }));
  });

  it("returns 400 when a recorded file was never uploaded", async () => {
    asMock(ContentLibraryHelper.exists).mock.mockImplementationOnce(async () => (false));
    const r = repos({ assetFile: { loadBySubmission: mock.fn(async () => [{ name: "tune.abc", sizeBytes: 5, action: "add" }]) } });
    const result = res(await SubmissionHelper.submit(r, draft(), asset));
    assertObjectContains(result, { status: 400, error: "tune.abc was not uploaded" });
  });

  it("returns 409 when the primary file already exists on another asset", async () => {
    const r = repos({
      assetFile: {
        loadBySubmission: mock.fn(async () => [{ name: "content.fstemplate", sizeBytes: 5, action: "add", contentHash: "abc" }]),
        loadLiveByHash: mock.fn(async () => ({ assetId: "asset000777" }))
      }
    });
    const result = res(await SubmissionHelper.submit(r, { ...draft(), payload: { name: "Wide", license: "CC0" } }, { id: "asset000001", assetType: "freeshow/template" }));
    assert.equal(result.status, 409);
  });

  it("returns 429 when the user has too many pending submissions or has hit the lifetime song cap", async () => {
    assert.equal(res(await SubmissionHelper.submit(repos({ submission: { countByUser: mock.fn(async () => 5) } }), draft(), asset)).status, 429);
    assert.equal(res(await SubmissionHelper.submit(repos({ submission: { countSongsByUser: mock.fn(async () => 20) } }), draft(), asset)).status, 429);
    assert.notEqual(res(await SubmissionHelper.submit(repos({ submission: { countSongsByUser: mock.fn(async () => 19) } }), draft(), asset)).status, 429);
  });

  it("honours COMMONS_SONG_LIMITS per user", async () => {
    assert.equal(songLimitFor("user0000001", "user0000001:50, other:0"), 50);
    assert.equal(songLimitFor("other", "user0000001:50, other:0"), 0);
    assert.equal(songLimitFor("nobody", "user0000001:50"), 20);
    assert.equal(songLimitFor("user0000001", "user0000001:abc"), 20);
  });

  it("returns 409 naming the competing submission when another pending one targets the asset", async () => {
    const r = repos({ submission: { submit: mock.fn(async () => false), loadPendingForAsset: mock.fn(async () => ({ id: "sub00000002" })) } });
    const result = res(await SubmissionHelper.submit(r, draft(), asset));
    assert.equal(result.status, 409);
    assert.ok(result.error.includes("sub00000002"));
  });

  it("refuses anything that is not a draft", async () => {
    assert.equal(res(await SubmissionHelper.submit(repos(), { ...draft(), status: "pending" }, asset)).status, 400);
  });
});

describe("SubmissionHelper.submit retention stamps", () => {
  it("drops the draft's retention stamps from the record", async () => {
    const r = repos();
    const sub: Submission = { id: "sub00000001", status: "draft", submittedBy: "user0000001", payload: { ...payload, draftEditedAt: "2026-01-01T00:00:00.000Z", deletionWarnedAt: "2026-01-02T00:00:00.000Z" } };
    assert.equal(res(await SubmissionHelper.submit(r, sub, { id: "asset000001", assetType: "song", status: "pending" })).ok, true);
    assert.ok(!("draftEditedAt" in sub.payload) && !("deletionWarnedAt" in sub.payload));
  });
});

describe("SubmissionHelper key checks", () => {
  beforeEach(() => clearAllMocks());
  const asset: Asset = { id: "asset000001", assetType: "song", publisherUserId: "user0000001" };
  const baseNotes = "completeness heuristic only — not an AI judgment";

  // C major scale as a one-track format-0 SMF
  function midi(): Buffer {
    const events: number[] = [];
    for (const n of [
      60, 62, 64, 65, 67, 69, 71, 72
    ]) events.push(0x00, 0x90, n, 0x40, 0x60, 0x80, n, 0x00);
    events.push(0x00, 0xff, 0x2f, 0x00);
    const track = Buffer.from(events);
    const head = Buffer.alloc(14);
    head.write("MThd", 0, "latin1");
    head.writeUInt32BE(6, 4);
    head.writeUInt16BE(0, 8);
    head.writeUInt16BE(1, 10);
    head.writeUInt16BE(480, 12);
    const chunk = Buffer.alloc(8);
    chunk.write("MTrk", 0, "latin1");
    chunk.writeUInt32BE(track.length, 4);
    return Buffer.concat([head, chunk, track]);
  }

  const pending = (files: Record<string, Buffer>) =>
    asMock(ContentLibraryHelper.readPending).mock.mockImplementation(async (_id: string, name: string) =>
      files[name] ? { buffer: files[name], contentType: "application/octet-stream" } : null);

  function submitWith(names: string[], detail: Record<string, unknown>) {
    const r = repos({ assetFile: { loadBySubmission: mock.fn(async () => names.map((name) => ({ name, sizeBytes: 100, action: "add" }))) } });
    const sub: Submission = { id: "sub00000001", assetId: "asset000001", status: "draft", submittedBy: "user0000001", payload: { ...payload, detail: { writer: "Anon", certified: true, ...detail } } };
    return SubmissionHelper.submit(r, sub, asset).then((result) => ({ result, notes: r.submission.update.mock.calls[0]?.arguments[1].payload.qualityDetail.notes }));
  }

  it("notes a MIDI whose estimated key disagrees with songKey", async () => {
    pending({ "tune.mid": midi() });
    const { result, notes } = await submitWith(["tune.mid"], { chordPro: "Verse 1\n[D]Sing", songKey: "D" });
    assert.deepEqual(result, { ok: true, value: { status: "pending" } });
    assert.equal(notes, `${baseNotes}; MIDI sounds like C, song key is D`);
  });

  it("notes an ABC whose K: header disagrees with the ChordPro {key:}", async () => {
    pending({ "tune.abc": Buffer.from("X:1\nT:Hymn\nK:G\nGABc|") });
    const { notes } = await submitWith(["tune.abc"], { chordPro: "{key: A}\n\nVerse 1\n[A]Sing", songKey: "D" });
    assert.equal(notes, `${baseNotes}; ABC is in G, chart key is A`);
  });

  it("falls back to songKey when the ChordPro declares no key, and stays silent when the keys agree", async () => {
    pending({ "tune.mid": midi(), "tune.abc": Buffer.from("X:1\nK:C\n") });
    const { notes } = await submitWith(["tune.mid", "tune.abc"], { chordPro: "Verse 1\n[C]Sing", songKey: "C" });
    assert.equal(notes, baseNotes);
  });

  it("never blocks: an unreadable tune, a missing object or a missing key just produce no note", async () => {
    pending({ "tune.mid": Buffer.from("junk") });
    assert.equal((await submitWith(["tune.mid"], { chordPro: "[D]x", songKey: "D" })).notes, baseNotes);
    pending({});
    assert.equal((await submitWith(["tune.abc"], { chordPro: "[D]x", songKey: "D" })).notes, baseNotes);
    pending({ "tune.mid": midi() });
    assert.equal((await submitWith(["tune.mid"], { chordPro: "[D]x" })).notes, baseNotes);
  });

  it("does not read pending objects when no tune was submitted", async () => {
    await submitWith(["demoAudio.mp3"], { chordPro: "[D]x", songKey: "D", recordingOwned: true });
    assert.equal(ContentLibraryHelper.readPending.mock.callCount(), 0);
  });
});

describe("SubmissionHelper proposal types", () => {
  beforeEach(() => clearAllMocks());
  const newAsset: Asset = { id: "asset000001", assetType: "song", publisherUserId: "user0000001" };
  const publishedAsset: Asset = { id: "asset000001", assetType: "song", publisherUserId: "user0000001", status: "published", publishedSubmissionId: "sub00000000" };
  const draft = (extra: Submission = {}): Submission => ({ id: "sub00000001", assetId: "asset000001", status: "draft", submittedBy: "user0000001", payload, ...extra });

  it("stores the resolved type on the draft row", async () => {
    const r = repos();
    await SubmissionHelper.createDraft(r, au, { assetType: "song", payload });
    assertCalledWithArgs(r.submission.create, objectContaining({ type: "new" }));
    r.asset.loadById.mock.mockImplementationOnce(async () => (publishedAsset));
    await SubmissionHelper.createDraft(r, au, { assetId: "asset000001", payload, note: "fixed the bridge chords" });
    assertLastCalledWith(r.submission.create, objectContaining({ type: "correction" }));
    assert.equal(SubmissionHelper.typeOf({ type: "removal" }, publishedAsset), "removal");
  });

  it("looks the parent song up for a translation, defaults the relation label and stores the type", async () => {
    const r = repos({ asset: { loadById: mock.fn(async () => ({ id: "asset000009", status: "published", language: "English" })) } });
    const sub = draft({ payload: { ...payload, language: "Spanish", detail: { ...payload.detail, translator: "Ana", parentSongId: "asset000009" } } });
    assert.deepEqual(await SubmissionHelper.submit(r, sub, newAsset), { ok: true, value: { status: "pending" } });
    assertCalledWith(r.asset.loadById, "asset000009");
    assertCalledWithArgs(r.submission.update, "sub00000001", objectContaining({ type: "translation", payload: objectContaining({ type: "translation", detail: objectContaining({ relationLabel: "Translation (Spanish)" }) }) }));
  });

  it("blocks a translation into the parent's language and an arrangement of a song that is not in the library, with plain messages", async () => {
    const r = repos({ asset: { loadById: mock.fn(async () => ({ id: "asset000009", status: "published", language: "English" })) } });
    const same = draft({ payload: { ...payload, type: "translation", language: "English", detail: { ...payload.detail, translator: "Ana", parentSongId: "asset000009" } } });
    assertObjectContains(await SubmissionHelper.submit(r, same, newAsset), { status: 400, error: "A translation must be in a different language from the original (English)" });
    r.asset.loadById.mock.mockImplementationOnce(async () => (undefined));
    const orphan = draft({ payload: { ...payload, type: "arrangement", detail: { ...payload.detail, arranger: "Bo", parentSongId: "gone" } } });
    assertObjectContains(await SubmissionHelper.submit(r, orphan, newAsset), { status: 400, error: "The original song is not in the library" });
    const nameless = draft({ payload: { ...payload, type: "arrangement", detail: { ...payload.detail, parentSongId: "asset000009" } } });
    assertObjectContains(await SubmissionHelper.submit(r, nameless, newAsset), { status: 400, error: "Arranger is required for an arrangement" });
    assert.equal(r.submission.submit.mock.callCount(), 0);
  });

  it("lets the uploader translate a song whose license keeps derivatives with the writer, and still refuses everyone else and every arrangement", async () => {
    const msg = "The original's license does not allow translations or arrangements";
    const parent = { id: "asset000009", status: "published", language: "English", license: "larry-holder", publisherUserId: "user0000001" };
    const r = repos({ asset: { loadById: mock.fn(async () => parent) } });
    const translation = draft({ payload: { ...payload, language: "Spanish", detail: { ...payload.detail, translator: "Ana", parentSongId: "asset000009" } } });
    assert.deepEqual(await SubmissionHelper.submit(r, translation, newAsset), { ok: true, value: { status: "pending" } });
    const other = draft({ submittedBy: "user0000002", payload: translation.payload });
    assertObjectContains(await SubmissionHelper.submit(r, other, newAsset), { status: 400, error: msg });
    const arrangement = draft({ payload: { ...payload, type: "arrangement", detail: { ...payload.detail, arranger: "Bo", parentSongId: "asset000009" } } });
    assertObjectContains(await SubmissionHelper.submit(r, arrangement, newAsset), { status: 400, error: msg });
    assert.equal(r.submission.submit.mock.callCount(), 1);
  });

  it("blocks a translation or arrangement when the original's license or any rights layer disallows derivatives", async () => {
    const msg = "The original's license does not allow translations or arrangements";
    const translation = draft({ payload: { ...payload, language: "Spanish", detail: { ...payload.detail, translator: "Ana", parentSongId: "asset000009" } } });
    const custom = repos({ asset: { loadById: mock.fn(async () => ({ id: "asset000009", status: "published", language: "English", license: "larry-holder" })) } });
    assertObjectContains(await SubmissionHelper.submit(custom, translation, newAsset), { status: 400, error: msg });
    const ndTune = repos({
      asset: { loadById: mock.fn(async () => ({ id: "asset000009", status: "published", language: "English", license: "PD" })) },
      song: { loadSatellite: mock.fn(async () => ({ assetId: "asset000009", rights: JSON.stringify({ text: { license: "PD" }, tune: { license: "CC-BY-ND" } }) })) }
    });
    const arrangement = draft({ payload: { ...payload, type: "arrangement", detail: { ...payload.detail, arranger: "Bo", parentSongId: "asset000009" } } });
    assertObjectContains(await SubmissionHelper.submit(ndTune, arrangement, newAsset), { status: 400, error: msg });
    assertCalledWith(ndTune.song.loadSatellite, "asset000009");
    assert.equal(custom.submission.submit.mock.callCount(), 0);
    assert.equal(ndTune.submission.submit.mock.callCount(), 0);
  });

  it("refuses a public proposal on a song whose license keeps changes with the writer, but not the writer's own", async () => {
    const msg = "This song's license keeps all changes with the writer, so it does not accept proposed edits";
    const closed = { ...publishedAsset, license: "larry-holder" };
    const r = repos();
    r.assetFile.loadBySubmission.mock.mockImplementation(async () => ([{ name: "tune.abc", sizeBytes: 10, action: "add" }]));
    const other = draft({ submittedBy: "user0000002", note: "added an ABC transcription", payload: { ...payload, license: "larry-holder", type: "additionalFile" } });
    const result = res(await SubmissionHelper.submit(r, other, closed));
    assert.equal(result.status, 400);
    assert.ok(result.errors.includes(msg));
    const own = res(await SubmissionHelper.submit(r, { ...other, submittedBy: "user0000001" }, closed));
    assert.ok(!(own.errors || []).includes(msg));
  });

  it("blocks a correction without a real note and an unmatched ChordPro bracket", async () => {
    const r = repos();
    assertObjectContains(await SubmissionHelper.submit(r, draft({ note: "typo" }), publishedAsset), { status: 400, error: "A note of at least 10 characters is required: say what changed and why" });
    const broken = draft({ note: "fixed the second verse wording", payload: { ...payload, detail: { ...payload.detail, chordPro: "Verse 1\n[G]Sing\n[C sing" } } });
    assertObjectContains(await SubmissionHelper.submit(r, broken, publishedAsset), { status: 400, error: "Unmatched bracket on line 3 — every [ needs a closing ]" });
    assert.equal(r.submission.submit.mock.callCount(), 0);
  });

  it("blocks audio without the recordingOwned attestation", async () => {
    const r = repos({ assetFile: { loadBySubmission: mock.fn(async () => [{ name: "demoAudio.mp3", sizeBytes: 100, action: "add" }]) } });
    assertObjectContains(await SubmissionHelper.submit(r, draft(), newAsset), { status: 400, error: "recordingOwned confirmation is required" });
  });

  it("checks a removal against the published payload, skips scoring, and moves it to pending", async () => {
    const r = repos({ submission: { loadById: mock.fn(async () => ({ id: "sub00000000", payload })) } });
    const sub = draft({ note: "I want this taken down, the writer asked me to", payload: { type: "removal" } });
    assert.deepEqual(await SubmissionHelper.submit(r, sub, publishedAsset), { ok: true, value: { status: "pending" } });
    assertCalledWith(r.submission.loadById, "sub00000000");
    assert.equal(QualityHelper.score.mock.callCount(), 0);
    assertCalledWith(r.submission.submit, "sub00000001", "asset000001", null);
    const changed = draft({ note: "I want this taken down, the writer asked me to", payload: { type: "removal", name: "Renamed" } });
    assertObjectContains(await SubmissionHelper.submit(r, changed, publishedAsset), { status: 400, error: "A removal request cannot change fields (name)" });
  });

  it("names the generated chart when someone tries to upload lyrics.chordpro", async () => {
    const r = repos();
    assertObjectContains(await SubmissionHelper.recordFile(r, draft(), newAsset, { name: "lyrics.chordpro", sizeBytes: 5 }), { status: 400, error: "lyrics.chordpro is generated on publish — upload ChordPro text as lyrics.cho" });
    assert.equal(res(await SubmissionHelper.storeInline(r, draft(), newAsset, "lyrics.cho", "text/plain", Buffer.from("[G]x"), "user0000001")).ok, true);
    assert.equal(res(await SubmissionHelper.storeInline(r, draft(), newAsset, "score.musicxml", "application/xml", Buffer.from("<score/>"), "user0000001")).ok, true);
  });
});

describe("SubmissionHelper reviewer edits on a song closed to community edits", () => {
  beforeEach(() => clearAllMocks());
  const msg = "This song's license keeps all changes with the writer, so it does not accept proposed edits";
  // a catalog import: no publisher, still on its seed "Imported" record, under a writer grant nobody here holds
  const imported: Asset = { id: "4iReiC4JRP8", assetType: "song", name: "God Cares For You", tags: "Praise", language: "English", license: "larry-holder", status: "published", publishedSubmissionId: "subimport01" };
  const importRecord = { id: "subimport01", note: "Imported", status: "approved", submittedBy: "seed", payload: { name: "God Cares For You", license: "larry-holder", detail: { writer: "Larry Holder", chordPro: "GodÂ’s care" } } };
  const live = { id: "4iReiC4JRP8", title: "God Cares For You", writer: "Larry Holder", licenseVersion: "permissions", chordPro: "Verse 1\nA Musical For Young Voices" };
  const fixed = { writer: "Larry Holder", chordPro: "Verse 1\n[G]God cares for you", certified: true };
  const correction = (extra: SubmissionPayload = {}): SubmissionPayload => ({ name: "God Cares For You", tags: "Praise, Provision", language: "English", license: "larry-holder", licenseVersion: "permissions", type: "correction", detail: fixed, ...extra });
  const sub = (payload: SubmissionPayload): Submission => ({ id: "sub00000001", assetId: imported.id, status: "draft", submittedBy: "admin000001", note: "replaced the scraped page with the real lyrics", payload });
  const reposFor = () => repos({ submission: { loadById: mock.fn(async () => importRecord) }, song: { loadById: mock.fn(async () => live) } });

  it("takes a reviewer's correction though the reviewer holds no grant for the song's license", async () => {
    const r = reposFor();
    assert.deepEqual(await SubmissionHelper.submit(r, sub(correction()), imported, { byReviewer: true }), { ok: true, value: { status: "pending" } });
    // the writer grant's own version survives: submit fills a default only when the payload has none
    assertObjectContains(r.submission.update.mock.calls[0].arguments[1].payload, { license: "larry-holder", licenseVersion: "permissions", tags: "Praise, Provision" });
  });

  it("still refuses the same edit from anyone else", async () => {
    const result = res(await SubmissionHelper.submit(reposFor(), sub(correction()), imported));
    assert.equal(result.status, 400);
    assert.ok(result.errors.includes(msg));
  });

  it("never lets a reviewer change the song's license or a master's license", async () => {
    const relicensed = res(await SubmissionHelper.submit(reposFor(), sub(correction({ license: "CC-BY" })), imported, { byReviewer: true }));
    assert.ok(relicensed.errors.includes("Only the writer can change a song's license"));
    assert.ok(!relicensed.errors.includes(msg));
    const r = reposFor();
    r.assetFile.loadBySubmission.mock.mockImplementation(async () => ([{ name: "demoAudio.mp3", sizeBytes: 100, action: "add" }]));
    const master = res(await SubmissionHelper.submit(r, sub(correction({ type: "additionalFile", detail: { writer: "Larry Holder", certified: true, recordingOwned: true, masterLicense: "CC-BY" } })), imported, { byReviewer: true }));
    assert.ok(master.errors.includes("Only the writer can change the master recording's license"));
  });

  it("takes a reviewer's demo recording as an additional file", async () => {
    const r = reposFor();
    r.assetFile.loadBySubmission.mock.mockImplementation(async () => ([{ name: "demoAudio.mp3", sizeBytes: 100, action: "add" }]));
    const files = correction({ type: "additionalFile", tags: "Praise", detail: { ...fixed, recordingOwned: true } });
    assert.deepEqual(await SubmissionHelper.submit(r, sub(files), imported, { byReviewer: true }), { ok: true, value: { status: "pending" } });
  });
});
