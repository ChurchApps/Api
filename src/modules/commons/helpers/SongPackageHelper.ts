import { Confidence, Contributor, FormMap, RightsLayer, RightsMap, RightsMatrix, SongView } from "../models/index.js";
import { parseContributors } from "./ContributorsHelper.js";
import { DuplicateHelper, sectionLabel } from "./DuplicateHelper.js";
import { RightsHelper } from "./RightsHelper.js";
import { isSectionName } from "./SectionNames.js";

// The package model on the read side: how a songs row plus its served files becomes the summary and
// detail payloads of the contract (confidence tier, has* flags, rights matrix, form map, similar
// songs). Pure — storage and repos stay in the controllers so this is unit-testable without mocks.

const CHORD = /\[[A-G][#b]?[^\]]*\]/;
const RIGHTS_LAYERS = ["text", "translation", "tune", "arrangement", "recording", "artwork"] as const;
const SIMILAR_LIMIT = 6;
const LIST_AUDIO = /\.(mp3|m4a|wav|ogg|flac)(\?|#|$)/i;
const LIST_STEMS_ZIP = /\/output\/audio\/[^/?#]+\.zip(\?|#|$)/i;
const LIST_PACKAGE = /\/commons\/(songs\/[^/]+\/[^/]+)\//;
const LIST_FIELDS = [
  "id",
  "title",
  "writer",
  "year",
  "themes",
  "language",
  "license",
  "downloadCount",
  "saveCount",
  "createdAt",
  "publishedAt",
  "songKey",
  "bpm",
  "meter",
  "scripture",
  "hymnalCount",
  "parentSongId",
  "firstLine",
  "tune",
  "confidence",
  "sundayReady",
  "hasChords",
  "hasScore",
  "hasSlides",
  "hasAccompaniment",
  "rank",
  "demoted"
] as const;

export interface SongSummary extends SongView {
  confidence: Confidence | null;
  sundayReady: boolean;
  featured: boolean;
  demoted: boolean;
  firstLine: string | null;
  tune: string | null;
  hymnalCount: number;
  hasChords: boolean;
  hasScore: boolean;
  hasSlides: boolean;
  hasTiming: boolean;
  hasAccompaniment: boolean;
  recommendedKey: string | null;
  singTimeSeconds: number | null;
  fileUrls: Record<string, string>;
  /** List only: commons-relative package directory, when this song has its own files. */
  packageDir?: string;
  hasCover?: boolean;
  hasMidi?: boolean;
  hasDemo?: boolean;
  hasStems?: boolean;
  coverOnParent?: boolean;
  midiOnParent?: boolean;
  /** List only: writers/.../portrait.jpg, relative to the content root. */
  portrait?: string;
}

export interface SongDetail extends Omit<SongSummary, "rights" | "form" | "publishedKeys" | "listenedKeys" | "sundayReadyAt" | "contributors"> {
  rights: RightsMap | null;
  rightsMatrix: RightsMatrix;
  ccliReport: boolean;
  attribution: string;
  form: FormMap | null;
  publishedKeys: string[];
  recommendedKeyReason: string | null;
  scoreSource: string | null;
  contributors: Contributor[];
  sundayReadyAt: string | null;
  sundayReadyBy: string | null;
  listenedKeys: string[];
}

export interface SimilarSong extends SongSummary { reason: string; }

// A chord name as charted: "C", "Am7", "Gsus", "F#m7b5", "D/F#", with a stray trailing period ("Am.") allowed
const CHORD_TOKEN = /^[A-G](?:#|b)?(?:maj|min|m|dim|aug|sus|add|M)?\d*(?:(?:sus|add|maj|b|#)\d+)*(?:\/[A-G](?:#|b)?)?\.?$/;
const chordName = (token: string) => token.replace(/\.$/, "");
/** A row of chord names (and bar lines) with no words: the chords-over-lyrics chart layout. */
// "4", "1/3", "6m", "b7sus": a Nashville number chord — a scale degree, then the chord's quality, then an optional bass degree
const NUMBER_CHORD = /^([b#]?)([1-7])(?![0-9])([^/]*)(?:\/([b#]?)([1-7]))?$/;
const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11];
const SHARP_NOTES = [
  "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"
];
const FLAT_NOTES = [
  "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"
];
const FLAT_KEYS = [
  "F", "Bb", "Eb", "Ab", "Db", "Gb", "Dm", "Gm", "Cm", "Fm", "Bbm", "Ebm"
];

// a heading alone on its line, only a number after it ("Verse 1,", "Verse II", "Pre-Chorus 2", "Chorus (2x)"), so a
// lyric that opens on a heading word ("Bridge over the river") never splits its stanza
const BARE_HEADING = /^\s*\(?[a-z-]+(?:\s+[a-z]+)?\s*(?:\d+|[ivx]+)?\s*(?:\(?(?:x\s*\d+|\d+\s*x)\)?)?\)?[\s:,]*$/i;

function isChordRow(line: string): boolean {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  return tokens.some((t) => CHORD_TOKEN.test(t)) && tokens.every((t) => t === "|" || CHORD_TOKEN.test(t)) && !/\[/.test(line);
}

// "C/a", "E/g#": a slash bass typed lowercase is still the bass note, and only a capital one transposes
const upperBass = (chord: string) => chord.replace(/^([A-G][^/\s]*\/)([a-g])(?=[#b]?$)/, (_, head: string, bass: string) => head + bass.toUpperCase());

/**
 * "Intro: [G] [D] - [C/a]", "[Solo:] [D - D/G] | [D]", "Outro: A  E  Bm", "TAG OUT: (2x) E/g# A B E", "Solo: D D/E- E | Bm7 E": a heading with its
 * progression on the same line. Read whole it is a label full of chord names, or a sung line; split, it is a {c:}
 * label (every parser reads one, whatever the heading word) over a bracketed chord line. Bars, dashes and the
 * parentheses around optional chords drop, as they do from a chord row with no words.
 */
function splitHeadingChords(line: string): string[] | null {
  // the heading may sit in brackets of its own ("[Intro:]  [D - D] | [D/G]"), or it prints as a chord named "Intro:";
  // an instrumental heading needs no colon ("Intro  E  E4  E  E4"): no lyric opens on one of those words then chords
  const m = line.trim().match(/^\[?([a-z][a-z-]*(?: [a-z][a-z-]*){0,2})\s*:\s*\]?\s*(\(\s*(?:x\s*\d+|\d+\s*x)\s*\))?\s*(.+)$/i)
    || line.trim().match(/^((?:intro|outro|solo|instrumental|interlude|turnaround|tag|ending|coda)(?:\s+\d+)?)\s*(\(\s*(?:x\s*\d+|\d+\s*x)\s*\))?\s+(.+)$/i);
  if (!m) return null;
  const chords = m[3].replace(/[[\]()]/g, " ").split(/\s+/).map((t) => upperBass(t.replace(/[-–—|]+$/, ""))).filter(Boolean);
  if (!chords.length || !chords.every((t) => CHORD_TOKEN.test(t))) return null;
  return [`{c: ${m[1]}${m[2] ? ` ${m[2]}` : ""}}`, chords.map((t) => `[${chordName(t)}]`).join(" ")];
}

/** Each chord of a chord row placed into the words below at its column, snapped to the start of a word. */
function placeChords(row: string, next: string): string {
  const words = next.replace(/\s+$/, "");
  const chords = [...row.matchAll(/\S+/g)].filter((m) => m[0] !== "|").map((m) => ({ col: m.index || 0, name: chordName(m[0]) }));
  const width = row.replace(/\s+$/, "").length;
  const scale = width > words.length + 4 ? words.length / width : 1;
  const starts = [...words.matchAll(/\S+/g)].map((m) => m.index || 0);
  const inserts = new Map<number, string>();
  for (const c of chords) {
    const at = Math.min(Math.round(c.col * scale), words.length);
    // the word the chord lands in: its start, or the last word's start past the end
    const pos = [...starts].reverse().find((s) => s <= at) ?? starts[0] ?? 0;
    // two chords on one word get a space between them, or they print run together ("GsusC")
    inserts.set(pos, inserts.has(pos) ? `${inserts.get(pos)} [${c.name}]` : `[${c.name}]`);
  }
  let merged = words;
  for (const pos of [...inserts.keys()].sort((a, b) => b - a)) merged = merged.slice(0, pos) + inserts.get(pos) + merged.slice(pos);
  return merged;
}

/**
 * "[C             Emaj]The Great I Am": a chord row typed inside one bracket, the spaces standing for where the
 * later chords fall in the words after it. Each chord moves to its column; "[Am7 - C2]" (single spaces) stays a pair.
 */
function spreadBracket(line: string): string {
  const m = line.match(/^(\s*)\[([^\]]*\S {2,}[^\]]*)\](.*)$/);
  if (!m || !m[3].trim() || !m[2].trim().split(/\s+/).every((t) => CHORD_TOKEN.test(t))) return line;
  return m[1] + placeChords(m[2], m[3]);
}

export class SongPackageHelper {
  /** First sung line: past {directives} and stanza labels, [chords] stripped, whitespace collapsed. */
  static firstLine(chordPro: string | null | undefined): string | null {
    const line = DuplicateHelper.firstLine(chordPro || "").replace(/\s+/g, " ").trim();
    return line ? line.slice(0, 255) : null;
  }

  static hasChords(chordPro: string | null | undefined): boolean {
    return CHORD.test(chordPro || "");
  }

  /**
   * Draft form map from the stanza labels: a blank-line-separated stanza counts when its first line is a label
   * (DuplicateHelper.sectionLabel). One that opens on a sung line adds no section — never a lyric as a section name.
   */
  static draftForm(chordPro: string | null | undefined): FormMap | null {
    const labels: string[] = [];
    for (const stanza of (chordPro || "").split(/\r?\n\s*\r?\n/)) {
      // a {c: Chorus} comment labels its stanza; any other {directive} is skipped
      const first = stanza.split(/\r?\n/).map((l) => l.trim()).find((l) => l && (!l.startsWith("{") || sectionLabel(l)));
      const label = first && sectionLabel(first);
      if (label) labels.push(label.slice(0, 40));
    }
    if (!labels.length) return null;
    return { status: "draft", sections: labels.map((label, i) => ({ label, lyric: i + 1 })), defaultOrder: labels };
  }

  /**
   * Charts pasted as chords over the words ("Am.   Gsus   C" above a line) become inline ChordPro: each chord moves
   * into the line below at its column — scaled to the line when the chord row is wider than the words, as a
   * proportional-font paste leaves it — snapped to the start of a word. A chord row with no words under it (an
   * intro, a turnaround: "F | Gsus | C") brackets its chords and drops the bars. Otherwise those rows read as lyrics.
   */
  static inlineChordLines(chordPro: string): string {
    const lines = chordPro.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!isChordRow(line)) { out.push(spreadBracket(line)); continue; }
      const next = lines[i + 1];
      // a row with bar lines is a progression to play (an intro, a turnaround), never the chords of the line below
      if (/(^|\s)\|(\s|$)/.test(line) || next === undefined || !next.trim() || isChordRow(next) || next.trim().startsWith("{") || sectionLabel(next) || /\[[^\]]+\]/.test(next)) {
        // bar lines would print as a lyric row under the chords; the chords alone read as the progression
        out.push(line.trim().split(/\s+/).filter((t) => t !== "|").map((t) => `[${chordName(t)}]`).join(" "));
        continue;
      }
      out.push(placeChords(line, next));
      i++;
    }
    // with the chord rows placed, indentation means nothing: a tab or spaces before a line only offsets it
    return out.join("\n").replace(/^[ \t]+/gm, "");
  }

  /**
   * Paste artifacts a chart never means: double-spaced lyrics (a blank line after every line, stanzas split by two
   * or more) close up to single spacing, or every line is its own stanza and slide; a bracketed note alone on a line
   * ("[Flute Solo]") becomes a {c:} label and a bracketed copyright line is dropped (the attribution carries it),
   * or both print as chords; "[2x]" becomes "(2x)"; a heading with its chords on the same line splits
   * (splitHeadingChords) and a lowercase slash bass is capitalised; a heading with no blank line above it starts its
   * own stanza, or the form map never sees it.
   */
  static tidyPaste(chordPro: string): string {
    // "[2x]" is a repeat mark, not a chord: "(2x)" prints it and slides drop it
    let text = chordPro.replace(/^[ \t]+$/gm, "").replace(/\[\s*(x\s*\d+|\d+\s*x)\s*\]/gi, "($1)");
    const stanzas = text.split(/\n\n+/).map((s) => s.split("\n").filter((l) => l.trim() && !l.trim().startsWith("{")));
    const label = (l: string) => l.trim().startsWith("{") && !!sectionLabel(l);
    if (text.split("\n").some(label)) {
      // {c:} labels mark the real stanzas whatever the gaps are (one blank line here, two there, none in the outro):
      // a labelled section whose every line stands alone closes up; any other section is left as typed
      const sections: string[][] = [[]];
      for (const l of text.split("\n")) (label(l) ? sections.push([l]) : sections[sections.length - 1].push(l));
      const end = text.match(/\n*$/)?.[0] || "";
      text = sections.filter((s) => s.length).map((s) => {
        const chunks = s.slice(label(s[0]) ? 1 : 0).join("\n").split(/\n\s*\n/).map((c) => c.trim()).filter(Boolean);
        if (!label(s[0]) || !chunks.length || chunks.some((c) => c.includes("\n"))) return s.join("\n");
        return `${s[0]}\n${chunks.join("\n")}\n`;
      }).join("\n").replace(/\n*$/, end);
    } else if (/\n\n\n/.test(text) && stanzas.every((s) => s.length <= 1)) {
      text = text.replace(/\n{3,}/g, "\u0000").replace(/\n\n/g, "\n").replace(/\u0000/g, "\n\n");
    }
    const split = new Set<string>();
    return text.split("\n").flatMap((line) => {
      const parts = splitHeadingChords(line);
      if (parts) { split.add(parts[0]); return parts; }
      // "[ A7sus2]", "[F ]": spaces at a bracket's edges are typing, not chart
      line = line.replace(/\[([^\]]*)\]/g, (_, inner: string) => `[${inner.trim().split(/(\s+)/).map(upperBass).join("")}]`);
      // "...with [A] song [Ends on A Major]": a note in brackets after the words is a direction, not a chord; on its own
      // line in parentheses, as the catalog writes them ("(Repeat Verse as Led)"), it is never sung or timed
      const tail = line.match(/^(.*\S)\s*\[([^\]]+)\]\s*$/);
      if (tail && /[a-z]/i.test(tail[1].replace(/\[[^\]]*\]/g, "")) && tail[2].split(/\s+/).some((t) => /[a-z]{2,}/.test(t) && !CHORD_TOKEN.test(t))) return [tail[1], `(${tail[2].trim()})`];
      const note = line.trim().match(/^\[([^\]]+)\]$/)?.[1].trim();
      if (!note || note.split(/\s+/).every((t) => t === "|" || CHORD_TOKEN.test(t))) return [line];
      return /^(©|\(c\)|copyright\b)/i.test(note) ? [] : [`{c: ${note}}`];
    }).reduce((out: string[], line) => {
      // a heading run straight on from the stanza above ("...my load" then "Chorus", a chord line then "{c: Verse:}")
      // starts its own stanza, as the site's chart reads it
      const heading = (l: string) => split.has(l) || ((BARE_HEADING.test(l) || isSectionName(l) || l.trim().startsWith("{")) && !!sectionLabel(l));
      const prev = out[out.length - 1];
      if (prev?.trim() && !prev.trim().startsWith("{") && !heading(prev) && heading(line)) out.push("");
      out.push(line);
      return out;
    }, []).join("\n");
  }

  /**
   * A chart written in Nashville numbers ("[4]stand a[5]mazed [1/3]Christ") spelled out as letter chords in the song's
   * key, so it transposes, capos and flips back to numbers like every other chart. Only when every chord is a number;
   * a mixed or lettered chart, or no readable key, is left alone. Degrees count up the major scale from the key's root.
   */
  static letterChords(chordPro: string, key: string | null | undefined): string {
    const m = (key || "").trim().match(/^([A-G])([#b]?)(m(?!aj))?/);
    const tokens = [...chordPro.matchAll(/\[([^\]]*)\]/g)].flatMap((c) => c[1].split(/[\s|-]+/)).filter(Boolean);
    if (!m || !tokens.length || !tokens.every((t) => NUMBER_CHORD.test(t))) return chordPro;
    const tonic = (SHARP_NOTES.indexOf(m[1]) + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 12) % 12;
    const names = FLAT_KEYS.includes(m[1] + m[2] + (m[3] || "")) ? FLAT_NOTES : SHARP_NOTES;
    const note = (acc: string, deg: string) => names[(tonic + MAJOR_STEPS[Number(deg) - 1] + (acc === "#" ? 1 : acc === "b" ? -1 : 0) + 12) % 12];
    return chordPro.replace(/\[([^\]]*)\]/g, (_, inner: string) => `[${inner.replace(/[^\s|-]+/g, (t) => {
      const [, acc, deg, quality, bassAcc, bassDeg] = t.match(NUMBER_CHORD) || [];
      return note(acc, deg) + quality + (bassDeg ? `/${note(bassAcc, bassDeg)}` : "");
    })}]`);
  }

  /**
   * Lines a writer pastes above the song that are not sung: a credit naming them ("By Amy Denson", "(Matt Burmeister,
   * Braylen Burmeister 2026)"), "Scripture reference: Psalm 69" or the reference alone, a copyright notice. The song
   * page shows each from its own field. Only from the top, and only those: the first other line is the song.
   */
  static dropPreamble(chordPro: string, writer: string | null | undefined, scripture: string | null | undefined): string {
    const fold = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const names = SongPackageHelper.writerNames(writer || "").map(fold).filter((n) => n.length >= 5);
    const ref = fold(scripture || "");
    const lines = chordPro.split("\n");
    let i = 0;
    for (; i < lines.length; i++) {
      const line = lines[i].trim(), f = fold(line);
      if (!line) continue;
      if (/\[[^\]]+\]/.test(line) || line.startsWith("{")) break;
      const credit = names.some((n) => f.includes(n)) || /^(©|\(c\)|copyright\b)/i.test(line);
      if (!credit && !/^scripture\b[^:]*:/i.test(line) && !(ref && f === ref)) break;
    }
    return i ? lines.slice(i).join("\n").replace(/^\n+/, "") : chordPro;
  }

  /** Pasted lyrics often open with the title again ("LORD ON HIGH", "{c: WINGS OF THE WIND}"): drop that line, it is not sung. */
  static dropTitleLine(chordPro: string, title: string | null | undefined): string {
    const fold = (s: string) => s.replace(/\[[^\]]*\]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const lines = chordPro.split("\n");
    // the first sung line, or a {c: …} label naming the song ("{c: WINGS OF THE WIND}" is no section of it)
    const i = lines.findIndex((l) => l.trim() && (!l.trim().startsWith("{") || !!sectionLabel(l)));
    if (i < 0 || !fold(title || "") || fold(sectionLabel(lines[i]) ?? lines[i]) !== fold(title || "")) return chordPro;
    lines.splice(i, 1);
    return lines.join("\n").replace(/^\n+/, "");
  }

  /** "Words by Joy Marquéz • Music by Doug Gregan", "A, B & C", "Ann and Bo": the people a writer credit names. */
  static writerNames(writer: string): string[] {
    return writer.replace(/\b(?:(?:words|lyrics|music|text|tune)(?:\s*(?:and|&)\s*(?:words|lyrics|music))?|arranged|arrangement|translated)\s+by\b\s*:?/gi, "|")
      .split(/\s*(?:[|,&•·/;]|\band\b)\s*/i).map((n) => n.trim()).filter(Boolean);
  }

  /** Stored rows may still say proofread-score / converted-from-abc until the remap migration runs. */
  static normalizeConfidence(c?: string | null): Confidence | null {
    if (!c) return null;
    if (c === "proofread-score" || c === "converted-from-abc") return "score";
    return c as Confidence;
  }

  /** The tier a package earns from its files alone; "sunday-ready" is only ever granted by the listen gate.
   *  ABC conversion is a typeset score (Open Hymnal SATB), same as an uploaded MusicXML master. MIDI is the sketch. */
  static baseConfidence(p: { hasScore: boolean; scoreSource?: string | null; hasChords: boolean }): Confidence {
    if (p.hasScore) return p.scoreSource === "midi" ? "generated-from-midi" : "score";
    return p.hasChords ? "chart-only" : "lyrics-only";
  }

  static parseJson<T>(v: unknown): T | null {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v !== "string") return v as T;
    try { return JSON.parse(v) as T; } catch { return null; }
  }

  static parseKeys(v: unknown): string[] {
    const keys = this.parseJson<unknown>(v);
    return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
  }

  /** Every layer present with `translation` null today; null when the package recorded no rights. */
  static normalizeRights(v: unknown): RightsMap | null {
    const raw = this.parseJson<Record<string, RightsLayer | null>>(v);
    if (!raw || typeof raw !== "object") return null;
    const out = {} as RightsMap;
    for (const k of RIGHTS_LAYERS) out[k] = raw[k] && typeof raw[k] === "object" && raw[k].license ? raw[k] : null;
    return out;
  }

  /** Summary row: the joined row with the new booleans, reviewer-only fields dropped, has* read off the served files. */
  static summary(row: SongView, fileUrls: Record<string, string>): SongSummary {
    const { portraitKey: _portraitKey, qualityScore: _qualityScore, ratingCount: _ratingCount, ratingSum: _ratingSum, ...rest } = row as SongView & { portraitKey?: string };
    const confidence = this.normalizeConfidence(row.confidence);
    return {
      ...rest,
      confidence,
      sundayReady: confidence === "sunday-ready",
      featured: !!row.featured,
      demoted: !!row.demoted,
      firstLine: row.firstLine || null,
      tune: row.tune || null,
      hymnalCount: row.hymnalCount || 0,
      hasChords: !!row.hasChords,
      // Open Hymnal ABC is a typeset SATB score; generated MusicXML is often gitignored and never lands in fileUrls
      hasScore: !!(fileUrls.score || fileUrls.abc),
      hasSlides: !!fileUrls.slides,
      hasTiming: !!fileUrls.timing,
      hasAccompaniment: !!(fileUrls.accompaniment || fileUrls.instrumental || fileUrls.stemsZip),
      recommendedKey: row.recommendedKey || null,
      singTimeSeconds: row.singTimeSeconds ?? null,
      fileUrls
    };
  }

  // GET /songs is one row per published song. Cover, thumbnail, melody, and demo
  // sit at fixed names inside a package directory. The directory is not always
  // slug(title), and a translation often uses its parent's. The row carries the
  // directory plus booleans. Charts, scores, and the stems filename stay on the song page.
  static listRow(row: SongSummary): SongSummary {
    const out: Partial<SongSummary> = {};
    for (const key of LIST_FIELDS) {
      const value = row[key];
      if (value !== undefined && value !== null && value !== "") out[key] = value as never;
    }
    const files = row.fileUrls || {};
    const ownId = row.id || "";
    const dirOf = (url?: string) => (url && url.match(LIST_PACKAGE)?.[1]) || "";
    const owns = (dir: string) => !!ownId && dir.endsWith(`-${ownId}`);
    const coverDir = dirOf(files.cover || files.art || files.thumb);
    const midiDir = dirOf(files.midi);
    const demoUrl = files.demoAudio || files.master || (LIST_AUDIO.test(files.song || "") ? files.song : "");
    const demoDir = dirOf(demoUrl);
    const ownDir = [coverDir, midiDir, demoDir].find(owns) || "";
    if (ownDir) out.packageDir = ownDir;
    if (coverDir) {
      out.hasCover = true;
      if (!owns(coverDir)) out.coverOnParent = true;
    }
    if (midiDir) {
      out.hasMidi = true;
      if (!owns(midiDir)) out.midiOnParent = true;
    }
    // Uploads retain their original filenames. Only include URLs the client cannot derive.
    const upload: Record<string, string> = {};
    const art = files.cover || files.art;
    if (art && (!coverDir || !art.endsWith("/sources/cover.webp"))) upload.art = art;
    if (demoUrl && (!owns(demoDir) || !demoUrl.endsWith("/sources/master/song.mp3"))) upload.demoAudio = demoUrl;
    if (files.midi && (!midiDir || !files.midi.endsWith("/sources/tune.mid"))) upload.midi = files.midi;
    if (Object.keys(upload).length) out.fileUrls = upload;
    if (demoUrl) out.hasDemo = true;
    if (Object.entries(files).some(([key, url]) => key === "stemsZip" || LIST_STEMS_ZIP.test(url || ""))) out.hasStems = true;
    const portrait = files.portrait || "";
    const writersAt = portrait.indexOf("writers/");
    if (writersAt >= 0) out.portrait = portrait.slice(writersAt);
    return out as SongSummary;
  }

  /** Detail row: summary plus the parsed rights/form/keys, the computed matrix, and the attribution text. */
  static async detail(row: SongView, fileUrls: Record<string, string>, opts: { readText?: (name: string) => Promise<string | null> } = {}): Promise<SongDetail> {
    const { proAnswer: _proAnswer, qualityDetail: _qualityDetail, submittedBy: _submittedBy, ...pub } = this.summary(row, fileUrls) as SongSummary & { qualityDetail?: string };
    const rights = this.normalizeRights(row.rights);
    const layers = rights ? Object.values(rights) : [];
    const served = fileUrls.attribution && opts.readText ? (await opts.readText("attribution.txt"))?.trim() : null;
    const publishedKeys = this.parseKeys(row.publishedKeys);
    return {
      ...pub,
      rights,
      rightsMatrix: RightsHelper.composeMatrix(layers, row.license),
      ccliReport: RightsHelper.ccliReport(layers, row.license),
      attribution: served || this.noticeLine(row),
      form: this.parseJson<FormMap>(row.form),
      publishedKeys: publishedKeys.length ? publishedKeys : row.songKey ? [row.songKey] : [],
      recommendedKeyReason: row.recommendedKeyReason || null,
      scoreSource: row.scoreSource || null,
      contributors: parseContributors(row.contributors),
      sundayReadyAt: row.sundayReadyAt ? new Date(row.sundayReadyAt).toISOString() : null,
      sundayReadyBy: row.sundayReadyBy || null,
      listenedKeys: this.parseKeys(row.listenedKeys)
    };
  }

  static noticeLine(row: SongView): string {
    const who = [row.writer, row.year].filter(Boolean).join(", ");
    return `${who ? `${who}. ` : ""}${RightsHelper.notice(row.license || "", row.licenseVersion)}`;
  }

  /** Parent + siblings + children through parentSongId, the root first; the song itself is not its own family. */
  static family(song: SongView, rows: SongView[]): SongView[] {
    const root = song.parentSongId || song.id;
    const members = rows.filter((r) => r.id !== song.id && (r.id === root || r.parentSongId === root));
    return members.sort((a, b) => (a.id === root ? -1 : b.id === root ? 1 : 0));
  }

  /** Same language, not family: +2 same meter, +2 same scripture book, +1 per shared theme; top 6 with a one-sentence reason. */
  static similar(song: SongView, candidates: SongSummary[], familyIds: Set<string>, limit = SIMILAR_LIMIT): SimilarSong[] {
    const meter = this.normMeter(song.meter);
    const book = this.scriptureBook(song.scripture);
    const themes = this.themes(song.themes);
    const scored: { score: number; row: SimilarSong }[] = [];
    for (const c of candidates) {
      if (c.id === song.id || familyIds.has(c.id || "") || c.language !== song.language) continue;
      let score = 0;
      const parts: string[] = [];
      if (meter && this.normMeter(c.meter) === meter) { score += 2; parts.push(`same meter (${c.meter})`); }
      const cBook = this.scriptureBook(c.scripture);
      if (book && cBook && cBook.toLowerCase() === book.toLowerCase()) { score += 2; parts.push(`scripture from ${cBook}`); }
      const shared = this.themes(c.themes).filter((t) => themes.includes(t));
      if (shared.length) { score += shared.length; parts.push(`${shared.length === 1 ? "theme" : "themes"} ${shared.join(", ")}`); }
      if (!score) continue;
      scored.push({ score, row: { ...c, reason: this.sentence(parts) } });
    }
    return scored.sort((a, b) => b.score - a.score || (b.row.rank || 0) - (a.row.rank || 0)).slice(0, limit).map((s) => s.row);
  }

  /** "Rom 8:14-17" → "Rom", "1 John 4:7" → "1 John", "Johannes 15,10" → "Johannes". */
  static scriptureBook(ref: string | null | undefined): string | null {
    const m = /^\s*((?:[1-3]\s*)?[^\d:,;.]+?)\s*(?:\d|$)/.exec(ref || "");
    return m && m[1].trim() ? m[1].trim() : null;
  }

  private static normMeter(m: string | null | undefined): string {
    return (m || "").replace(/\s+/g, "").toUpperCase();
  }

  private static themes(v: string | null | undefined): string[] {
    return (v || "").split(",").map((t) => t.trim()).filter(Boolean);
  }

  private static sentence(parts: string[]): string {
    const joined = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] || "";
    return joined ? joined.charAt(0).toUpperCase() + joined.slice(1) + "." : "";
  }
}
