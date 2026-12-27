import { controller, httpGet, requestParam } from "inversify-express-utils";
import express from "express";
import * as path from "path";
import * as fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { ContentBaseController } from "./ContentBaseController.js";
import { Setting } from "../models/index.js";
import { PraiseChartsHelper } from "../helpers/PraiseChartsHelper.js";
import { AwsHelper } from "@churchapps/apihelper";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

@controller("/content/praiseCharts")
export class PraiseChartsController extends ContentBaseController {
  @httpGet("/raw/:id")
  public async raw(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async () => {
      // No match is undefined, which is never sent: the request stayed open until the Lambda timed out.
      return (await PraiseChartsHelper.loadRaw(id)) ?? {};
    });
  }

  @httpGet("/hasAccount")
  public async hasPraiseChartsAccount(@requestParam("id") _id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { token } = await PraiseChartsHelper.loadUserTokens(au);
      if (token) return { hasAccount: true };
      else return { hasAccount: false };
    });
  }

  @httpGet("/search")
  public async search(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async () => {
      const query = req.query.q as string;
      const results = await PraiseChartsHelper.search(query);
      return results;
    });
  }

  @httpGet("/products/:id")
  public async products(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { token, secret } = await PraiseChartsHelper.loadUserTokens(au);
      const keys = req.query.keys ? req.query.keys.toString().split(",") : [];
      const data = token ? await PraiseChartsHelper.loadSongFromLibrary(id, keys, token, secret) : await PraiseChartsHelper.loadSongFromCatalog(id, keys);
      let products = [];
      if (data?.in_library?.items?.length > 0) products = data.in_library?.items[0].products;
      else if (data?.other_results?.items?.length > 0) products = data.other_results?.items[0].products;
      else if (data?.arrangements?.items?.length > 0) products = data.arrangements.items[0].products;
      return products;
    });
  }

  @httpGet("/arrangement/raw/:id")
  public async arrangement(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { token, secret } = await PraiseChartsHelper.loadUserTokens(au);
      const keys = req.query.keys ? req.query.keys.toString().split(",") : [];
      if (!token) return { error: "No access token" };
      const result = await PraiseChartsHelper.loadArrangmentRaw(id, keys, token, secret);
      return result;
    });
  }

  static async saveLocalFile(fileName: string, fileBuffer: Buffer) {
    const folder = crypto.randomUUID();
    const publicDownloadsDir = path.join(__dirname, "..", "public", "downloads", "praiseCharts", folder);
    const filePath = path.join(publicDownloadsDir, fileName);
    fs.mkdirSync(publicDownloadsDir, { recursive: true });
    fs.writeFileSync(filePath, fileBuffer);
    return `/public/downloads/praiseCharts/${folder}/${fileName}`;
  }

  static async saveS3File(fileName: string, mimeType: string, fileBuffer: Buffer) {
    const pathName = `/downloads/praiseCharts/${crypto.randomUUID()}/${fileName}`;
    await AwsHelper.S3Upload(pathName, mimeType, fileBuffer);
    return pathName;
  }

  @httpGet("/download")
  public async download(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id) return this.json({}, 401);
      if (!req.query.skus || !req.query.keys) return this.json({ error: "skus and keys are required" }, 400);
      const settings: Setting[] = await this.repos.setting.loadUser(au.churchId, au.id);
      const token = settings.find((s) => s.keyName === "praiseChartsAccessToken")?.value;
      const secret = settings.find((s) => s.keyName === "praiseChartsAccessTokenSecret")?.value;
      const fileBuffer: Buffer = await PraiseChartsHelper.download(req.query.skus.toString().split(","), req.query.keys.toString().split(","), token, secret);

      let fileName = "praisecharts.pdf";
      if (req.query.file_name) {
        fileName = path.basename(req.query.file_name.toString()).replace(/\.\.+/g, ".");
      }
      let mimeType = "application/pdf";
      const fileType = path.extname(fileName).substring(1).toLowerCase();
      switch (fileType) {
        case "zip": mimeType = "application/zip"; break;
      }

      // Ensure the file buffer is properly handled for both PDF and ZIP
      const buffer = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer);

      const redirectUrl = process.env.SERVER_PORT ? await PraiseChartsController.saveLocalFile(fileName, buffer) : await PraiseChartsController.saveS3File(fileName, mimeType, buffer);

      return { redirectUrl };
    });
  }

  @httpGet("/authUrl")
  public async praiseChartsAuthUrl(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const returnUrl = req.query.returnUrl as string;
      const { oauthToken, oauthTokenSecret } = await PraiseChartsHelper.getRequestToken(returnUrl);
      let authUrl = PraiseChartsHelper.getAuthorizeUrl(oauthToken);
      authUrl += "&XID=churchapps";
      return { authUrl, oauthToken, oauthTokenSecret };
    });
  }

  @httpGet("/access")
  public async praiseChartsTest(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id) return this.json({}, 401);
      const verifier = req.query.verifier as string;
      const token = req.query.token as string;
      const secret = req.query.secret as string;
      const result = await PraiseChartsHelper.getAccessToken(token, secret, verifier);

      const settings: Setting[] = [
        { keyName: "praiseChartsAccessToken", value: result.accessToken, userId: au.id, churchId: au.churchId },
        {
          keyName: "praiseChartsAccessTokenSecret",
          value: result.accessTokenSecret,
          userId: au.id,
          churchId: au.churchId
        }
      ];

      await this.repos.setting.saveAll(settings);

      return result;
    });
  }

  @httpGet("/library")
  public async praiseChartsCatalog(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id) return this.json({}, 401);
      const settings: Setting[] = await this.repos.setting.loadUser(au.churchId, au.id);
      const token = settings.find((s) => s.keyName === "praiseChartsAccessToken")?.value;
      const secret = settings.find((s) => s.keyName === "praiseChartsAccessTokenSecret")?.value;

      const result = await PraiseChartsHelper.searchLibraryAuth("", token, secret);

      return result;
    });
  }
}
