import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";
import type { SongView } from "../models/index.js";
import { SongPackageHelper } from "../helpers/SongPackageHelper.js";
import { sectionLabel } from "../helpers/DuplicateHelper.js";
import { sectionKind } from "../helpers/SectionNames.js";

// the same examples the WorshipCommons site and the content repo test
const EXAMPLES: { headings: Record<string, Record<string, string>>; lyrics: Record<string, string[]> } =
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "section-names.examples.json"), "utf8"));

const CHART = "{title: Amazing Grace}\n{key: G}\n\nVerse 1\n[G]Amazing   grace! how [C]sweet the [G]sound,\nthat saved a wretch like [D]me!\n\nChorus\nPraise [G]God";

describe("SongPackageHelper text readers", () => {
  it("firstLine skips directives and stanza labels, strips chords and collapses whitespace", () => {
    assert.equal(SongPackageHelper.firstLine(CHART), "Amazing grace! how sweet the sound,");
    assert.equal(SongPackageHelper.firstLine("Verse 1\nAch bleib mit deiner Gnade\nBei uns"), "Ach bleib mit deiner Gnade");
    assert.equal(SongPackageHelper.firstLine(""), null);
    assert.equal(SongPackageHelper.firstLine(undefined), null);
    // writers chart sections in parentheses; "(Intro)" over a chord line is not the first sung line
    assert.equal(SongPackageHelper.firstLine("(Intro)\n[A] [D] [A]\n\n(Verse 1)\n[A]We won't go, if You're not with us"), "We won't go, if You're not with us");
  });

  it("reads parenthesised stanza labels by the text inside and never turns a sung line into a section", () => {
    assert.equal(sectionLabel("(Chorus x2)"), "Chorus x2");
    assert.equal(sectionLabel("(Intro/Instrumental)"), "Intro/Instrumental");
    assert.equal(sectionLabel("Verse 2"), "Verse 2");
    assert.equal(sectionLabel("Repeat Chorus"), "Repeat Chorus");
    assert.equal(sectionLabel("REPEAT CHORUS 1"), "REPEAT CHORUS 1");
    assert.equal(sectionLabel("Repeat after me"), null);
    assert.equal(SongPackageHelper.firstLine("Chorus\n[G] I'm [C] making melodies unto [D] You this day x3"), "I'm making melodies unto You this day");
    assert.equal(SongPackageHelper.firstLine("Verse 1\nI will sing 3x"), "I will sing");
    assert.equal(SongPackageHelper.firstLine("Verse 1\nExodus 20 and Matthew 5"), "Exodus 20 and Matthew 5");
    assert.equal(sectionLabel("[G](Hallelujah)"), null);
    assert.equal(sectionLabel("[G]When the [D]music [A]fades"), null);
    const byOurSide = "(Verse 1)\n[A]We won't go\n\n(Bridge)\n[G / D / A / Bm]\n\n[G]When the [D]music [A]fades   Still [Bm]by our side\n\n(Chorus x2)\n[G]Your love is constant";
    assert.deepEqual(SongPackageHelper.draftForm(byOurSide)?.defaultOrder, ["Verse 1", "Bridge", "Chorus x2"]);
  });

  it("reads a bare Introduction as a heading the way Intro is, and keeps longer words as lyrics", () => {
    assert.equal(sectionLabel("Introduction"), "Introduction");
    assert.equal(sectionLabel("INTRODUCTION"), "INTRODUCTION");
    assert.equal(sectionLabel("Introductory"), null);
    assert.equal(SongPackageHelper.firstLine("Introduction\n[G]Mercy and grace"), "Mercy and grace");
    assert.equal(SongPackageHelper.firstLine("Introductory line of the song"), "Introductory line of the song");
  });

  it("reads {c: …} comments, trailing colons and a number run onto the heading as labels", () => {
    assert.equal(sectionLabel("{c: Intro}"), "Intro");
    assert.equal(sectionLabel("{comment: Chorus}"), "Chorus");
    assert.equal(sectionLabel("{title: Lord on High}"), null);
    assert.equal(sectionLabel("Chorus3:"), "Chorus3");
    assert.equal(sectionLabel("Verse 1:"), "Verse 1");
    assert.equal(sectionLabel("CHORUS: (2x)"), "CHORUS (2x)");
    assert.equal(sectionLabel("Versed in love"), null);
    assert.equal(sectionLabel("Verse 1,"), "Verse 1");
    assert.equal(SongPackageHelper.firstLine("{c: Intro}\n[F] [C]\n\n{c: Chorus}\nI’m gonna [F]pra[C]ise [F]You,"), "I’m gonna praise You,");
    assert.deepEqual(SongPackageHelper.draftForm("{c: Intro}\n[F] [C]\n\n{c: Chorus}\nI’m gonna praise\n\nChorus3:\nGod of peace")?.defaultOrder, ["Intro", "Chorus", "Chorus3"]);
  });

  it("reads section headings in every song language, and leaves lyrics that resemble one", () => {
    for (const [language, headings] of Object.entries(EXAMPLES.headings)) {
      for (const [line, kind] of Object.entries(headings)) {
        assert.ok(sectionLabel(line), `${language}: ${line}`);
        assert.equal(sectionKind(line), kind, `${language}: ${line}`);
      }
    }
    for (const [language, lines] of Object.entries(EXAMPLES.lyrics)) {
      for (const line of lines) {
        assert.equal(sectionLabel(line), null, `${language}: ${line}`);
      }
    }
  });

  it("takes the first line and the form of a translated chart from its own headings", () => {
    const chart = "Introducción\n[Dm] [G]\n\nVerso 1\n[Dm]En profetas Dios habló\n\nEstribillo 1\nCoro de ángeles cantó";
    assert.equal(SongPackageHelper.firstLine(chart), "En profetas Dios habló");
    assert.deepEqual(SongPackageHelper.draftForm(chart)?.defaultOrder, ["Introducción", "Verso 1", "Estribillo 1"]);
    assert.equal(SongPackageHelper.tidyPaste("Strophe 1\nVon Propheten\nRefrén\nEr kam"), "Strophe 1\nVon Propheten\n\nRefrén\nEr kam");
  });

  it("splits a writer credit into the people it names", () => {
    assert.deepEqual(SongPackageHelper.writerNames("Words by Joy Marquéz • Music by Doug Gregan"), ["Joy Marquéz", "Doug Gregan"]);
    assert.deepEqual(SongPackageHelper.writerNames("Wendell Salumbides, Jessa Bonita & Joycey de Leon"), ["Wendell Salumbides", "Jessa Bonita", "Joycey de Leon"]);
    assert.deepEqual(SongPackageHelper.writerNames("Words and music by Ann Lee"), ["Ann Lee"]);
    assert.deepEqual(SongPackageHelper.writerNames("Johann Bach and Anand Band"), ["Johann Bach", "Anand Band"]);
  });

  it("turns a chords-over-lyrics chart into inline ChordPro", () => {
    // monospaced: each chord lands on the word under its column
    assert.equal(SongPackageHelper.inlineChordLines("    G          C        G\nAmazing grace, how sweet the sound"), "[G]Amazing grace, [C]how [G]sweet the sound");
    // a proportional-font paste leaves the chord row wider than the words: columns scale, trailing periods drop
    const pasted = SongPackageHelper.inlineChordLines("                                                              Am.   Gsus   C\nPraise God from whom all  bless-ings flow");
    assert.equal(pasted, "Praise God from whom all  [Am]bless-ings [Gsus] [C]flow");
    // a progression with bar lines, or a chord row with no words under it, keeps its place and brackets its chords
    assert.equal(SongPackageHelper.inlineChordLines("Intro\nF  |  Gsus  |  C\nPraise Him"), "Intro\n[F] [Gsus] [C]\nPraise Him");
    assert.equal(SongPackageHelper.inlineChordLines("Intro\nC\n\nVerse 1"), "Intro\n[C]\n\nVerse 1");
    // lyrics that merely contain chord-like words, and ChordPro already inline, are untouched
    assert.equal(SongPackageHelper.inlineChordLines("A Mighty Fortress\n[G]Holy, [C]holy"), "A Mighty Fortress\n[G]Holy, [C]holy");
    assert.equal(SongPackageHelper.firstLine(SongPackageHelper.inlineChordLines("Intro\nC\n\nVerse 1\n   Am   C\nPraise God from whom")), "Praise God from whom");
  });

  it("tidies paste artifacts: double spacing, bracketed notes, copyright lines", () => {
    assert.equal(SongPackageHelper.tidyPaste("Line one\n\nLine two\n \n\n\nChorus one\n\nChorus two"), "Line one\nLine two\n\nChorus one\nChorus two");
    // normal stanzas keep their spacing
    assert.equal(SongPackageHelper.tidyPaste("A\nB\n\n\nC"), "A\nB\n\n\nC");
    assert.equal(SongPackageHelper.tidyPaste("[Bb]all of my [F]heart.\n\n[Flute Solo]\n\n[F]  [C]\n[Eb]\n\n[©1994 LAMPSongs - Words & Music by X]"), "[Bb]all of my [F]heart.\n\n{c: Flute Solo}\n\n[F]  [C]\n[Eb]\n");
  });

  it("reads [2x] as a repeat mark and splits a heading with no blank line above it", () => {
    assert.equal(SongPackageHelper.tidyPaste("[C]The Great I Am [2x]\n[Am] [F] [2x]"), "[C]The Great I Am (2x)\n[Am] [F] (2x)");
    const run = "Verse 1,\n  [E]You share my grief\n  [E]Companions on the road\nChorus\n  Didn't our hearts\nVerse 2\n  [E]You change my heart";
    assert.deepEqual(SongPackageHelper.draftForm(SongPackageHelper.tidyPaste(run))?.defaultOrder, ["Verse 1", "Chorus", "Verse 2"]);
    // a lyric that opens on a heading word, or a heading right under another, stays where it is
    assert.equal(SongPackageHelper.tidyPaste("[G]Down by the river\nBridge of sighs we cross\nIntro\nVerse 1\nWords"), "[G]Down by the river\nBridge of sighs we cross\n\nIntro\nVerse 1\nWords");
  });

  it("splits a heading from the chords on its line and capitalises a lowercase slash bass", () => {
    assert.equal(SongPackageHelper.tidyPaste("Intro: [G] [D] - [C/a] [G]\n\nVerse:\n[C2]Father of [D/G   G]lights"), "{c: Intro}\n[G] [D] [C/A] [G]\n\nVerse:\n[C2]Father of [D/G   G]lights");
    assert.equal(SongPackageHelper.tidyPaste("TAG OUT: (2x)   E/g#  A  B  E"), "{c: TAG OUT (2x)}\n[E/G#] [A] [B] [E]");
    assert.equal(SongPackageHelper.tidyPaste("INTRO:  E  B – (C#m) (Bsus/e  E) | A"), "{c: INTRO}\n[E] [B] [C#m] [Bsus/E] [E] [A]");
    assert.equal(SongPackageHelper.tidyPaste("[C/a]Grace and [Bsus/e E]love"), "[C/A]Grace and [Bsus/E E]love");
    // run on from a lyric, it still starts its own stanza, and the form map names it
    const chart = SongPackageHelper.tidyPaste("Bridge:\n[A]Father of life\nSolo: D D/E- E | Bm7 E");
    assert.equal(chart, "Bridge:\n[A]Father of life\n\n{c: Solo}\n[D] [D/E] [E] [Bm7] [E]");
    assert.deepEqual(SongPackageHelper.draftForm(chart)?.defaultOrder, ["Bridge", "Solo"]);
    // words after the colon are a sung line
    assert.equal(SongPackageHelper.tidyPaste("Chorus: Amazing grace"), "Chorus: Amazing grace");
    // the heading in brackets of its own
    assert.equal(SongPackageHelper.tidyPaste("[Intro:]  [D - D] | [D/G - D/G]\n{c: Verse: (2x)}"), "{c: Intro}\n[D] [D] [D/G] [D/G]\n\n{c: Verse: (2x)}");
    assert.equal(SongPackageHelper.tidyPaste("[Solo:] [D - D/G] | [D- D/G]"), "{c: Solo}\n[D] [D/G] [D] [D/G]");
    // a {c:} label straight under a chord line starts its own stanza, so the form map keeps it
    const solo = SongPackageHelper.tidyPaste("{c: Bridge:}\n[D]How beautiful\n\n[Solo:] [D - D/G]\n{c: Verse:}\n\nAt Your [Bm]voice");
    assert.deepEqual(SongPackageHelper.draftForm(solo)?.defaultOrder, ["Bridge", "Solo", "Verse"]);
  });

  it("spreads a chord row typed inside one bracket over the words after it", () => {
    assert.equal(SongPackageHelper.inlineChordLines("[C                     Emaj] To live amongst us"), "[C]To live [Emaj]amongst us");
    assert.equal(SongPackageHelper.inlineChordLines("[Emaj       Amin]Oh Emmanuel"), "[Emaj]Oh [Amin]Emmanuel");
    // a single-spaced pair stays one bracket
    assert.equal(SongPackageHelper.inlineChordLines("[Am7 - C2]Holy"), "[Am7 - C2]Holy");
    // indentation goes once chord rows are placed
    assert.equal(SongPackageHelper.inlineChordLines("Chorus\n\tDidn't [C#m]our hearts\n        [E]You spoke"), "Chorus\nDidn't [C#m]our hearts\n[E]You spoke");
    // "(2x)" after a chord-only intro is not the first line
    assert.equal(SongPackageHelper.firstLine("{c: Intro}\n[Am] [F] (2x)\n\n{c: Verse 1}\n[Am]He was conceived"), "He was conceived");
  });

  it("drops a first line that only repeats the title", () => {
    assert.equal(SongPackageHelper.dropTitleLine("LORD ON HIGH\n\nVERSE 1:\nWhom have I", "Lord on High"), "VERSE 1:\nWhom have I");
    assert.equal(SongPackageHelper.dropTitleLine("Lord on high You are everlasting", "Lord on High"), "Lord on high You are everlasting");
    assert.equal(SongPackageHelper.dropTitleLine("{c: WINGS OF THE WIND}\n\n{c: Verse}\n[D]Oh Lord my God", "Wings of the Wind"), "{c: Verse}\n[D]Oh Lord my God");
    assert.equal(SongPackageHelper.dropTitleLine("{c: Chorus}\n[D]Wings of the wind", "Wings of the Wind"), "{c: Chorus}\n[D]Wings of the wind");
  });

  it("drops a credit and scripture preamble, and only that, from the top", () => {
    const ref = "2 Cor. 3; Col. 1";
    assert.equal(SongPackageHelper.dropPreamble("By Amy Denson\nScripture references: \n2 Cor. 3; Col. 1\n\n{c: Verse 1}\n\n[D]Father", "Amy Denson", ref), "{c: Verse 1}\n\n[D]Father");
    assert.equal(SongPackageHelper.dropPreamble("(Matt Burmeister, Braylen Burmeister 2026)\n\nIntro  E  E4\n\nVerse 1", "Matt Burmeister", null), "Intro  E  E4\n\nVerse 1");
    assert.equal(SongPackageHelper.dropPreamble("By Amy Denson\n\nScripture Reference: Psalm 69\n\n\n{c: Verse 1}", "Amy Denson", "Psalm 69"), "{c: Verse 1}");
    // a sung first line stays, and so does anything after it
    assert.equal(SongPackageHelper.dropPreamble("By the waters of Babylon\nBy Amy Denson", "Amy Denson", null), "By the waters of Babylon\nBy Amy Denson");
  });

  it("closes up a double-spaced chart that {c:} labels, whatever its gaps", () => {
    const chart = "{c: Verse 1}\n\n\nMay [C]Your salvation\n\n\nFor [C]You have heard\n\n\n\n{c: Chorus}\n\nYou who seek\n\n\nAnd praise the name\n\n\n{c: Verse 2}\n\n\nFor [C]God will save";
    assert.equal(SongPackageHelper.tidyPaste(chart), "{c: Verse 1}\nMay [C]Your salvation\nFor [C]You have heard\n\n{c: Chorus}\nYou who seek\nAnd praise the name\n\n{c: Verse 2}\nFor [C]God will save");
    // an outro typed single-spaced, and a section of real stanzas, stay as typed
    const mixed = "{c: Verse 1}\n\n[D]Father look down\n\n[D]May we find favor\n\n\n{c: Chorus}\nOne\nTwo\n\nThree\nFour\n\n{c: Outro}\n\nAdonai, reign\nOh Adonai\n";
    assert.equal(SongPackageHelper.tidyPaste(mixed), "{c: Verse 1}\n[D]Father look down\n[D]May we find favor\n\n{c: Chorus}\nOne\nTwo\n\nThree\nFour\n\n{c: Outro}\n\nAdonai, reign\nOh Adonai\n");
  });

  it("takes the first line with words, past vocalise over the intro", () => {
    assert.equal(SongPackageHelper.firstLine("INTRO\n[Cmaj7]  Ooh,  [A7sus2]    ooh\n\nVERSE 1\n[Cmaj7] Restore my soul"), "Restore my soul");
    assert.equal(SongPackageHelper.firstLine("Oh Lord my God"), "Oh Lord my God");
  });

  it("reads a colon-less instrumental heading, bracket-edge spaces, and a cue in brackets after the words", () => {
    assert.equal(SongPackageHelper.tidyPaste("Intro  E  E4  E  E4"), "{c: Intro}\n[E] [E4] [E] [E4]");
    assert.equal(SongPackageHelper.tidyPaste("Verse 1"), "Verse 1");
    assert.equal(SongPackageHelper.tidyPaste("[ A7sus2] And take control\n[F ]  Ooh"), "[A7sus2] And take control\n[F]  Ooh");
    assert.equal(SongPackageHelper.tidyPaste("And praise the name of [G] Jesus with [A] song [Ends on A Major]"), "And praise the name of [G] Jesus with [A] song\n(Ends on A Major)");
    // chord pairs and odd chord spellings at a line's end stay chords
    assert.equal(SongPackageHelper.tidyPaste("within our [Es4 E] hearts [G - D/F# - G/E]"), "within our [Es4 E] hearts [G - D/F# - G/E]");
  });

  it("hasChords needs a bracketed chord, not any bracket", () => {
    assert.equal(SongPackageHelper.hasChords(CHART), true);
    assert.equal(SongPackageHelper.hasChords("Verse 1\nSing [x2] loudly"), false);
    assert.equal(SongPackageHelper.hasChords("Verse 1\nSing [Bb7]loudly"), true);
  });

  it("drafts a form map from the stanza labels", () => {
    assert.deepEqual(SongPackageHelper.draftForm(CHART), { status: "draft", sections: [{ label: "Verse 1", lyric: 1 }, { label: "Chorus", lyric: 2 }], defaultOrder: ["Verse 1", "Chorus"] });
    assert.equal(SongPackageHelper.draftForm(""), null);
  });

  it("reads the scripture book off a reference", () => {
    assert.equal(SongPackageHelper.scriptureBook("Rom 8:14-17"), "Rom");
    assert.equal(SongPackageHelper.scriptureBook("1 John 4:7"), "1 John");
    assert.equal(SongPackageHelper.scriptureBook("Johannes 15,10"), "Johannes");
    assert.equal(SongPackageHelper.scriptureBook("Psalm 46"), "Psalm");
    assert.equal(SongPackageHelper.scriptureBook(""), null);
  });
});

describe("SongPackageHelper.baseConfidence", () => {
  it("follows the score source, then the chords", () => {
    assert.equal(SongPackageHelper.baseConfidence({ hasScore: true, scoreSource: "master", hasChords: true }), "score");
    assert.equal(SongPackageHelper.baseConfidence({ hasScore: true, scoreSource: "abc", hasChords: false }), "score");
    assert.equal(SongPackageHelper.baseConfidence({ hasScore: true, scoreSource: "midi", hasChords: false }), "generated-from-midi");
    assert.equal(SongPackageHelper.baseConfidence({ hasScore: false, scoreSource: "abc", hasChords: true }), "chart-only");
    assert.equal(SongPackageHelper.baseConfidence({ hasScore: false, hasChords: false }), "lyrics-only");
    assert.equal(SongPackageHelper.normalizeConfidence("proofread-score"), "score");
    assert.equal(SongPackageHelper.normalizeConfidence("converted-from-abc"), "score");
    assert.equal(SongPackageHelper.normalizeConfidence("sunday-ready"), "sunday-ready");
  });
});

// hasChords and featured come back from MySQL as tinyints, which SongView types as booleans
const row = (): SongView => Object.assign<SongView, { hasChords: number; featured: number }>({
  id: "song0000001",
  title: "Amazing Grace",
  writer: "John Newton",
  year: 1779,
  language: "English",
  license: "PD",
  licenseVersion: null,
  status: "published",
  themes: "Grace,Salvation",
  meter: "CM",
  scripture: "Eph 2:8",
  songKey: "G",
  hymnalCount: 1200,
  rank: 70,
  portraitKey: "commons/writers/n.jpg",
  qualityScore: 88,
  qualityDetail: "{}",
  proAnswer: "no",
  submittedBy: "u1",
  confidence: "converted-from-abc",
  firstLine: "Amazing grace! how sweet the sound,",
  tune: null,
  recommendedKey: null,
  singTimeSeconds: 150,
  rights: JSON.stringify({ text: { license: "PD" }, tune: { license: "PD" }, arrangement: null, recording: null, artwork: null }),
  form: JSON.stringify({ status: "draft", sections: [{ label: "Verse 1", lyric: 1 }], defaultOrder: ["Verse 1"] }),
  publishedKeys: JSON.stringify(["G", "F"]),
  listenedKeys: null,
  scoreSource: "abc",
  recommendedKeyReason: null,
  sundayReadyBy: null,
  sundayReadyAt: null
}, { hasChords: 1, featured: 1 });
const URLS = { score: "u/score.musicxml", slides: "u/slides.json", timing: "u/timing.json", attribution: "u/attribution.txt" };

const pack = (id: string, slug: string) => `https://content.churchapps.org/commons/songs/en/${slug}-${id}`;

describe("SongPackageHelper.listRow", () => {
  it("keeps library fields and replaces package URLs with a directory and booleans", () => {
    const id = "song0000001";
    const base = pack(id, "amazing-grace");
    const full = SongPackageHelper.summary({
      ...row(),
      writerBio: "A paragraph copied onto every song by this writer.",
      licenseUrl: "https://example.com/license",
      timeSignature: "3/4",
      relationLabel: "Translation"
    }, {
      chart: `${base}/output/composition/chart.chordpro`,
      score: `${base}/output/composition/score.musicxml`,
      attribution: `${base}/output/composition/attribution.txt`,
      song: `${base}/song.json`,
      thumb: `${base}/output/composition/cover-thumb.webp`,
      cover: `${base}/sources/cover.webp`,
      portrait: "https://content.churchapps.org/commons/writers/john-newton/portrait.jpg",
      midi: `${base}/sources/tune.mid`,
      demoAudio: `${base}/sources/master/song.mp3`,
      "Amazing Grace-pack": `${base}/output/audio/Amazing-Grace.zip`
    });
    const list = SongPackageHelper.listRow(full);
    assertObjectContains(list, {
      title: full.title,
      firstLine: full.firstLine,
      hasScore: true,
      confidence: "score",
      rank: 70,
      packageDir: "songs/en/amazing-grace-song0000001",
      hasCover: true,
      hasMidi: true,
      hasDemo: true,
      hasStems: true,
      portrait: "writers/john-newton/portrait.jpg"
    });
    assert.ok(!("fileUrls" in list));
    assert.ok(!("coverOnParent" in list));
    assert.ok(!("writerBio" in list));
    assert.ok(!("licenseUrl" in list));
    assert.ok(!("timeSignature" in list));
    assert.ok(!("recommendedKey" in list));
    assert.ok(!("singTimeSeconds" in list));
    assert.ok(!("tune" in list));
  });

  it("points a borrowed cover at the parent and keeps this song's own melody directory", () => {
    const child = "child0000001";
    const parent = "song0000001";
    const own = pack(child, "cariñoso-salvador");
    const borrowed = pack(parent, "jesus-lover-of-my-soul");
    const list = SongPackageHelper.listRow(SongPackageHelper.summary({ ...row(), id: child, parentSongId: parent }, {
      cover: `${borrowed}/sources/cover.webp`,
      thumb: `${borrowed}/output/composition/cover-thumb.webp`,
      midi: `${own}/sources/tune.mid`
    }));
    assertObjectContains(list, {
      packageDir: "songs/en/cariñoso-salvador-child0000001",
      hasCover: true,
      coverOnParent: true,
      hasMidi: true
    });
    assert.ok(!("midiOnParent" in list));
    assert.ok(!("fileUrls" in list));
  });
});

describe("SongPackageHelper.summary", () => {
  it("adds the contract booleans from the served files and drops the reviewer-only columns", () => {
    const s = SongPackageHelper.summary(row(), URLS);
    assertObjectContains(s, { confidence: "score", sundayReady: false, featured: true, firstLine: "Amazing grace! how sweet the sound,", tune: null, hymnalCount: 1200, hasChords: true, hasScore: true, hasSlides: true, hasTiming: true, hasAccompaniment: false, recommendedKey: null, singTimeSeconds: 150, rank: 70 });
    assert.ok(!("qualityScore" in s));
    assert.ok(!("portraitKey" in s));
    assert.ok(!("ratingCount" in s));
    assert.ok(!("ratingSum" in s));
    assertObjectContains(SongPackageHelper.summary({ ...row(), confidence: "sunday-ready" }, {}), { sundayReady: true, hasScore: false, hasSlides: false, hasTiming: false });
    assert.equal(SongPackageHelper.summary(row(), { ...URLS, accompaniment: "u/accompaniment.mp3" }).hasAccompaniment, true);
    assert.equal(SongPackageHelper.summary(row(), { ...URLS, instrumental: "u/instrumental.m4a" }).hasAccompaniment, true);
    assert.equal(SongPackageHelper.summary(row(), { ...URLS, stemsZip: "u/pack.zip" }).hasAccompaniment, true);
    assert.equal(SongPackageHelper.summary(row(), { ...URLS, demoAudio: "u/demo.mp3" }).hasAccompaniment, false);
    assertObjectContains(SongPackageHelper.summary(row(), { abc: "u/tune.abc", slides: "u/slides.json" }), { hasScore: true, hasSlides: true });
    assert.equal(SongPackageHelper.summary(row(), { midi: "u/tune.mid", slides: "u/slides.json" }).hasScore, false);
  });
});

describe("SongPackageHelper.detail", () => {
  it("parses rights/form/keys, computes the matrix and report flag, reads attribution.txt when served", async () => {
    const d = await SongPackageHelper.detail({ ...row(), contributors: JSON.stringify([{ name: "Ada", what: "correction" }]) }, URLS, { readText: async (name) => `served ${name}\n` });
    assert.deepEqual(d.rights, { text: { license: "PD" }, translation: null, tune: { license: "PD" }, arrangement: null, recording: null, artwork: null });
    assert.deepEqual(d.rightsMatrix.arrange, { allowed: true, conditions: [] });
    assert.equal(d.ccliReport, false);
    assert.equal(d.attribution, "served attribution.txt");
    assert.deepEqual(d.form, { status: "draft", sections: [{ label: "Verse 1", lyric: 1 }], defaultOrder: ["Verse 1"] });
    assert.deepEqual(d.publishedKeys, ["G", "F"]);
    assert.deepEqual(d.listenedKeys, []);
    assert.deepEqual(d.contributors, [{ name: "Ada", what: "correction" }]);
    assertObjectContains(d, { scoreSource: "abc", recommendedKeyReason: null, sundayReadyAt: null, sundayReadyBy: null });
    for (const k of ["qualityScore", "qualityDetail", "proAnswer", "submittedBy", "portraitKey"]) assert.ok(!(k in d));
  });

  it("falls back to the asset license and a notice line when the package recorded nothing", async () => {
    const d = await SongPackageHelper.detail({ ...row(), rights: null, form: null, publishedKeys: null, license: "WC", licenseVersion: "1.0" }, {}, {});
    assert.equal(d.rights, null);
    assert.deepEqual(d.rightsMatrix.stream.conditions, ["Not monetized: no ads, paid downloads, or ticketed streams"]);
    assert.equal(d.attribution, "John Newton, 1779. WorshipCommons License 1.0: free for worship use; not to be monetized.");
    assert.deepEqual(d.publishedKeys, ["G"]);
    assert.equal(d.form, null);
    assert.deepEqual(d.contributors, []);
  });

  it("serialises the listen-gate record", async () => {
    const d = await SongPackageHelper.detail({ ...row(), confidence: "sunday-ready", listenedKeys: JSON.stringify(["G", "F"]), sundayReadyBy: "admin000001", sundayReadyAt: new Date("2026-09-07T10:00:00Z") }, URLS);
    assertObjectContains(d, { sundayReady: true, listenedKeys: ["G", "F"], sundayReadyBy: "admin000001", sundayReadyAt: "2026-09-07T10:00:00.000Z" });
  });
});

describe("SongPackageHelper.family and similar", () => {
  const rows: SongView[] = [
    { id: "root", parentSongId: null, language: "English", meter: "8.7.8.7 D", scripture: "Ps 46:1", themes: "Trust,Refuge" },
    { id: "kid1", parentSongId: "root", language: "German", meter: "8.7.8.7 D", scripture: "Ps 46:1", themes: "Trust" },
    { id: "kid2", parentSongId: "root", language: "English", meter: null, scripture: null, themes: "" },
    { id: "meterMate", parentSongId: null, language: "English", meter: "8.7.8.7D", scripture: "Ps 46:1-3", themes: "Refuge,Trust", rank: 50 },
    { id: "themeMate", parentSongId: null, language: "English", meter: "CM", scripture: "Rom 8", themes: "Trust", rank: 90 },
    { id: "otherLang", parentSongId: null, language: "Spanish", meter: "8.7.8.7 D", scripture: "Ps 46:1", themes: "Trust,Refuge" },
    { id: "nothing", parentSongId: null, language: "English", meter: "LM", scripture: "John 3:16", themes: "Kids" }
  ];

  it("family is parent + siblings + children, root first, never the song itself", () => {
    assert.deepEqual(SongPackageHelper.family(rows[1], rows).map((r) => r.id), ["root", "kid2"]);
    assert.deepEqual(SongPackageHelper.family(rows[0], rows).map((r) => r.id), ["kid1", "kid2"]);
  });

  it("similar scores meter, scripture book and themes within the language, excludes family, and explains itself", () => {
    const summaries = rows.map((r) => SongPackageHelper.summary(r, {}));
    const hits = SongPackageHelper.similar(rows[0], summaries, new Set(["kid1", "kid2"]));
    assert.deepEqual(hits.map((h) => [h.id, h.reason]), [
      ["meterMate", "Same meter (8.7.8.7D), scripture from Ps and themes Refuge, Trust."],
      ["themeMate", "Theme Trust."]
    ]);
    // without the family exclusion kid1 is still out (German) and kid2 scores nothing; the limit trims the rest
    assert.deepEqual(SongPackageHelper.similar(rows[0], summaries, new Set(), 1).map((h) => h.id), ["meterMate"]);
  });
});

describe("Nashville charts and short labels", () => {
  it("spells an all-number chart as letters in the song's key", () => {
    assert.equal(SongPackageHelper.letterChords("I [4]stand [5]at [1/3]Christ [6m]home [b7sus] [4 - 5]", "Ab"), "I [Db]stand [Eb]at [Ab/C]Christ [Fm]home [Gbsus] [Db - Eb]");
    assert.equal(SongPackageHelper.letterChords("[4]x [1/3]y", "G"), "[C]x [G/B]y");
  });
  it("leaves a lettered or mixed chart, or one with no key, alone", () => {
    assert.equal(SongPackageHelper.letterChords("[G]x [4]y", "G"), "[G]x [4]y");
    assert.equal(SongPackageHelper.letterChords("[4]x", ""), "[4]x");
  });
  it("reads a bare PRE as the pre-chorus, never a word that starts with pre", () => {
    assert.deepEqual(["PRE", "Pre 2:", "Precious Lord", "Pre-ordained love"].map(sectionLabel), ["PRE", "Pre 2", null, null]);
  });
});

it("keeps upload URLs for recordings and cover art without exposing unrelated files", () => {
  const files = { art: "https://example.org/art.jpg", demoAudio: "https://example.org/demo.m4a", chart: "https://example.org/chart" };
  const list = SongPackageHelper.listRow(SongPackageHelper.summary(row(), files));
  assert.deepEqual(list.fileUrls, { art: files.art, demoAudio: files.demoAudio });
  assert.equal(list.hasDemo, true);
});
