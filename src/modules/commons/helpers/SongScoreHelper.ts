import type { SongDoctrineScore, SongSingabilityScore } from "../models/index.js";

interface SongScores { doctrine: SongDoctrineScore[]; singability: SongSingabilityScore[] }

const MAX_ROWS = 500;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const KEY_RE = /^[a-z]{2,12}$/;
const percent = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 100;
const whole = (v: unknown): v is number => percent(v) && Number.isInteger(v);

/** Checks a POST /commons/admin/song-scores body. One bad row refuses the whole request, so a broken export never half-loads. */
export function parseSongScores(body: { doctrine?: unknown; singability?: unknown } | undefined): SongScores & { error?: string } {
  const fail = (error: string): SongScores & { error: string } => ({ doctrine: [], singability: [], error });
  const doctrineIn = body?.doctrine ?? [], singabilityIn = body?.singability ?? [];
  if (!Array.isArray(doctrineIn) || !Array.isArray(singabilityIn)) return fail("doctrine and singability must be lists");
  const count = doctrineIn.length + singabilityIn.length;
  if (!count || count > MAX_ROWS) return fail(`send 1 to ${MAX_ROWS} rows`);

  const doctrine: SongDoctrineScore[] = [], singability: SongSingabilityScore[] = [], seen = new Set<string>();
  for (const r of doctrineIn) {
    const key = `${r?.songId}|${r?.denominationKey}`;
    const ok = ID_RE.test(r?.songId) && KEY_RE.test(r?.denominationKey) && whole(r?.substance) && (r.agreement === null || (r.substance > 0 && whole(r.agreement))) && !seen.has(key);
    if (!ok) return fail(`bad doctrine row ${key}`);
    seen.add(key);
    doctrine.push({ songId: r.songId, denominationKey: r.denominationKey, agreement: r.agreement, substance: r.substance });
  }
  for (const r of singabilityIn) {
    const ok = ID_RE.test(r?.songId) && percent(r?.score) && typeof r?.lowReliability === "boolean" && !seen.has(r.songId);
    if (!ok) return fail(`bad singability row ${r?.songId}`);
    seen.add(r.songId);
    singability.push({ songId: r.songId, score: r.score, lowReliability: r.lowReliability });
  }
  return { doctrine, singability };
}
