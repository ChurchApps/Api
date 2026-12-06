jest.mock("../index.js", () => ({ Environment: { mauticUrl: "https://mautic.test", mauticUser: "u", mauticPassword: "p" } }));

import { MauticHelper } from "../MauticHelper.js";

// Production: POST /api/companies/new answered 400 "companyaddress1: This value is too long. It should have 64 characters
// or less." for churches registered with a long street address, so the whole Mautic sync for that church failed.
describe("MauticHelper.register", () => {
  const calls: { path: string; body: Record<string, string> }[] = [];

  beforeEach(() => {
    calls.length = 0;
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      const path = url.replace("https://mautic.test", "");
      const body: Record<string, string> = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ path, body });
      if (path === "/api/companies/new" && (body.companyaddress1.length > 64 || body.companyname.length > 64)) return { ok: false, status: 400, text: async () => "companyaddress1: This value is too long." } as Response;
      if (path === "/api/companies/new") return { ok: true, status: 200, json: async () => ({ company: { id: 7 } }) } as Response;
      if (path === "/api/contacts/new") return { ok: true, status: 200, json: async () => ({ contact: { id: 9 } }) } as Response;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as typeof fetch;
  });

  it("registers a church whose street address is longer than Mautic's 64-character company field", async () => {
    const address = "1234 Very Long Church Campus Boulevard, Building C, Suite 400, Rear Entrance";
    await expect(MauticHelper.register("CHURCH1", "Grace Church", "Demo", "User", address, "Springfield", "IL", "62701", "US", "demo@example.com", "B1Admin")).resolves.toBeUndefined();
    const company = calls.find((c) => c.path === "/api/companies/new")!.body;
    expect(company.companyaddress1).toBe(address.substring(0, 64));
    expect(calls.map((c) => c.path)).toContain("/api/companies/7/contact/9/add");
  });

  // Production: POST /api/contacts/new answered the same 400 for address1 once the company field was clipped.
  it("clips the contact's address1 to Mautic's 64-character field too", async () => {
    const address = "1234 Very Long Church Campus Boulevard, Building C, Suite 400, Rear Entrance";
    await MauticHelper.register("CHURCH1", "Grace Church", "Demo", "User", address, "Springfield", "IL", "62701", "US", "demo@example.com", "B1Admin");
    const contact = calls.find((c) => c.path === "/api/contacts/new")!.body;
    expect(contact.address1).toBe(address.substring(0, 64));
  });

  // Production 2026-12-01: "companyname: This value is too long. It should have 64 characters or less." for a church
  // registered with a long name, so its company (and the contact link) never reached Mautic.
  it("clips a church name longer than Mautic's 64-character companyname field", async () => {
    const name = "The First Evangelical Community Church of the Greater Springfield Metropolitan Area";
    await expect(MauticHelper.register("CHURCH1", name, "Demo", "User", "1 Main St", "Springfield", "IL", "62701", "US", "demo@example.com", "B1Admin")).resolves.toBeUndefined();
    const company = calls.find((c) => c.path === "/api/companies/new")!.body;
    expect(company.companyname).toBe(name.substring(0, 64));
    expect(calls.map((c) => c.path)).toContain("/api/companies/7/contact/9/add");
  });
});
