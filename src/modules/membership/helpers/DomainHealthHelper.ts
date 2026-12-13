import axios, { type AxiosRequestConfig } from "axios";
import { RepoManager } from "../../../shared/infrastructure/index.js";
import { Repos } from "../repositories/index.js";
import { Domain } from "../models/index.js";
import { UrlValidator } from "../../../shared/webhooks/UrlValidator.js";
import { runOwnedTenantJob } from "../../../shared/infrastructure/demo/tenantJobs.js";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { SafeHttp } from "../../../shared/webhooks/SafeHttp.js";

export class DomainHealthHelper {

  static async verifyDomain(domainName: string): Promise<boolean> {
    const url = "https://" + domainName + "/.well-known/acme-challenge/";
    if (await UrlValidator.validate(url)) return false;
    try {
      // The domain is church-supplied: don't follow redirects, and re-check the IP actually connected to.
      const response = await axios.get(url, {
        timeout: 10000,
        maxRedirects: 0,
        lookup: SafeHttp.guardedLookup as AxiosRequestConfig["lookup"],
        validateStatus: () => true
      });
      const contentType = String(response.headers["content-type"] || "");
      if (contentType.includes("application/json") && response.data && typeof response.data === "object" && "error" in response.data) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  static async checkUncheckedDomains(): Promise<Domain[]> {
    const repos = await RepoManager.getRepos<Repos>("membership");
    const store = demoStore();
    const domains: Domain[] = [];
    await runOwnedTenantJob(async () => {
      const rows = await repos.domain.loadUnchecked();
      await Promise.all(rows.map(async (domain) => {
        if (store && !store.current()?.owned && await store.owns(domain.churchId)) return;
        domains.push(domain);
        if (!domain.domainName || !domain.id) return;
        const isValid = await this.verifyDomain(domain.domainName);
        domain.lastChecked = new Date();
        domain.isStale = !isValid;
        await repos.domain.save(domain);
      }));
    });

    return domains;
  }
}
