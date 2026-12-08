import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";
import * as fs from "fs";
import * as path from "path";

const CONTENT_ROOT = "http://localhost:8084/content";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
// apihelper is ESM-only; stand in a disk-backed store that mirrors its ./content layout
const resolveKey = (key: string) => path.resolve("content", key);
mock.module("@churchapps/apihelper", {
  exports: {
    FileStorageHelper: {
      store: async (key: string, _contentType: string, contents: Buffer) => {
        fs.mkdirSync(path.dirname(resolveKey(key)), { recursive: true });
        fs.writeFileSync(resolveKey(key), contents);
      },
      remove: async (key: string) => fs.unlinkSync(resolveKey(key)),
      list: async (prefix: string) => (fs.existsSync(resolveKey(prefix)) ? fs.readdirSync(resolveKey(prefix)) : [])
    }
  }
});
mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: { fileStore: "disk", contentRoot: CONTENT_ROOT, jwtSecret: "test-secret" } } });

const { ContentLibraryHelper } = await import("../helpers/ContentLibraryHelper.js");
const { audioKeysToAdd, completedPackageName, findByBase, idFromFolder, isLegacyDir, outputKeys, packageDirFrom, packageDirOf, packageFolder, packageKey, packagePath, packageRole, relativeName, slugify, songPackageDir } = await import("../helpers/PackageLayout.js");
const { isPublicDiskFilePath } = await import("../../content/helpers/PublicFileAccess.js");

const asset = { id: "testasst001", assetType: "song" };
const SUB = "testsubm001";
const pendingKey = ContentLibraryHelper.pendingKey(SUB, "demoAudio.wav");
const liveKey = ContentLibraryHelper.liveKey(asset, "sources/demoAudio.wav");

afterEach(() => {
  for (const k of [pendingKey, liveKey]) {
    try { fs.unlinkSync(path.resolve("content", k)); } catch { /* gone */ }
  }
});

describe("storage keys", () => {
  it("escapes only the characters that break a URL path in a public URL", () => {
    assert.equal(ContentLibraryHelper.publicUrl("a/Sun-C#m-144.00bpm.zip"), `${CONTENT_ROOT}/a/Sun-C%23m-144.00bpm.zip`);
    assert.equal(ContentLibraryHelper.publicUrl("a/DeToutMonC%C5%93ur_acc.mp3"), `${CONTENT_ROOT}/a/DeToutMonC%25C5%2593ur_acc.mp3`);
    assert.equal(ContentLibraryHelper.publicUrl("songs/fr/de-tout-mon-cœur-x/a b.m4a"), `${CONTENT_ROOT}/songs/fr/de-tout-mon-cœur-x/a b.m4a`);
  });

  it("derives id-keyed live keys with the package folder and flat submission-keyed pending keys", () => {
    assert.equal(liveKey, "commons/assets/song/testasst001/sources/demoAudio.wav");
    assert.equal(ContentLibraryHelper.liveKey({ id: "x", assetType: "freeshow/template" }, "content.fstemplate"), "commons/assets/freeshow/template/x/content.fstemplate");
    assert.equal(pendingKey, "commons/pending/testsubm001/demoAudio.wav");
  });

  it("places a flat song file by role: song.json at the root, what no tool rebuilds in sources/, the master in sources/master/, generated ones in output/composition/", () => {
    for (const upload of [
      "demoAudio.wav", "sheetPdf.pdf", "stemsZip.zip", "tune.mid", "tune.abc", "score.musicxml", "lyrics.cho", "lyrics.chordpro", "cover.webp", "art.png", "timing.json"
    ]) assert.equal(packagePath("song", upload), `sources/${upload}`);
    assert.equal(packagePath("song", "song.json"), "song.json");
    assert.equal(packagePath("song", "master.wav"), "sources/master/master.wav");
    assert.equal(packagePath("song", "accompaniment.mp3"), "sources/extra/accompaniment.mp3");
    assert.equal(packageRole("songs/en/x-testasst001/sources/extra/accompaniment.mp3"), "accompaniment");
    for (const derived of ["slides.json", "chart.chordpro", "chart.pdf", "attribution.txt", "duration.json", "cover-thumb.webp", "sources.txt"]) assert.equal(packagePath("song", derived), `output/composition/${derived}`);
    assert.equal(packagePath("song", "art-thumb.webp"), "output/composition/cover-thumb.webp");
    assert.equal(packagePath("song", "manifest.json"), "manifest.json");
  });

  it("keeps the masters/derivatives placement inside a pre-2026-09 package", () => {
    for (const master of ["song.json", "lyrics.chordpro", "cover.webp", "art.png", "art.jpeg"]) assert.equal(packagePath("song", master, true), `masters/${master}`);
    for (const derived of [
      "slides.json", "chart.chordpro", "chart.pdf", "attribution.txt", "duration.json", "cover-thumb.webp", "timing.json", "sources.txt"
    ]) assert.equal(packagePath("song", derived, true), `derivatives/${derived}`);
    assert.equal(packagePath("song", "art-thumb.webp", true), "derivatives/cover-thumb.webp");
    assert.equal(packagePath("song", "manifest.json"), "manifest.json");
    // already placed names and other asset types are left alone
    assert.equal(packagePath("song", "masters/score.musicxml"), "masters/score.musicxml");
    assert.equal(packagePath("freeshow/template", "content.fstemplate"), "content.fstemplate");
    assert.equal(packagePath("freeshow/template", "thumb.png"), "thumb.png");
  });

  it("finds the live file a flat name refers to by basename, across folders and the thumb rename", () => {
    const live = [{ id: "a", name: "derivatives/score.musicxml" }, { id: "b", name: "derivatives/cover-thumb.webp" }, { id: "c", name: "sources/demoAudio.mp3" }];
    assert.equal(findByBase(live, "song", "score.musicxml")?.id, "a");
    assert.equal(findByBase(live, "song", "art-thumb.webp")?.id, "b");
    assert.equal(findByBase(live, "song", "demoAudio.mp3")?.id, "c");
    assert.equal(findByBase(live, "song", "tune.abc"), undefined);
    assert.equal(findByBase([{ id: "t", name: "content.fstemplate" }], "freeshow/template", "content.fstemplate")?.id, "t");
  });

  it("serves live keys publicly and never anything under pending", () => {
    assert.equal(isPublicDiskFilePath(`/${liveKey}`), true);
    assert.equal(isPublicDiskFilePath(`/${pendingKey}`), false);
    assert.equal(isPublicDiskFilePath("/commons/pending/../assets/song/x/y.mp3"), false);
  });

  it("maps live files to role → public URL; the keys are roles, only the path carries the folder", () => {
    const urls = ContentLibraryHelper.fileUrls(asset, [{ name: "sources/tune.abc" }, { name: "sources/demoAudio.wav" }, { name: "derivatives/cover-thumb.webp" }], "commons/writers/a.jpg");
    assert.deepEqual(urls, {
      abc: `${CONTENT_ROOT}/commons/assets/song/testasst001/sources/tune.abc`,
      demoAudio: `${CONTENT_ROOT}/commons/assets/song/testasst001/sources/demoAudio.wav`,
      thumb: `${CONTENT_ROOT}/commons/assets/song/testasst001/derivatives/cover-thumb.webp`,
      portrait: `${CONTENT_ROOT}/commons/writers/a.jpg`
    });
    // a legacy flat name still resolves the same role
    assert.equal(ContentLibraryHelper.fileUrls(asset, [{ name: "art-thumb.webp" }]).thumb, `${CONTENT_ROOT}/commons/assets/song/testasst001/art-thumb.webp`);
  });

  it("names the package derivatives by basename in any folder and lets the freshest file win a shared role", () => {
    const urls = ContentLibraryHelper.fileUrls(asset, [
      { name: "derivatives/chart.chordpro" }, { name: "masters/score.musicxml" }, { name: "derivatives/slides.json" }, { name: "derivatives/chart.pdf" }, { name: "derivatives/attribution.txt" }, { name: "derivatives/cover-thumb.webp" }, { name: "derivatives/duration.json" }, { name: "derivatives/timing.json" }
    ]);
    assert.deepEqual(Object.keys(urls).sort(), [
      "attribution", "chart", "chartPdf", "duration", "score", "slides", "thumb", "timing"
    ]);
    assert.equal(urls.chart, `${CONTENT_ROOT}/commons/assets/song/testasst001/derivatives/chart.chordpro`);
    assert.equal(urls.score, `${CONTENT_ROOT}/commons/assets/song/testasst001/masters/score.musicxml`);
    // masters/lyrics.chordpro is rewritten on every publish, so it outranks the pipeline chart whatever the listing order
    const both = ContentLibraryHelper.fileUrls(asset, [{ name: "derivatives/chart.chordpro" }, { name: "masters/lyrics.chordpro" }]);
    assert.ok(both.chart.includes("/masters/lyrics.chordpro"));
    assert.equal(ContentLibraryHelper.role("derivatives/chart.pdf"), "chartPdf");
    assert.equal(ContentLibraryHelper.role("sources/tune.abc"), "abc");
    assert.equal(ContentLibraryHelper.role("masters/song.json"), "song");
    assert.equal(ContentLibraryHelper.role("manifest.json"), "manifest");
  });

  it("a harvested writer recording named song.mp3 is the demo, not the package record", () => {
    assert.equal(packageRole("sources/master/song.mp3"), "demoAudio");
    assert.equal(packageRole("masters/song.json"), "song");
    const urls = ContentLibraryHelper.fileUrls(asset, [
      { name: "songs/en/x-testasst001/sources/master/song.mp3" },
      { name: "songs/en/x-testasst001/masters/song.json" }
    ]);
    assert.match(urls.demoAudio, /\/sources\/master\/song\.mp3$/);
    assert.match(urls.song, /\/masters\/song\.json$/);
  });

  it("registers titled stems zips and sidecars from an output/audio listing, skipping ones already live", () => {
    const dir = "songs/en/gods-love-outpoured-0iO4XfQPq7T";
    const listed = [
      `${dir}/output/audio/God's Love Outpoured-God's Love Outpoured-D-112.00bpm.zip`,
      "instrumental.m4a",
      "commons/songs/en/gods-love-outpoured-0iO4XfQPq7T/output/audio/preview.m4a",
      "slides.json"
    ];
    assert.deepEqual(audioKeysToAdd(dir, listed, [`${dir}/output/audio/preview.m4a`]), [
      `${dir}/output/audio/God's Love Outpoured-God's Love Outpoured-D-112.00bpm.zip`,
      `${dir}/output/audio/instrumental.m4a`
    ]);
  });

  it("completes catalog keys MySQL truncated at varchar(100) so fileUrls roles and URLs are the real files", () => {
    const dir = "songs/en/public-domain/here-o-my-lord-i-see-thee-face-to-face-5_NL8Xr-icD";
    assert.equal(completedPackageName(`${dir}/derivatives/attribution.tx`), `${dir}/derivatives/attribution.txt`);
    assert.equal(completedPackageName(`${dir}/derivatives/cover-thumb.we`), `${dir}/derivatives/cover-thumb.webp`);
    assert.equal(packageRole(`${dir}/derivatives/attributi`), "attribution");
    assert.equal(packageRole(`${dir}/derivatives/duration.`), "duration");
    assert.equal(packageRole(`${dir}/derivatives/sl`), "slides");
    assert.equal(packageRole(`${dir}/derivatives/at`), "attribution");
    assert.equal(packageRole(`${dir}/derivatives/chart.`), "chart");
    assert.equal(packageRole("songs/en/all-of-my-heart-2FCCvjupEKe/sources/extra/AllOfMyHeart2021_acc.mp3"), "AllOfMyHeart2021_acc");
    assert.equal(completedPackageName("songs/en/x/output/composition/score.mid"), "songs/en/x/output/composition/score.mid");
    const urls = ContentLibraryHelper.fileUrls(asset, [
      { name: `${dir}/derivatives/attribution.tx` },
      { name: `${dir}/derivatives/duration.` },
      { name: `${dir}/derivatives/sl` },
      { name: `${dir}/derivatives/chart.` }
    ]);
    assert.deepEqual(Object.keys(urls).sort(), ["attribution", "chart", "duration", "slides"]);
    assert.equal(urls.attribution, `${CONTENT_ROOT}/commons/${dir}/derivatives/attribution.txt`);
    assert.equal(urls.slides, `${CONTENT_ROOT}/commons/${dir}/derivatives/slides.json`);
    assert.equal(urls.chart, `${CONTENT_ROOT}/commons/${dir}/derivatives/chart.chordpro`);
    assert.equal(findByBase([{ name: `${dir}/derivatives/attributi` }], "song", "attribution.txt")?.name, `${dir}/derivatives/attributi`);
  });

  it("names the pipeline stems pack by folder, not the title-BPM zip filename", () => {
    const pkg = "songs/en/all-of-my-heart-2FCCvjupEKe";
    assert.equal(packageRole(`${pkg}/output/audio/All Of My Heart-All Of My Heart-A-99.00bpm.zip`), "stemsZip");
    assert.equal(packageRole(`${pkg}/output/audio.zip`), "audioZip");
    assert.equal(packageRole("sources/stemsZip.zip"), "stemsZip");
    const urls = ContentLibraryHelper.fileUrls(asset, [
      { name: `${pkg}/output/audio/All Of My Heart-All Of My Heart-Eb-99.00bpm.zip` },
      { name: `${pkg}/output/audio/All Of My Heart-All Of My Heart-A-99.00bpm.zip` },
      { name: `${pkg}/output/audio/instrumental.m4a` },
      { name: `${pkg}/output/audio/preview.m4a` },
      { name: `${pkg}/output/audio.zip` }
    ]);
    assert.match(urls.stemsZip, /\/All Of My Heart-All Of My Heart-Eb-99\.00bpm\.zip$/);
    assert.doesNotMatch(urls.stemsZip, /-A-99\.00bpm\.zip$/); // first zip wins when two keys exist
    assert.match(urls.instrumental, /\/instrumental\.m4a$/);
    assert.match(urls.preview, /\/preview\.m4a$/);
    assert.match(urls.audioZip, /\/output\/audio\.zip$/);
    assert.ok(!("All Of My Heart-All Of My Heart-A-99.00bpm" in urls));
  });
});

describe("package layout keys", () => {
  const PKG = "songs/en/amazing-grace-YxPfAFYWOaG";
  const OLD = "songs/en/public-domain/amazing-grace-YxPfAFYWOaG";

  it("slugifies titles the way the content repo does and freezes <slug>-<id> with the id as the last 11 characters", () => {
    assert.equal(slugify("Amazing Grace"), "amazing-grace");
    assert.equal(slugify("Ach Gott, vom Himmel Sieh’ Darein"), "ach-gott-vom-himmel-sieh-darein");
    assert.equal(slugify("O God, Our Help / in Ages Past!"), "o-god-our-help-in-ages-past");
    assert.equal(slugify("Señor, ¿quién entrará?"), "señor-quién-entrará");
    assert.equal(slugify(""), "untitled");
    assert.equal(packageFolder("Amazing Grace", "YxPfAFYWOaG"), "amazing-grace-YxPfAFYWOaG");
    // ids may begin with "-" or "_": never split on the dash
    assert.equal(packageFolder("Come, Thou Fount", "-444poRqpG_"), "come-thou-fount--444poRqpG_");
    assert.equal(idFromFolder("come-thou-fount--444poRqpG_"), "-444poRqpG_");
    assert.equal(idFromFolder("amazing-grace-YxPfAFYWOaG"), "YxPfAFYWOaG");
    assert.equal(idFromFolder("amazing-grace"), null);
  });

  it("derives a new song's package dir from language and title — the license is mutable, so it is not in the path", () => {
    assert.equal(songPackageDir({ id: "YxPfAFYWOaG", name: "Amazing Grace", language: "English" }), PKG);
    assert.equal(songPackageDir({ id: "-444poRqpG_", name: "Bleib bei uns", language: "German" }), "songs/de/bleib-bei-uns--444poRqpG_");
    // unknown language still yields a stable folder rather than throwing
    assert.equal(songPackageDir({ id: "abcdefghijk", name: "X", language: "Klingon" }), "songs/klingon/x-abcdefghijk");
    assert.equal(isLegacyDir(PKG), false);
    assert.equal(isLegacyDir(OLD), true);
    assert.equal(isLegacyDir(null), true);
  });

  it("reads the frozen package dir back from any live song file, ignoring the work's and legacy names", () => {
    assert.equal(packageDirOf(`${PKG}/sources/tune.mid`), PKG);
    assert.equal(packageDirOf(`${PKG}/song.json`), PKG);
    assert.equal(packageDirOf(`${PKG}/sources/master/song.mp3`), PKG);
    assert.equal(packageDirOf(`${PKG}/output/composition/chart.pdf`), PKG);
    assert.equal(packageDirOf(`${PKG}/output/audio/Title-Title-D-99.00bpm.zip`), PKG);
    assert.equal(packageDirOf(`${OLD}/masters/song.json`), OLD);
    assert.equal(packageDirOf("songs/de/bleib-bei-uns--444poRqpG_/song.json"), "songs/de/bleib-bei-uns--444poRqpG_");
    assert.equal(packageDirOf("songs/de/wc-license/bleib-bei-uns--444poRqpG_/derivatives/timing.json"), "songs/de/wc-license/bleib-bei-uns--444poRqpG_");
    assert.equal(packageDirOf("works/amazing-grace/sources/tune.abc"), null);
    assert.equal(packageDirOf("sources/tune.mid"), null);
    assert.equal(packageDirFrom([{ name: "works/amazing-grace/sources/tune.abc" }, { name: "sources/tune.mid" }, { name: `${PKG}/song.json` }]), PKG);
    assert.equal(packageDirFrom([{ name: "sources/tune.mid" }]), null);
    // with the song id, a translation's inherited file never makes the parent's package its own
    const inherited = { name: "songs/en/amazing-grace-YxPfAFYWOaG/sources/tune.mid" };
    assert.equal(packageDirFrom([inherited], "abcdefghijk"), null);
    assert.equal(packageDirFrom([inherited, { name: "songs/es/sublime-gracia-abcdefghijk/song.json" }], "abcdefghijk"), "songs/es/sublime-gracia-abcdefghijk");
    assert.deepEqual(outputKeys(PKG, [
      `commons/${PKG}/output/composition/chart.pdf`,
      `commons/${PKG}/output/composition/LICENSE.txt`,
      `commons/${PKG}/output/composition/lead-sheet.svg`,
      `commons/${PKG}/output/audio.zip`,
      `commons/${PKG}/output/audio/preview.m4a`,
      `commons/${PKG}/output/audio/T-T-G-80.00bpm.zip`,
      "commons/songs/en/other-abcdefghijk/output/audio.zip"
    ]), [`${PKG}/output/composition/chart.pdf`, `${PKG}/output/audio.zip`, `${PKG}/output/audio/preview.m4a`, `${PKG}/output/audio/T-T-G-80.00bpm.zip`]);
    assert.equal(relativeName(`${PKG}/sources/tune.mid`), "sources/tune.mid");
    assert.equal(relativeName(`${PKG}/sources/master/master.wav`), "sources/master/master.wav");
    assert.equal(relativeName(`${OLD}/masters/art.png`), "masters/art.png");
    assert.equal(relativeName("works/amazing-grace/masters/cover.webp"), "masters/cover.webp");
    assert.equal(relativeName("sources/tune.mid"), "sources/tune.mid");
  });

  it("places a flat name inside the package and leaves catalog keys and non-song names alone", () => {
    assert.equal(packageKey(PKG, "song", "tune.abc"), `${PKG}/sources/tune.abc`);
    assert.equal(packageKey(PKG, "song", "song.json"), `${PKG}/song.json`);
    assert.equal(packageKey(PKG, "song", "lyrics.chordpro"), `${PKG}/sources/lyrics.chordpro`);
    assert.equal(packageKey(PKG, "song", "art-thumb.webp"), `${PKG}/output/composition/cover-thumb.webp`);
    assert.equal(packageKey(OLD, "song", "song.json"), `${OLD}/masters/song.json`);
    assert.equal(packageKey(OLD, "song", "art-thumb.webp"), `${OLD}/derivatives/cover-thumb.webp`);
    assert.equal(packageKey(PKG, "song", "sources/manifest.json"), `${PKG}/sources/manifest.json`);
    assert.equal(packageKey(PKG, "song", "works/amazing-grace/sources/tune.abc"), "works/amazing-grace/sources/tune.abc");
    assert.equal(packageKey(null, "song", "tune.abc"), "sources/tune.abc");
    assert.equal(packageKey(PKG, "freeshow/template", "thumb.png"), "thumb.png");
    assert.equal(packagePath("song", `${PKG}/sources/tune.abc`), `${PKG}/sources/tune.abc`);
  });

  it("serves a catalog key straight under the commons prefix and a legacy name from the id-keyed folder", () => {
    assert.equal(ContentLibraryHelper.liveKey(asset, `${PKG}/sources/tune.mid`), `commons/${PKG}/sources/tune.mid`);
    assert.equal(ContentLibraryHelper.liveKey(asset, "works/amazing-grace/sources/tune.abc"), "commons/works/amazing-grace/sources/tune.abc");
    assert.equal(ContentLibraryHelper.liveKey(asset, "sources/tune.mid"), "commons/assets/song/testasst001/sources/tune.mid");
    assert.equal(ContentLibraryHelper.packagePrefix(PKG), `commons/${PKG}`);
    const urls = ContentLibraryHelper.fileUrls(asset, [{ name: `${PKG}/sources/tune.mid` }, { name: "works/amazing-grace/sources/tune.abc" }, { name: "derivatives/slides.json" }], "commons/writers/john-newton/portrait.jpg");
    assert.deepEqual(urls, {
      midi: `${CONTENT_ROOT}/commons/${PKG}/sources/tune.mid`,
      abc: `${CONTENT_ROOT}/commons/works/amazing-grace/sources/tune.abc`,
      slides: `${CONTENT_ROOT}/commons/assets/song/testasst001/derivatives/slides.json`,
      portrait: `${CONTENT_ROOT}/commons/writers/john-newton/portrait.jpg`
    });
  });

  it("fileKey reads a registered file wherever it is, else places the name in the package, else in the legacy folder", () => {
    const own = "songs/en/amazing-grace-testasst001"; // the asset's own package: its folder ends in its id
    const files = [{ name: `${own}/song.json` }, { name: "derivatives/attribution.txt" }, { name: "works/amazing-grace/sources/tune.abc" }];
    assert.equal(ContentLibraryHelper.fileKey(asset, files, "attribution.txt"), "commons/assets/song/testasst001/derivatives/attribution.txt");
    assert.equal(ContentLibraryHelper.fileKey(asset, files, "tune.abc"), "commons/works/amazing-grace/sources/tune.abc");
    assert.equal(ContentLibraryHelper.fileKey(asset, files, "sources/manifest.json"), `commons/${own}/sources/manifest.json`);
    assert.equal(ContentLibraryHelper.fileKey(asset, [{ name: "sources/tune.mid" }], "chart.pdf"), "commons/assets/song/testasst001/derivatives/chart.pdf");
  });
});

describe("promotion and signed access", () => {
  it("copies a pending object to its live key inside the package folder and reports a missing source", async () => {
    await ContentLibraryHelper.storePending(pendingKey, "audio/wav", Buffer.from("RIFF"));
    assert.equal(await ContentLibraryHelper.exists(pendingKey), true);
    assert.equal(await ContentLibraryHelper.promote(pendingKey, liveKey), true);
    assert.equal(fs.readFileSync(path.resolve("content", liveKey)).toString(), "RIFF");
    assert.equal(await ContentLibraryHelper.promote(ContentLibraryHelper.pendingKey(SUB, "missing.wav"), liveKey), false);
    await ContentLibraryHelper.removePrefix(ContentLibraryHelper.pendingPrefix(SUB));
    assert.equal(await ContentLibraryHelper.exists(pendingKey), false);
  });

  it("removing the live prefix walks every package folder", async () => {
    const other = ContentLibraryHelper.liveKey(asset, "manifest.json");
    const derived = ContentLibraryHelper.liveKey(asset, "derivatives/slides.json");
    for (const k of [liveKey, other, derived]) await ContentLibraryHelper.store(k, "application/octet-stream", Buffer.from("x"));
    await ContentLibraryHelper.removePrefix(ContentLibraryHelper.livePrefix(asset));
    for (const k of [liveKey, other, derived]) assert.equal(await ContentLibraryHelper.exists(k), false);
  });

  it("signs pending-file urls that verify, and refuses tampered or expired ones", async () => {
    const url = await ContentLibraryHelper.signedPendingUrl(SUB, "demoAudio.wav", "http://api/");
    const { searchParams } = new URL(url);
    const exp = Number(searchParams.get("exp"));
    const sig = searchParams.get("sig") || "";
    assert.equal(url.startsWith("http://api/commons/admin/pending-files/testsubm001/demoAudio.wav?"), true);
    assert.equal(ContentLibraryHelper.verify(SUB, "demoAudio.wav", exp, sig), true);
    assert.equal(ContentLibraryHelper.verify(SUB, "other.wav", exp, sig), false);
    assert.equal(ContentLibraryHelper.verify(SUB, "demoAudio.wav", exp - 10000, sig), false);
  });

  it("preview tokens are scoped to one submission", () => {
    const token = ContentLibraryHelper.previewToken(SUB);
    assert.equal(ContentLibraryHelper.verifyPreviewToken(SUB, token), true);
    assert.equal(ContentLibraryHelper.verifyPreviewToken("other000001", token), false);
    assert.equal(ContentLibraryHelper.verifyPreviewToken(SUB, "garbage"), false);
  });

  it("the local upload target mirrors the presigned POST shape and demands auth", async () => {
    const upload = await ContentLibraryHelper.presignedUpload(SUB, "sheetPdf.pdf", "application/pdf", 1000, "http://api");
    assert.deepEqual(upload, { url: "http://api/commons/submissions/testsubm001/upload/sheetPdf.pdf", fields: {}, method: "POST", authRequired: true });
  });
});

describe("song export artifacts", () => {
  it("song.json lists uploads by role and the chordpro header agrees with the metadata", () => {
    const song = { id: "testasst001", title: "Hymn", writer: "Anon", songKey: "G", timeSignature: "3/4", meter: "8.7.8.7 D", bpm: 90, chordPro: "Verse 1\n[G]Sing", license: "WC", language: "English" };
    const json = ContentLibraryHelper.songJson(song, [{ name: "sources/demoAudio.wav" }, { name: "sources/tune.mid" }]) as Record<string, unknown>;
    assert.deepEqual(json.uploads, { demoAudio: "demoAudio.wav" }); // basename: the content repo looks in sources/<name>
    assert.equal(json.status, "approved");
    // harvested counts live in sources/hymnary.json; validate.mjs rejects them in song.json
    assert.ok(!("hymnalCount" in json));
    assert.equal((ContentLibraryHelper.songJson({ ...song, status: "unpublished" }, []) as Record<string, unknown>).status, "unpublished");
    const pkg = ContentLibraryHelper.songJson({ ...song, status: "published", confidence: "chart-only", rights: JSON.stringify({ text: { license: "WC" } }), form: null, publishedKeys: JSON.stringify(["G"]) }, []) as Record<string, unknown>;
    assertObjectContains(pkg, { status: "approved", confidence: "chart-only", rights: { text: { license: "WC" } }, publishedKeys: ["G"] });
    assert.equal(pkg.form, undefined);
    assert.equal(json.licenseVersion, undefined);
    const cc = ContentLibraryHelper.songJson({ ...song, license: "CC-BY", licenseVersion: "3.0", licenseUrl: "https://creativecommons.org/licenses/by/3.0/" }, []);
    assertObjectContains(cc, { license: "CC-BY", licenseVersion: "3.0", licenseUrl: "https://creativecommons.org/licenses/by/3.0/" });
    assert.equal(json.meter, "8.7.8.7 D");
    assert.equal(ContentLibraryHelper.renderChordpro(song), "{title: Hymn}\n{artist: Anon}\n{key: G}\n{time: 3/4}\n{tempo: 90}\n\nVerse 1\n[G]Sing\n");
  });
});
