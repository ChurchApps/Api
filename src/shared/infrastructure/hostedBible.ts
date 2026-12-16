import type { RequestHandler } from "express";

// A self-host never reads or caches Bible data. Reconstruct the public request
// using a fixed origin, preserving neither caller headers nor credentials.
export function bibleLookup(path: string, query: Record<string, unknown>) {
  const parts = path.replace(/^\//, "").replace(/\/$/, "").split("/");
  const key = (s: string) => /^[A-Za-z0-9_.-]{1,64}$/.test(s) && s !== "." && !s.includes("..");
  if (path === "/") return new URL("https://api.churchapps.org/content/bibles/");
  const [translation, route, id, action] = parts;
  if (!key(translation)) return;
  const search = parts.length === 2 && route === "search";
  if (!(search ||
    (parts.length === 2 && (route === "books" || (translation === "availableTranslations" && key(route)))) ||
    (parts.length === 3 && key(route) && id === "chapters") ||
    (parts.length === 4 && route === "chapters" && key(id) && action === "verses") ||
    (parts.length === 3 && route === "verses" && /^[A-Za-z0-9_.-]{1,64}-[A-Za-z0-9_.-]{1,64}$/.test(id) && !id.includes("..")))) return;
  const url = new URL("https://api.churchapps.org/content/bibles/" + parts.join("/"));
  if (search) {
    if (typeof query.query !== "string" || !query.query.trim() || query.query.length > 512) return;
    url.searchParams.set("query", query.query);
    if (query.limit !== undefined) {
      if (typeof query.limit !== "string" || !/^[1-9]\d{0,2}$/.test(query.limit)) return;
      url.searchParams.set("limit", query.limit);
    }
  }
  return url;
}

export const hostedBible: RequestHandler = async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const url = bibleLookup(req.path, req.query);
  if (req.method !== "GET" || !url) return res.sendStatus(404);
  try {
    const response = await fetch(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15000) });
    if (!response.ok) return res.status(response.status).json({ error: "Bible lookup failed" });
    return res.json(await response.json());
  } catch {
    return res.status(502).json({ error: "Hosted Bible service unavailable" });
  }
};
