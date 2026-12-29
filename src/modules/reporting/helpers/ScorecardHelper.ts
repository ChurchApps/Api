import jwt from "jsonwebtoken";
import { Environment } from "../../../shared/helpers/index.js";
import { readSsmParameters } from "../../../shared/helpers/SsmParameters.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

const COMPUTERS_PER_CHURCH = 3; // our guess
const SPENDING = 14364; // a month, all of 2025's spending

// What a church would pay elsewhere each month. Checked December 2026; the scorecard's notes in B1 Admin list them too.
const EQUIVALENTS = [
  { key: "b1Admin", name: "B1 Admin", price: 72, product: "Tithely Church Management" },
  { key: "b1", name: "B1", price: 108, product: "Tithely Church App and Website" },
  { key: "lessons", name: "Lessons", price: 1023 / 12, product: "Orange 252 Kids, 26 to 50 children" },
  { key: "freeplay", name: "FreePlay", price: 19.99, product: "Playlister, one screen" },
  { key: "freeshow", name: "FreeShow", price: 667 / 12, product: `ProPresenter, ${COMPUTERS_PER_CHURCH} seats` }
];

const count = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
const dollars = (n: number) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export class ScorecardHelper {
  // FreeShow has no login. It reports to Google Analytics under one id per computer, so its churches are an estimate.
  // Adds them, and the figures that need them, each with a "How" field that B1 Admin shows on hover. Without a key, or if Google fails, they stay empty.
  static async addEstimates(rows: Record<string, unknown>[]): Promise<void> {
    let months: Record<string, number> = {};
    try {
      if (rows.length > 0) months = await this.computersByMonth(rows[0].month as string);
    } catch (e) {
      console.error("Scorecard: could not read FreeShow's use from Google Analytics", e);
    }
    for (const row of rows) {
      const computers = months[row.month as string];
      if (!computers) continue;
      const signedIn = Number(row.signedIn);
      const freeshow = Math.round(computers / COMPUTERS_PER_CHURCH);
      const churches = signedIn + freeshow;
      row.freeshow = freeshow;
      const parts = EQUIVALENTS.map((e) => ({ ...e, churches: Number(row[e.key]) }));
      const total = parts.reduce((sum, e) => sum + e.churches * e.price, 0);
      Object.assign(row, {
        freeshowHow: `${count(computers)} computers ÷ ${COMPUTERS_PER_CHURCH} a church`,
        churches,
        churchesHow: `${count(signedIn)} signed in + ${count(freeshow)} using FreeShow (estimate)`,
        costPerChurch: SPENDING / churches,
        costPerChurchHow: `$${count(SPENDING)} spent a month ÷ ${count(churches)} active churches`,
        equivalentPerChurch: total / churches,
        equivalentPerChurchHow: [
          ...parts.map((e) => `${e.name}: ${count(e.churches)} churches × ${dollars(e.price)} (${e.product})`),
          `Total $${count(total)} ÷ ${count(churches)} active churches`
        ].join("\n")
      });
    }
  }

  // A Google service account key, with the Analytics property's number added as "property".
  private static async key(): Promise<{ property?: string; client_email: string; private_key: string } | null> {
    const name = "/prod/freeShowAnalytics";
    const value = process.env.FREESHOW_ANALYTICS || (Environment.currentEnvironment === "prod" ? (await readSsmParameters([name], undefined, { attempts: 1 }))[name] : "");
    return value ? JSON.parse(value) : null;
  }

  private static async computersByMonth(firstMonth: string): Promise<Record<string, number>> {
    const key = await this.key();
    if (!key?.property) return {};
    const assertion = jwt.sign({ scope: "https://www.googleapis.com/auth/analytics.readonly" }, key.private_key, { algorithm: "RS256", issuer: key.client_email, audience: TOKEN_URL, expiresIn: "5m" });
    const { access_token } = await this.post(TOKEN_URL, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }) as { access_token: string };
    const report = await this.post(`https://analyticsdata.googleapis.com/v1beta/properties/${key.property}:runReport`, {
      dateRanges: [{ startDate: `${firstMonth}-01`, endDate: "yesterday" }],
      dimensions: [{ name: "yearMonth" }],
      metrics: [{ name: "activeUsers" }]
    }, access_token) as { rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[] };
    return Object.fromEntries((report.rows || []).map((r) => {
      const month = r.dimensionValues[0].value;
      return [`${month.substring(0, 4)}-${month.substring(4)}`, Number(r.metricValues[0].value)];
    }));
  }

  private static async post(url: string, body: object, token?: string): Promise<unknown> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`Google answered ${response.status}`);
    return response.json();
  }
}
