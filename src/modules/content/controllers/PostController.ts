import express from "express";
import { controller, httpDelete, httpGet, httpPost, requestParam } from "inversify-express-utils";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { Permissions, PostVisibilityHelper, PUBLIC_VISIBILITY } from "../helpers/index.js";
import { Post } from "../models/index.js";
import { ContentBaseController } from "./ContentBaseController.js";

@controller("/content/posts")
export class PostController extends ContentBaseController {
  @httpGet("/public/:churchId")
  public async loadPublic(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // ?category=A&category=B shows posts from any of the listed categories.
      const rawCategory = req.query.category;
      const categoryList = Array.isArray(rawCategory) ? rawCategory : rawCategory !== undefined ? [rawCategory] : [];
      const categories = categoryList.map((c) => (c ?? "").toString().trim()).filter(Boolean).slice(0, 50);
      const tag = req.query.tag ? req.query.tag.toString() : undefined;
      const page = Math.max(1, parseInt((req.query.page as string) || "1", 10) || 1);
      const pageSize = Math.min(50, Math.max(1, parseInt((req.query.pageSize as string) || "10", 10) || 10));
      const au = this.viewer(churchId, res);
      const map = await PostVisibilityHelper.loadMap(this.repos, churchId);
      const excludeIds = PostVisibilityHelper.hiddenIds(map, churchId, au);
      const posts = await this.repos.post.loadPublished(churchId, { categories, tag, limit: pageSize, offset: (page - 1) * pageSize, excludeIds });
      return await this.attachAuthorNames(churchId, PostVisibilityHelper.attach(posts, map));
    });
  }

  @httpGet("/public/:churchId/categories")
  public async loadPublicCategories(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const au = this.viewer(churchId, res);
      const map = await PostVisibilityHelper.loadMap(this.repos, churchId);
      return await this.repos.post.loadPublishedCategories(churchId, PostVisibilityHelper.hiddenIds(map, churchId, au));
    });
  }

  @httpGet("/public/:churchId/slug/:slug")
  public async loadPublicBySlug(@requestParam("churchId") churchId: string, @requestParam("slug") slug: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const au = this.viewer(churchId, res);
      const [post, map] = await Promise.all([this.repos.post.loadPublishedBySlug(churchId, slug), PostVisibilityHelper.loadMap(this.repos, churchId)]);
      if (!post) return post;
      if (!PostVisibilityHelper.canView(post.id, map, churchId, au)) return { restricted: true, visibility: map[post.id] };
      await this.attachAuthorNames(churchId, PostVisibilityHelper.attach([post], map));
      return post;
    });
  }

  @httpGet("/rss/:churchId")
  public async rss(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const siteUrl = req.query.siteUrl ? req.query.siteUrl.toString().replace(/\/$/, "") : "";
      // Feed readers are anonymous, so restricted posts stay out whoever asks.
      const map = await PostVisibilityHelper.loadMap(this.repos, churchId);
      const posts = await this.repos.post.loadPublished(churchId, { limit: 50, excludeIds: Object.keys(map) });
      const church = await getMembershipModuleGateway().loadChurch(churchId);
      res.set("Content-Type", "application/rss+xml");
      res.send(this.buildRss(posts, siteUrl, church?.name || "Church Blog"));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const [post, map] = await Promise.all([this.repos.post.load(au.churchId, id), PostVisibilityHelper.loadMap(this.repos, au.churchId)]);
      if (!post) return post;
      if (!au.checkAccess(Permissions.content.edit) && !this.isPublished(post)) return null;
      if (!au.checkAccess(Permissions.content.edit) && !PostVisibilityHelper.canView(post.id, map, au.churchId, au)) return { restricted: true, visibility: map[post.id] };
      await this.attachAuthorNames(au.churchId, PostVisibilityHelper.attach([post], map));
      return post;
    });
  }

  @httpGet("/")
  public async loadAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const [all, map] = await Promise.all([this.repos.post.loadAll(au.churchId), PostVisibilityHelper.loadMap(this.repos, au.churchId)]);
      const posts = au.checkAccess(Permissions.content.edit) ? all : all.filter((p) => this.isPublished(p) && PostVisibilityHelper.canView(p.id, map, au.churchId, au));
      return await this.attachAuthorNames(au.churchId, PostVisibilityHelper.attach(posts, map));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Post[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      const promises: Promise<Post>[] = [];
      req.body.forEach((post) => {
        post.churchId = au.churchId;
        promises.push(this.repos.post.save(post));
      });
      const result = await Promise.all(promises);
      await this.saveVisibility(au.churchId, result);
      this.bumpSiteCache(au.churchId);
      return result;
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      await this.repos.post.delete(au.churchId, id);
      const map = await PostVisibilityHelper.loadMap(this.repos, au.churchId);
      if (map[id]) {
        delete map[id];
        await PostVisibilityHelper.saveMap(this.repos, au.churchId, map);
      }
      this.bumpSiteCache(au.churchId);
      return this.json({});
    });
  }

  private isPublished(post: Post): boolean {
    return !!post.publishDate && new Date(post.publishDate) <= new Date();
  }

  // Whoever is signed in to this church, or null. What they get can differ from the public answer, so it must not be cached.
  private viewer(churchId: string, res: express.Response): AuthenticatedUser | null {
    try {
      const au = this.authUser();
      if (!au?.churchId || au.churchId !== churchId) return null;
      res.set("Cache-Control", "private, no-store");
      return au;
    } catch {
      return null;
    }
  }

  // A post saved without the field keeps its current audience.
  private async saveVisibility(churchId: string, posts: Post[]): Promise<void> {
    const changed = posts.filter((p) => p.visibility !== undefined);
    if (changed.length === 0) return;
    const map = await PostVisibilityHelper.loadMap(this.repos, churchId);
    const before = JSON.stringify(map);
    changed.forEach((p) => {
      const visibility = PostVisibilityHelper.normalize(p.visibility);
      if (visibility === PUBLIC_VISIBILITY) delete map[p.id];
      else map[p.id] = visibility;
    });
    if (JSON.stringify(map) !== before) await PostVisibilityHelper.saveMap(this.repos, churchId, map);
  }

  private async attachAuthorNames(churchId: string, posts: Post[]): Promise<Post[]> {
    const ids = [...new Set(posts.map((p) => p.authorId).filter(Boolean))] as string[];
    if (ids.length === 0) return posts;
    const people = await getMembershipModuleGateway().loadPeople(churchId, ids);
    const names = new Map(people.map((p) => [p.id, p.displayName]));
    posts.forEach((p) => { if (p.authorId) p.authorName = names.get(p.authorId); });
    return posts;
  }

  private buildRss(posts: Post[], siteUrl: string, churchName: string): string {
    const items = posts.map((p) => {
      const link = siteUrl + "/blog/" + (p.slug || "");
      const pubDate = p.publishDate ? new Date(p.publishDate).toUTCString() : "";
      const description = p.excerpt || (p.content || "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#>*_`~]/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
      return [
        "    <item>",
        "      <title>" + this.escapeXml(p.title || "") + "</title>",
        "      <link>" + this.escapeXml(link) + "</link>",
        "      <guid isPermaLink=\"false\">" + this.escapeXml(p.id || link) + "</guid>",
        "      <description>" + this.escapeXml(description) + "</description>",
        p.category ? "      <category>" + this.escapeXml(p.category) + "</category>" : "",
        pubDate ? "      <pubDate>" + pubDate + "</pubDate>" : "",
        "    </item>"
      ].filter(Boolean).join("\n");
    }).join("\n");
    return [
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
      "<rss version=\"2.0\">",
      "  <channel>",
      "    <title>" + this.escapeXml(churchName) + "</title>",
      "    <link>" + this.escapeXml(siteUrl || "/blog") + "</link>",
      "    <description>" + this.escapeXml("Latest posts from " + churchName) + "</description>",
      items,
      "  </channel>",
      "</rss>"
    ].join("\n");
  }

  private escapeXml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }
}
