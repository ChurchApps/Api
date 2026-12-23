import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";

export class ChurchCurrencyHelper {
  // The currency a church's prices are in: the first gateway's, else the church's "currency" setting, else usd
  // (the apps' CurrencyHelper.loadCurrency rule).
  public static async load(churchId: string): Promise<string> {
    try {
      const givingRepos = await RepoManager.getRepos<{ gateway: { loadAll(churchId: string): Promise<{ currency?: string }[]> } }>("giving");
      const gateways = await givingRepos.gateway.loadAll(churchId);
      if (Array.isArray(gateways) && gateways[0]?.currency) return gateways[0].currency.toLowerCase();
      const membershipRepos = await RepoManager.getRepos<{ setting: { loadMulipleChurches(keyNames: string[], churchIds: string[]): Promise<{ value?: string }[]> } }>("membership");
      const settings = await membershipRepos.setting.loadMulipleChurches(["currency"], [churchId]);
      return (settings?.[0]?.value || "usd").toLowerCase();
    } catch {
      return "usd";
    }
  }
}
