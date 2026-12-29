// Keep in step with PickupMatchHelper in B1Checkin, so the kiosk and the server agree on who is blocked.
// Pure name matching for the not-authorized pickup guard. Case-insensitive + fuzzy so a
// typed "Rick Sanders" / "rick sander" / "Sanders, Rick" still trips the block.
// Names stay in their own alphabet: 김민수 is never compared with "Kim Minsu".
const LETTERS: Record<string, string> = { ł: "l", ø: "o", đ: "d", ð: "d", þ: "th", ß: "ss", æ: "ae", œ: "oe", ı: "i" };
// Written without reliable spaces, and short enough that two edits can turn one name into any other.
const EAST_ASIAN = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LATIN = /\p{Script=Latin}/u;

export class PickupMatchHelper {

  static normalize(name: string): string {
    return (name || "")
      .toLowerCase()
      .normalize("NFKD")
      // Accents, the Devanagari nukta and invisible joiners vary by keyboard. Vowel signs carry the name, so they stay.
      .replace(/[\u0300-\u036f\u093c\u200b-\u200d\u2060\ufeff]/g, "")
      .normalize("NFKC")
      .replace(/[łøđðþßæœı]/g, c => LETTERS[c])
      .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // "민수 김", "김 민수" and "김민수" are one name: join the parts in every rotation.
  private static joined(name: string): string[] {
    const parts = name.split(" ");
    return parts.map((_, i) => [...parts.slice(i), ...parts.slice(0, i)].join(""));
  }

  private static isEastAsianMatch(a: string, b: string): boolean {
    return this.joined(a).some(x => this.joined(b).some(y => {
      if (x.includes(y) || y.includes(x)) return true;
      // One mistyped Korean letter changes a syllable; compare letters so the slip still counts as one.
      const [m, n] = [x.normalize("NFD"), y.normalize("NFD")];
      return Math.min(m.length, n.length) >= 6 && /^\p{Script=Hangul}+$/u.test(x + y) && this.levenshtein(m, n) <= 1;
    }));
  }

  private static levenshtein(a: string, b: string): number {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = Array.from({ length: n + 1 }, (_, i) => i);
    for (let i = 1; i <= m; i++) {
      const curr = [i];
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      prev = curr;
    }
    return prev[n];
  }

  static isMatch(typed: string, candidate: string): boolean {
    const a = this.normalize(typed);
    const b = this.normalize(candidate);
    if (a.length < 2 || b.length < 2) return false;
    if (a === b) return true;
    if (a.includes(b) || b.includes(a)) return true;
    if (EAST_ASIAN.test(a) && EAST_ASIAN.test(b)) return this.isEastAsianMatch(a, b);
    // token overlap (handles reordering like "Sanders Rick") — all of the shorter name's tokens present
    const at = a.split(" ");
    const bt = b.split(" ");
    if (bt.length > 1 && bt.every(tok => at.includes(tok))) return true;
    if (at.length > 1 && at.every(tok => bt.includes(tok))) return true;
    // small typo tolerance on the whole string; very short names outside the Latin alphabet need a closer match
    const allowed = LATIN.test(a) && LATIN.test(b) ? 2 : Math.min(2, Math.floor(Math.min(a.length, b.length) / 4));
    if (this.levenshtein(a, b) <= allowed) return true;
    return false;
  }

  static isBlocked(name: string, personId: string | undefined, blocked: { name: string; personId?: string }[]): boolean {
    return blocked.some((p) => (!!personId && p.personId === personId) || this.isMatch(name, p.name));
  }
}
