import { SongView } from "../models/index.js";
import { isSectionName } from "./SectionNames.js";

const LEADING_ARTICLE = /^(the|a|an)\s+/;
// "Chorus3" counts too: the heading word may run straight into its number
// a bare "PRE" (or "Pre 2:") is how many charts shorten the pre-chorus; only alone, so "Precious" or "Pre-ordained" stay lyrics
// "Repeat Chorus" / "REPEAT CHORUS 1" head a repeated section the same way "(Repeat Chorus)" does
// "intro(duction)?" matches both; the site's chordpro.ts already did, this rule had drifted out of sync with it
const STANZA_LABEL = /^(?:repeat\s+)?(verse|chorus|refrain|bridge|pre-?chorus|pre(?=\s*\d*\s*:?\s*$)|intro(?:duction)?|outro|tag|ending|interlude|coda|instrumental|turnaround)(?=\b|\d)/i;
const COMMENT_DIRECTIVE = /^\{\s*(?:c|ci|comment|comment_italic)\s*:\s*(.+?)\s*\}$/i;
// "Verse 1:", "Verse 1," and "CHORUS: (2x)" name the same sections as "Verse 1" and "CHORUS (2x)"
const tidyLabel = (label: string) => label.replace(/:(?=\s|$)|,\s*$/g, "").replace(/\s+/g, " ").trim();

/**
 * A stanza label, or null for a sung line: a known heading ("Verse 2", "Chorus3", "Verse 1:", or one
 * in another language from section-names.json: "Strophe 1"), a ChordPro comment
 * ("{c: Intro}"), or, as writers often chart it, any chord-free line wholly in parentheses ("(Chorus x2)") — labelled
 * by the text inside, without a trailing colon. The content repo's tools/lib.mjs sectionLabelOf and the site's
 * chordpro.ts sectionLabel apply the same rule.
 */
export function sectionLabel(line: string): string | null {
  const comment = line.trim().match(COMMENT_DIRECTIVE);
  if (comment) return tidyLabel(comment[1]) || null;
  const plain = line.replace(/\[[^\]]*\]/g, "").trim();
  const paren = !/\[[^\]]+\]/.test(line) && plain.match(/^\((.+)\)$/);
  if (paren) return tidyLabel(paren[1]);
  return STANZA_LABEL.test(plain) || isSectionName(plain) ? tidyLabel(plain) : null;
}

export interface DuplicateQuery {
  title?: string;
  writer?: string;
  firstLine?: string;
}

export interface DuplicateMatch {
  id: string;
  title: string;
  writer: string;
}

/** One notion of "this is the same song", shared by the submit-time warning and the review queue's duplicate flag. */
export class DuplicateHelper {
  /** lowercase, drop a leading article, keep only a-z0-9 — "The Old Rugged Cross" and "old rugged cross!" fold together */
  static foldName(name: string): string {
    return (name || "").toLowerCase().trim().replace(LEADING_ARTICLE, "").replace(/[^a-z0-9]/g, "");
  }

  static similarName(a: string, b: string): boolean {
    const x = DuplicateHelper.foldName(a), y = DuplicateHelper.foldName(b);
    if (!x || !y) return false;
    return x === y || (x.length >= 8 && y.length >= 8 && (x.startsWith(y) || y.startsWith(x)));
  }

  /** the first sung line of a chordPro body — {directives}, stanza labels and [chords] dropped */
  static firstLine(chordPro: string): string {
    for (const raw of (chordPro || "").split(/\r?\n/)) {
      // "(2x)" after a chord-only intro is a repeat mark, not the first line
      // a repeat mark is not sung: "(x2)" anywhere, or a bare "x3" / "3x" ending the line
      const line = raw.replace(/\[[^\]]*\]/g, "").replace(/\(\s*(?:x\s*\d+|\d+\s*x)\s*\)/gi, "").replace(/\s+(?:x\s*\d+|\d+\s*x)\s*$/i, "").trim();
      if (!line || line.startsWith("{") || sectionLabel(raw)) continue;
      // "Ooh, ooh" over the intro is sung but names nothing: the first line is the first one with words
      if (/^(?:(?:o+h*|a+h+|m+|hm+|la|na|yeah|whoa|woah)[\s,.!-]*)+$/i.test(line)) continue;
      return line;
    }
    return "";
  }

  /** Published songs that look like the same song: title or first line has to match; a matching writer only ranks it higher. */
  static matches(query: DuplicateQuery, library: SongView[], limit = 5): DuplicateMatch[] {
    const line = DuplicateHelper.foldName(query.firstLine || "");
    const hits: { score: number; song: SongView }[] = [];
    for (const song of library) {
      let score = 0;
      if (DuplicateHelper.similarName(query.title || "", song.title || "")) score += 2;
      if (line && line === DuplicateHelper.foldName(DuplicateHelper.firstLine(song.chordPro || ""))) score += 2;
      if (!score) continue;
      if (DuplicateHelper.similarName(query.writer || "", song.writer || "")) score += 1;
      hits.push({ score, song });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit)
      .map(({ song }) => ({ id: song.id || "", title: song.title || "", writer: song.writer || "" }));
  }
}
