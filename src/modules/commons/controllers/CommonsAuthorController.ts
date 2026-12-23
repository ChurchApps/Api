import { controller, httpGet, httpPut } from "inversify-express-utils";
import express from "express";
import { CommonsBaseController } from "./CommonsBaseController.js";
import { ContentLibraryHelper } from "../helpers/index.js";
import { Author, AuthorLink } from "../models/index.js";

const BIO_MAX = 2000;
const LINKS_MAX = 5;

function parseLinks(raw?: string): AuthorLink[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function publicLink(link: AuthorLink): AuthorLink {
  return { label: link.label || "", url: link.url || "" };
}

/** Returns the cleaned links, or a message naming the first thing wrong with them. */
function cleanLinks(input: unknown, kind: "links" | "support"): { links: AuthorLink[] } | { error: string } {
  if (input === undefined || input === null) return { links: [] };
  if (!Array.isArray(input)) return { error: "Links must be a list" };
  if (input.length > LINKS_MAX) return { error: `No more than ${LINKS_MAX} ${kind === "support" ? "support links" : "links"}` };
  const links: AuthorLink[] = [];
  for (const raw of input) {
    const url = String((raw as AuthorLink)?.url || "").trim();
    if (!url) continue;
    if (!/^https?:\/\/\S+$/i.test(url)) return { error: `${url} is not an http or https link` };
    const row: AuthorLink = { label: String((raw as AuthorLink)?.label || "").trim().slice(0, 60), url: url.slice(0, 255) };
    if (kind === "support") row.support = true;
    links.push(row);
  }
  return { links };
}

// Separate prefix so /commons/songs/:id cannot swallow author ids.
@controller("/commons/authors")
export class CommonsAuthorController extends CommonsBaseController {
  // authz-exempt: the caller's own author row, resolved from au.id — there is nothing else to authorize
  @httpGet("/mine")
  public async mine(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      const author = await this.repos.author.loadByUserId(au.id);
      return author ? this.profile(author) : {};
    });
  }

  // authz-exempt: only the author row already claimed by au.id can be written
  @httpPut("/mine")
  public async saveMine(req: express.Request<{}, {}, { bio?: string; links?: AuthorLink[]; supportLinks?: AuthorLink[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      const author = await this.repos.author.loadByUserId(au.id);
      if (!author) return this.json({ errors: ["You don't have a writer page yet. Publish a song first."] }, 404);
      const bio = typeof req.body?.bio === "string" ? req.body.bio.trim() : "";
      if (bio.length > BIO_MAX) return this.json({ errors: [`Bio is limited to ${BIO_MAX} characters`] }, 400);
      const cleaned = cleanLinks(req.body?.links, "links");
      if ("error" in cleaned) return this.json({ errors: [cleaned.error] }, 400);
      const support = req.body?.supportLinks === undefined
        ? { links: parseLinks(author.links).filter((l) => l.support) }
        : cleanLinks(req.body.supportLinks, "support");
      if ("error" in support) return this.json({ errors: [support.error] }, 400);
      const stored = [...cleaned.links, ...support.links];
      await this.repos.author.update(author.id || "", { bio: bio || null, links: stored.length ? JSON.stringify(stored) : null });
      return this.profile({ ...author, bio, links: JSON.stringify(stored) });
    });
  }

  // A writer page is keyed on the person's name, and a co-writer's row has no song of its own to find it by.
  @httpGet("/by-name")
  public async byName(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const name = String(req.query.name || "").trim();
      const author = name ? await this.repos.author.loadByName(name) : undefined;
      return author ? this.profile(author) : {};
    });
  }

  @httpGet("/:id")
  public async get(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const id = String(req.params.id);
      const [author, songs] = await Promise.all([
        this.repos.author.loadById(id),
        this.repos.song.loadPublishedByAuthor(id)
      ]);
      if (!author) return this.json({}, 404);
      return {
        ...this.profile(author),
        songs: songs.map((s) => ({ id: s.id, title: s.title, year: s.year, language: s.language, license: s.license }))
      };
    });
  }

  private profile(author: Author) {
    const portrait = author.portraitUrl || "";
    const portraitUrl = !portrait ? undefined : portrait.startsWith("http") ? portrait : ContentLibraryHelper.publicUrl(portrait);
    const all = parseLinks(author.links);
    return {
      id: author.id,
      name: author.name,
      bio: author.bio,
      portraitUrl,
      links: all.filter((l) => !l.support).map(publicLink),
      supportLinks: all.filter((l) => l.support).map(publicLink)
    };
  }
}
