import express from "express";
import { controller, httpDelete, httpGet, httpPost, requestParam } from "inversify-express-utils";
import { Permissions, canViewPage, PUBLIC_VISIBILITY } from "../helpers/index.js";
import { TreeHelper } from "../helpers/TreeHelper.js";
import { Element, Page, Section, Setting } from "../models/index.js";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { ContentBaseController } from "./ContentBaseController.js";

@controller("/content/pages")
export class PageController2 extends ContentBaseController {
  @httpGet("/:churchId/tree")
  public async getTree(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      let url = req.query.url as string;
      if (url && url[0] !== "/") {
        url = "/" + url;
      }
      const id = req.query.id as string;
      const siteId = (typeof req.query.siteId === "string" ? req.query.siteId : "");
      const page: Page = id ? await this.repos.page.load(churchId, id) : await this.repos.page.loadByUrl(churchId, url, siteId);
      // Id-based (editor) loads carry no ?siteId — the page row itself knows its site (footer selection).
      const effectiveSiteId = page?.siteId ?? siteId;

      let au: AuthenticatedUser = null;
      try {
        au = this.authUser();
      } catch {
        au = null;
      }
      // An `?id=` load only escapes the public gate when the JWT is a content editor of this church.
      const editorRequest = !!id && !url && !!au?.churchId && au.churchId === churchId && au.checkAccess(Permissions.content.edit);

      let result: Page = {};
      if (page?.id !== undefined) {
        if (!editorRequest && !canViewPage(page, au)) {
          return { restricted: true, visibility: page.visibility || PUBLIC_VISIBILITY };
        }
        result = page;
        // Public requests serve the published snapshot when one exists; editors always see the working tree.
        // The footer blocks depend only on the site, so they load alongside the page content.
        const [snapshot, footerBlocks] = await Promise.all([
          !editorRequest && page.publishedAt ? this.loadPublishedSnapshot(churchId, page.id) : null,
          TreeHelper.loadFooterBlocks(churchId, effectiveSiteId)
        ]);
        if (snapshot) {
          result.sections = snapshot.sections || [];
          const allElements = this.flattenTreeElements(result.sections);
          TreeHelper.populateAnswers(allElements);
          TreeHelper.populateAnswers(result.sections);
          await TreeHelper.insertBlocks(result.sections, allElements, churchId, effectiveSiteId, footerBlocks);
        } else {
          const [sections, allElements] = await Promise.all([
            this.repos.section.loadForPage(churchId, page.id),
            this.repos.element.loadForPage(churchId, page.id) as Promise<Element[]>
          ]);
          TreeHelper.populateAnswers(allElements);
          TreeHelper.populateAnswers(sections);
          result.sections = TreeHelper.buildTree(sections, allElements);
          await TreeHelper.insertBlocks(result.sections, allElements, churchId, effectiveSiteId, footerBlocks);
        }
        if (!editorRequest) this.removeTreeFields(result);
      }
      return result;
    });
  }

  private async loadPublishedSnapshot(churchId: string, pageId: string): Promise<{ sections: Section[] } | null> {
    const published = await this.repos.page.loadPublished(churchId, pageId);
    if (!published?.publishedJSON) return null;
    try {
      return JSON.parse(published.publishedJSON);
    } catch {
      return null;
    }
  }

  private flattenTreeElements(sections: Section[]): Element[] {
    const result: Element[] = [];
    const collect = (elements?: Element[]) => {
      elements?.forEach((e) => {
        result.push(e);
        collect(e.elements);
      });
    };
    sections?.forEach((s) => collect(s.elements));
    return result;
  }

  @httpPost("/:id/publish")
  public async publish(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      const page = await this.repos.page.load(au.churchId, id);
      if (!page) return this.json({}, 404);
      const sections = await this.repos.section.loadForPage(au.churchId, page.id);
      const allElements: Element[] = await this.repos.element.loadForPage(au.churchId, page.id);
      const tree = TreeHelper.buildTree(sections, allElements);
      const publishedAt = await this.repos.page.savePublished(au.churchId, page.id, JSON.stringify({ sections: tree }));
      this.bumpSiteCache(au.churchId);
      return { publishedAt };
    });
  }

  @httpPost("/:id/discard")
  public async discard(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      const snapshot = await this.loadPublishedSnapshot(au.churchId, id);
      if (!snapshot) return this.json({ error: "Page has no published version" }, 400);
      await TreeHelper.deleteAndRestoreContent(au.churchId, id, null, snapshot);
      this.bumpSiteCache(au.churchId);
      return { success: true };
    });
  }

  @httpDelete("/:id/published")
  public async unpublish(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      await this.repos.page.savePublished(au.churchId, id, null);
      this.bumpSiteCache(au.churchId);
      return this.json({});
    });
  }

  @httpGet("/public/:churchId")
  public async loadPublic(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // A church that disabled its public website exposes no pages to anonymous enumerators (sitemap, etc.).
      const hideSettings: Setting[] = await this.repos.setting.loadByKeyNames(churchId, ["hidePublicSite"]);
      if (hideSettings?.some((s) => s.keyName === "hidePublicSite" && s.value === "true")) return [];
      const siteId = (typeof req.query.siteId === "string" ? req.query.siteId : "");
      const pages: Page[] = await this.repos.page.loadAll(churchId, siteId);
      return pages
        .filter((p) => (p.visibility || PUBLIC_VISIBILITY) === PUBLIC_VISIBILITY)
        .map((p) => ({ url: p.url, title: p.title, metaDescription: p.metaDescription }));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.page.load(au.churchId, id);
    });
  }

  @httpGet("/")
  public async loadAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const siteId = (typeof req.query.siteId === "string" ? req.query.siteId : "");
      return await this.repos.page.loadAll(au.churchId, siteId);
    });
  }

  @httpPost("/duplicate/:id")
  public async duplicate(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      else {
        const page = await this.repos.page.load(au.churchId, id);
        if (!page) return this.json({}, 404);
        page.id = undefined;
        page.title += " (copy)";
        page.url += "-copy";
        const newPage = await this.repos.page.save(page);
        const sections: Section[] = await this.repos.section.loadForPage(au.churchId, id);
        const allElements: Element[] = await this.repos.element.loadForPage(au.churchId, id);

        TreeHelper.populateAnswers(allElements);
        TreeHelper.populateAnswers(sections);
        newPage.sections = TreeHelper.buildTree(sections, allElements);

        sections.forEach((s) => {
          // s.id = undefined;
          s.pageId = newPage.id;
        });

        const promises: Promise<Section>[] = [];
        newPage.sections.forEach((s) => {
          promises.push(TreeHelper.duplicateSection(s));
        });
        await Promise.all(promises);

        this.bumpSiteCache(au.churchId);
        return newPage;
      }
    });
  }

  @httpPost("/temp/ai")
  public async ai(req: express.Request<{}, {}, { page: Page; sections: Section[]; elements: Element[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      else {
        const promises: Promise<Page>[] = [];
        req.body.page.siteId = req.body.page.siteId || "";
        req.body.page.churchId = au.churchId;
        promises.push(this.repos.page.save(req.body.page));
        (req.body.sections || []).forEach((section) => {
          section.churchId = au.churchId;
          promises.push(this.repos.section.save(section));
        });
        (req.body.elements || []).forEach((element) => {
          element.churchId = au.churchId;
          promises.push(this.repos.element.save(element));
        });
        const result = await Promise.all(promises);
        this.bumpSiteCache(au.churchId);
        return result[0];
      }
    });
  }

  // Creates a page with its full section/element tree in one call (generated pages). Always inserts: ids and churchId
  // from the body are ignored, and rows must carry their column children so no auto-created columns are needed.
  @httpPost("/importTree")
  public async importTree(req: express.Request<{}, {}, Page>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      const { title, url, layout, siteId, sections } = req.body;
      if (!title || !url || !Array.isArray(sections) || sections.length === 0 || sections.length > 30) return this.json({ errors: ["title, url and 1-30 sections are required"] }, 400);

      let elementCount = 0;
      const errors: string[] = [];
      const cleanElements = (elements: Element[]): Element[] => (Array.isArray(elements) ? elements : []).map((e, i) => {
        elementCount++;
        try { if (e.answersJSON) JSON.parse(e.answersJSON); } catch { errors.push("element answersJSON is not valid JSON"); }
        return { churchId: au.churchId, elementType: String(e.elementType || ""), sort: i + 1, answersJSON: e.answersJSON, stylesJSON: e.stylesJSON, animationsJSON: e.animationsJSON, elements: cleanElements(e.elements) };
      });
      const cleanSections: Section[] = sections.map((s, i) => ({
        churchId: au.churchId,
        zone: s.zone || "main",
        sort: i + 1,
        background: s.background,
        textColor: s.textColor,
        headingColor: s.headingColor,
        linkColor: s.linkColor,
        answersJSON: s.answersJSON,
        stylesJSON: s.stylesJSON,
        animationsJSON: s.animationsJSON,
        elements: cleanElements(s.elements)
      }));
      if (elementCount > 500) errors.push("too many elements");
      if (errors.length > 0) return this.json({ errors }, 400);

      const page = await this.repos.page.save({ churchId: au.churchId, siteId: siteId || "", title, url, layout: layout || "headerFooter" });
      for (const section of cleanSections) await TreeHelper.duplicateSection({ ...section, pageId: page.id });
      this.bumpSiteCache(au.churchId);
      return page;
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Page[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      else {
        for (const page of req.body) {
          page.churchId = au.churchId;
          page.siteId = page.siteId || "";
          if (!page.url) continue;
          const existing = await this.repos.page.loadByUrl(au.churchId, page.url, page.siteId);
          if (existing && existing.id !== page.id) return this.json({ error: "A page with this url already exists" }, 409);
        }
        let result: Page[];
        try {
          result = await Promise.all(req.body.map((page) => this.repos.page.save(page)));
        } catch (e: unknown) {
          // The unique key is (churchId, url) across all of the church's sites, while the check above is
          // per site; a url used on another site, or two saves racing, lands here.
          const dbError = e as { errno?: number; code?: string } | undefined;
          if (dbError?.errno === 1062 || dbError?.code === "ER_DUP_ENTRY") return this.json({ error: "A page with this url already exists" }, 409);
          throw e;
        }
        this.bumpSiteCache(au.churchId);
        return result;
      }
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      else {
        await this.repos.page.delete(au.churchId, id);
        this.bumpSiteCache(au.churchId);
        return this.json({});
      }
    });
  }

  private removeTreeFields(page: Page) {
    delete page.id;
    delete page.churchId;
    delete page.groupIds;
    page.sections.forEach((s) => {
      // delete s.id; -- the live site needs it to apply section styles (#section-<id>)
      delete s.churchId;
      delete s.pageId;
      delete s.sort;
      s.elements?.forEach((e) => {
        // delete e.id;
        delete e.churchId;
        delete e.sectionId;
        delete e.sort;
        delete e.answersJSON;
      });
    });
  }
}
