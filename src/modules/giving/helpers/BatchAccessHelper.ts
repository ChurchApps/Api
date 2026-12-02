import type { IPermission } from "@churchapps/apihelper";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import type { DonationBatchRepo } from "../repositories/DonationBatchRepo.js";
import type { DonationRepo } from "../repositories/DonationRepo.js";
import type { FundDonationRepo } from "../repositories/FundDonationRepo.js";

interface AccessUser { churchId: string; checkAccess: (permission: IPermission) => boolean }
type BatchRepos = {
  donationBatch: Pick<DonationBatchRepo, "load">;
  donation: Pick<DonationRepo, "load">;
  fundDonation: Pick<FundDonationRepo, "load">;
};

// Edit Donations may change anything. Enter Donations may only read, add or change donations in a batch that is still
// open, so a treasurer can close a counted batch and know it stays the way it was closed, and a counting team that holds
// Enter Donations alone never sees closed batches or giving history. Gifts that came through a payment gateway
// (they carry a transactionId) stay Edit Donations only.
export class BatchAccessHelper {
  public static isOpen(batch: { status?: string | null } | null | undefined) {
    return !!batch && batch.status !== "closed";
  }

  public static canEnter(au: AccessUser) {
    return au.checkAccess(Permissions.donations.edit) || au.checkAccess(Permissions.donations.enter);
  }

  // Closed batches are history: they need one of the permissions that already shows giving, not just Enter Donations.
  public static canSeeClosedBatches(au: AccessUser) {
    return au.checkAccess(Permissions.donations.viewSummary) || au.checkAccess(Permissions.donations.view) || au.checkAccess(Permissions.donations.edit);
  }

  public static async canSeeBatchDonations(repos: BatchRepos, au: AccessUser, batchId: string | null | undefined) {
    if (au.checkAccess(Permissions.donations.view)) return true;
    return au.checkAccess(Permissions.donations.enter) && (await this.isBatchOpen(repos, au.churchId, batchId));
  }

  public static async canSeeDonation(repos: BatchRepos, au: AccessUser, donation: { batchId?: string } | null | undefined) {
    if (au.checkAccess(Permissions.donations.view)) return true;
    return !!donation && this.canSeeBatchDonations(repos, au, donation.batchId);
  }

  public static async isBatchOpen(repos: BatchRepos, churchId: string, batchId: string | null | undefined) {
    if (!batchId) return false;
    return this.isOpen(await repos.donationBatch.load(churchId, batchId));
  }

  // The donation's current batch (when it exists) and the batch it is being saved into must both be open.
  public static async canChangeDonation(repos: BatchRepos, au: AccessUser, donation: { id?: string; batchId?: string }) {
    if (au.checkAccess(Permissions.donations.edit)) return true;
    if (!au.checkAccess(Permissions.donations.enter)) return false;
    if (donation.id) {
      const existing = await repos.donation.load(au.churchId, donation.id);
      if (existing && (existing.transactionId || !(await this.isBatchOpen(repos, au.churchId, existing.batchId)))) return false;
    }
    return this.isBatchOpen(repos, au.churchId, donation.batchId);
  }

  public static async canDeleteDonation(repos: BatchRepos, au: AccessUser, donationId: string) {
    if (au.checkAccess(Permissions.donations.edit)) return true;
    if (!au.checkAccess(Permissions.donations.enter)) return false;
    const existing = await repos.donation.load(au.churchId, donationId);
    return !!existing && !existing.transactionId && this.isBatchOpen(repos, au.churchId, existing.batchId);
  }

  // A fund split belongs to its donation, so it follows the donation's batch.
  public static async canChangeFundDonation(repos: BatchRepos, au: AccessUser, fundDonation: { id?: string; donationId?: string }) {
    if (au.checkAccess(Permissions.donations.edit)) return true;
    if (!au.checkAccess(Permissions.donations.enter)) return false;
    if (fundDonation.id) {
      const existing = await repos.fundDonation.load(au.churchId, fundDonation.id);
      if (existing && !(await this.canDeleteDonation(repos, au, existing.donationId))) return false;
    }
    return !!fundDonation.donationId && this.canDeleteDonation(repos, au, fundDonation.donationId);
  }

  public static async canDeleteFundDonation(repos: BatchRepos, au: AccessUser, id: string) {
    if (au.checkAccess(Permissions.donations.edit)) return true;
    if (!au.checkAccess(Permissions.donations.enter)) return false;
    const existing = await repos.fundDonation.load(au.churchId, id);
    return !!existing && this.canDeleteDonation(repos, au, existing.donationId);
  }
}
