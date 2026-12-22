import { Fund, FundDonation } from "./index.js";

export type DonationStatus = "pending" | "complete" | "failed" | "refunded";

export class Donation {
  public id?: string;
  public churchId?: string;
  public batchId?: string;
  public personId?: string;
  // A "YYYY-MM-DD" string is stored as is; a Date is stored as the server's calendar day.
  public donationDate?: Date | string;
  public amount?: number;
  public currency?: string;
  public method?: string;
  public methodDetails?: string;
  public notes?: string;
  // Donor-facing memo, printed on statements. notes stays internal.
  public memo?: string;
  public entryTime?: Date;
  public enteredBy?: string;
  public status?: DonationStatus;
  public transactionId?: string;
  public fund?: Fund;
  // Request-only: fund rows saved with a new donation, before donation.created fires.
  public fundDonations?: FundDonation[];
}
