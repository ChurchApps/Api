import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { GivingBaseController } from "./GivingBaseController.js";
import { FundDonation } from "../models/index.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { BatchAccessHelper } from "../helpers/BatchAccessHelper.js";
import { ExchangeRateHelper } from "../../../shared/helpers/ExchangeRateHelper.js";

@controller("/giving/funddonations")
export class FundDonationController extends GivingBaseController {
  @httpGet("/my")
  public async getMy(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return this.repos.fundDonation.loadByPersonId(au.churchId, au.personId);
    });
  }

  // Fund total in the church currency, for the same fundId/startDate/endDate filter as the list below.
  @httpGet("/totals")
  public async getTotals(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.view)) return this.json({}, 401);
      const fundId = req.query.fundId?.toString() || "";
      if (!fundId) return this.json({ error: "fundId is required" }, 400);
      const startDate = req.query.startDate ? new Date(req.query.startDate.toString()) : undefined;
      const endDate = req.query.endDate ? new Date(req.query.endDate.toString()) : undefined;
      const rows = await this.repos.fundDonation.loadFundTotalsByCurrency(au.churchId, fundId, startDate, endDate);
      const { currency, rates } = await this.loadChurchRates(au.churchId);
      return ExchangeRateHelper.convertTotals(rows, currency, rates);
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.view)) return this.json({}, 401);
      else return this.repos.fundDonation.convertToModel(au.churchId, await this.repos.fundDonation.load(au.churchId, id));
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Enter Donations reads the fund splits of gifts in an open batch; every other query needs View Donations.
      if (req.query.batchId !== undefined) {
        const batchId = req.query.batchId.toString();
        if (!(await BatchAccessHelper.canSeeBatchDonations(this.repos, au, batchId))) return this.json({}, 401);
        return this.repos.fundDonation.convertAllToModel(au.churchId, await this.repos.fundDonation.loadByBatchId(au.churchId, batchId));
      }
      if (req.query.donationId !== undefined && !au.checkAccess(Permissions.donations.view)) {
        const donationId = req.query.donationId.toString();
        if (!(await BatchAccessHelper.canSeeDonation(this.repos, au, await this.repos.donation.load(au.churchId, donationId)))) return this.json({}, 401);
        return this.repos.fundDonation.convertAllToModel(au.churchId, await this.repos.fundDonation.loadByDonationId(au.churchId, donationId));
      }
      if (!au.checkAccess(Permissions.donations.view)) return this.json({}, 401);
      else {
        let result;

        if (req.query.donationId !== undefined) {
          result = await this.repos.fundDonation.loadByDonationId(au.churchId, req.query.donationId.toString());
        } else if (req.query.personId !== undefined) {
          result = await this.repos.fundDonation.loadByPersonId(au.churchId, req.query.personId.toString());
        } else if (req.query.fundId !== undefined) {
          if (req.query.startDate === undefined) {
            result = await this.repos.fundDonation.loadByFundId(au.churchId, req.query.fundId.toString());
          } else {
            const startDate = new Date(req.query.startDate.toString());
            const endDate = new Date(req.query.endDate!.toString());
            result = await this.repos.fundDonation.loadByFundIdDate(au.churchId, req.query.fundId.toString(), startDate, endDate);
          }
        } else if (req.query.fundName !== undefined) {
          // Support for fund name queries (previously in /basic endpoint)
          if (req.query.startDate === undefined) {
            result = await this.repos.fundDonation.loadByFundName(au.churchId, req.query.fundName.toString());
          } else {
            const startDate = new Date(req.query.startDate.toString());
            const endDate = new Date(req.query.endDate!.toString());
            result = await this.repos.fundDonation.loadByFundNameDate(au.churchId, req.query.fundName.toString(), startDate, endDate);
          }
        } else {
          if (req.query.startDate !== undefined) {
            result = await this.repos.fundDonation.loadAllByDate(au.churchId, new Date(req.query.startDate.toString()), new Date(req.query.endDate!.toString()));
          } else {
            result = await this.repos.fundDonation.loadAll(au.churchId);
          }
        }
        return this.repos.fundDonation.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, FundDonation[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!BatchAccessHelper.canEnter(au)) return this.json({}, 401);
      for (const fundDonation of req.body) {
        if (!(await BatchAccessHelper.canChangeFundDonation(this.repos, au, fundDonation))) return this.json({ error: "This batch is closed." }, 403);
      }
      const promises: Promise<FundDonation>[] = [];
      req.body.forEach((funddonation) => {
        funddonation.churchId = au.churchId;
        promises.push(this.repos.fundDonation.save(funddonation));
      });
      const result = await Promise.all(promises);
      return this.repos.fundDonation.convertAllToModel(au.churchId, result);
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!BatchAccessHelper.canEnter(au)) return this.json({}, 401);
      else if (!(await BatchAccessHelper.canDeleteFundDonation(this.repos, au, id))) return this.json({ error: "This batch is closed." }, 403);
      else {
        await this.repos.fundDonation.delete(au.churchId, id);
        return this.json({});
      }
    });
  }
}
