import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { GivingBaseController } from "./GivingBaseController.js";
import { Donation, Gateway } from "../models/index.js";
import { DonationSummaryRow, FailedDonationRow, MergedSummaryRow, PersonSummaryRow } from "./types.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { GatewayService } from "../../../shared/helpers/GatewayService.js";
import { ExchangeRateHelper } from "../../../shared/helpers/ExchangeRateHelper.js";
import { DunningHelper } from "../helpers/DunningHelper.js";
import { BatchAccessHelper } from "../helpers/BatchAccessHelper.js";

@controller("/giving/donations")
export class DonationController extends GivingBaseController {
  @httpGet("/kpis")
  public async getKpis(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.viewSummary)) return this.json({}, 401);
      else {
        const startDate = req.query.startDate ? new Date(req.query.startDate.toString()) : new Date(2000, 1, 1);
        const endDate = req.query.endDate ? new Date(req.query.endDate.toString()) : new Date();
        const fundId = req.query.fundId?.toString() || "";
        const result = await this.repos.donation.loadDashboardKpis(au.churchId, startDate, endDate, fundId || undefined);
        const { currency, rates } = await this.loadChurchRates(au.churchId);
        const giving = ExchangeRateHelper.convertTotals(result.amountsByCurrency.map((r) => ({ currency: r.currency, amount: r.totalGiving })), currency, rates);
        const gifts = ExchangeRateHelper.convertTotals(result.amountsByCurrency.map((r) => ({ currency: r.currency, amount: r.giftSum })), currency, rates);
        const giftRows = result.amountsByCurrency.reduce((sum, r) => sum + Number(r.giftRows || 0), 0);
        return {
          totalGiving: giving.totalAmount,
          avgGift: giftRows > 0 ? gifts.totalAmount / giftRows : 0,
          donorCount: result.donorCount,
          donationCount: result.donationCount,
          currency,
          isConverted: giving.isConverted,
          amountsByCurrency: giving.amountsByCurrency
        };
      }
    });
  }

  // Read-only: lets a client that already shows gifts in their own currency (B1App DonatePage) total them
  // in the church currency with the same server-owned rates. Rates are never accepted from a client.
  @httpGet("/exchange-rates")
  public async getExchangeRates(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { currency, rates, asOf } = await this.loadChurchRates(au.churchId);
      return { base: currency, rates, asOf };
    });
  }

  @httpGet("/summary")
  public async getSummary(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.viewSummary)) return this.json({}, 401);
      else {
        const startDate = req.query.startDate ? new Date(req.query.startDate.toString()) : new Date(2000, 1, 1);
        const endDate = req.query.endDate ? new Date(req.query.endDate.toString()) : new Date();
        const type = req.query.type?.toString() || "";
        if (type === "person") {
          const result = (await this.repos.donation.loadPersonBasedSummary(au.churchId, startDate, endDate)) as PersonSummaryRow[];
          const { currency, rates } = await this.loadChurchRates(au.churchId);
          const converted = result.map((r) => ({
            ...r,
            donationAmount: ExchangeRateHelper.convert(r.donationAmount, r.currency, currency, rates),
            fundAmount: ExchangeRateHelper.convert(r.fundAmount, r.currency, currency, rates)
          }));
          return this.repos.donation.convertAllToPersonSummary(au.churchId, converted);
        }
        const result = (await this.repos.donation.loadSummary(au.churchId, startDate, endDate)) as DonationSummaryRow[];
        const { currency, rates } = await this.loadChurchRates(au.churchId);
        return this.repos.donation.convertAllToSummary(au.churchId, this.mergeSummaryCurrencies(result, currency, rates));
      }
    });
  }

  // loadSummary returns one row per week + fund + currency; fold the currencies back into one converted row.
  private mergeSummaryCurrencies(rows: DonationSummaryRow[], currency: string, rates: Record<string, number>) {
    const merged = new Map<string, MergedSummaryRow>();
    rows.forEach((r) => {
      const key = new Date(r.week).getTime() + "|" + r.fundName;
      const amount = ExchangeRateHelper.convert(r.totalAmount, r.currency, currency, rates);
      const existing = merged.get(key);
      if (existing) existing.totalAmount = Number((existing.totalAmount + amount).toFixed(2));
      else merged.set(key, { week: r.week, fundName: r.fundName, totalAmount: amount });
    });
    return Array.from(merged.values());
  }

  @httpGet("/my")
  public async getMy(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Opt-in: statements and older copies of the app add up every row they get.
      const result = await this.repos.donation.loadByPersonId(au.churchId, au.personId, false, req.query.includePending === "1");
      return this.repos.donation.convertAllToModel(au.churchId, result);
    });
  }

  @httpGet("/my/summary")
  public async getMySummary(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const year = parseInt(req.query.year?.toString() || "", 10) || new Date().getFullYear();
      const rows = await this.repos.donation.loadPersonYearTotals(au.churchId, au.personId, year);
      const { currency, rates } = await this.loadChurchRates(au.churchId);
      const converted = ExchangeRateHelper.convertTotals(rows.map((r) => ({ currency: r.currency, amount: Number(r.amount || 0) })), currency, rates);
      return { year, total: converted.totalAmount, count: rows.reduce((sum, r) => sum + Number(r.donationCount || 0), 0), currency, isConverted: converted.isConverted };
    });
  }

  @httpGet("/failed")
  public async getFailed(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.donations.view)) return this.json({}, 401);
      const rows = (await this.repos.donation.loadFailed(au.churchId)) as FailedDonationRow[];
      const gateways: Gateway[] = await this.repos.gateway.loadAll(au.churchId);
      const canRetry = gateways.some((g) => GatewayService.supportsRetry(g));
      return rows.map((row) => ({ ...this.repos.donation.convertToModel(au.churchId, row), gatewayMessage: row.gatewayMessage, canRetry: canRetry && !DunningHelper.isOneTime(row) }));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!BatchAccessHelper.canEnter(au) && !au.checkAccess(Permissions.donations.view)) return this.json({}, 401);
      const data = await this.repos.donation.load(au.churchId, id);
      // Enter Donations reads a gift only while its batch is open; a missing id is 401 too, so ids cannot be probed.
      if (!(await BatchAccessHelper.canSeeDonation(this.repos, au, data))) return this.json({}, 401);
      if (!data) return this.json({}, 404);
      return this.repos.donation.convertToModel(au.churchId, data);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const personId = req.query?.personId?.toString() || "";
      const canView = au.checkAccess(Permissions.donations.view);
      const canBatch = req.query.batchId !== undefined && (await BatchAccessHelper.canSeeBatchDonations(this.repos, au, req.query.batchId.toString()));
      if (!canView && !canBatch && (!personId || personId !== au.personId)) return this.json({}, 401);
      else {
        let result;
        if (canBatch) result = await this.repos.donation.loadByBatchId(au.churchId, req.query.batchId.toString());
        else if (personId) result = await this.repos.donation.loadByPersonId(au.churchId, personId, canView && req.query.includeNonDeductible === "1");
        else if (req.query.startDate !== undefined || req.query.endDate !== undefined) {
          // A church's full history can pass Lambda's 6MB response limit; giving statements ask for one year.
          const startDate = req.query.startDate?.toString() ?? "";
          const endDate = req.query.endDate?.toString() ?? "";
          const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d).getTime());
          if (!isDay(startDate) || !isDay(endDate)) return this.json({ error: "startDate and endDate must be YYYY-MM-DD" }, 400);
          result = await this.repos.donation.loadByDateRange(au.churchId, startDate, endDate);
        } else result = await this.repos.donation.loadAll(au.churchId);
        return this.repos.donation.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Donation[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!BatchAccessHelper.canEnter(au)) return this.json({}, 401);
      for (const donation of req.body) {
        if (!(await BatchAccessHelper.canChangeDonation(this.repos, au, donation))) return this.json({ error: "This batch is closed." }, 403);
      }
      const promises: Promise<Donation>[] = [];
      // Gifts from one donor in the same request (a CSV import with a row per fund) are saved one after another,
      // so a trigger's "Only once per person" and First-Time Donor checks see the earlier gift. Other donors still run side by side.
      const byDonor = new Map<string, Promise<Donation>>();
      req.body.forEach((donation) => {
        donation.churchId = au.churchId;
        // Stamped here, never from the client, and left alone on edits (including people merges).
        if (!donation.id) donation.enteredBy = au.personId;
        else delete donation.enteredBy;
        // New gifts may carry their fund rows so they exist before donation.created fires; only new rows, never ids.
        const fundDonations = donation.id ? undefined : (donation.fundDonations || []).map((fd) => ({ fundId: fd.fundId, amount: fd.amount }));
        delete donation.fundDonations;
        const save = () => this.repos.donation.save(donation, fundDonations);
        const earlier = donation.personId ? byDonor.get(donation.personId) : undefined;
        const saved = earlier ? earlier.then(save) : save();
        if (donation.personId) byDonor.set(donation.personId, saved);
        promises.push(saved);
      });
      const result = await Promise.all(promises);
      return this.repos.donation.convertAllToModel(au.churchId, result);
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!BatchAccessHelper.canEnter(au)) return this.json({}, 401);
      else if (!(await BatchAccessHelper.canDeleteDonation(this.repos, au, id))) return this.json({ error: "This batch is closed." }, 403);
      else {
        await this.repos.donation.delete(au.churchId, id);
        return this.json({});
      }
    });
  }
}
