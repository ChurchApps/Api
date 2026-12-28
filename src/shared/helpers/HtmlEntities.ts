const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

// Decodes numeric entities and the five XML names, each once ("&amp;lt;" becomes "&lt;"). Any other entity is left as typed.
export function decodeEntities(text: string): string {
  if (!text) return text;
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (!lower.startsWith("#")) return NAMED[lower] ?? match;
    const code = lower.startsWith("#x") ? parseInt(lower.substring(2), 16) : parseInt(lower.substring(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}
