import { controller, httpPost } from "inversify-express-utils";
import express from "express";
import { ContentBaseController } from "./ContentBaseController.js";
import { Environment } from "../helpers/index.js";

// The fields of a Pexels photo search that this controller reads.
interface PexelsSearchResponse {
  photos: { alt: string; url: string; photographer: string; photographer_url: string; src: { large: string; small: string } }[];
}

interface StockPhoto { description: string; url: string; photographer: string; photographerUrl: string; large: string; thumbnail: string }

@controller("/content/stock")
export class StockController extends ContentBaseController {
  // authz-exempt: open to any authenticated user — Pexels stock-photo search, no church data touched
  @httpPost("/search")
  public async getUploadUrl(req: express.Request<{}, {}, { term: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id) return this.json({}, 401);
      const params = new URLSearchParams({ query: req.body.term, per_page: "50" });
      const search = await fetch(`https://api.pexels.com/v1/search?${params}`, { headers: { Accept: "application/json", Authorization: Environment.pexelsKey } });
      if (!search.ok) throw new Error(`Stock photo search failed: ${search.status}`);
      const response = await search.json() as PexelsSearchResponse;
      const result: StockPhoto[] = [];
      response.photos.forEach((p) => {
        result.push({
          description: p.alt,
          url: p.url,
          photographer: p.photographer,
          photographerUrl: p.photographer_url,
          large: p.src.large,
          thumbnail: p.src.small
        });
      });
      return result;
    });
  }
}
