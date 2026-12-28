import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { Church } from "../../models/index.js";

const save = mock.fn();
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: async () => ({ church: { save } }) } } });
mock.module("../index.js", { exports: { Environment: { hubspotKey: "key" } } });

const { GeoHelper } = await import("../GeoHelper.js");
const { HubspotHelper } = await import("../HubspotHelper.js");

afterEach(() => { mock.restoreAll(); save.mock.resetCalls(); });

describe("GeoHelper", () => {
  const church = (): Church => ({ address1: "1 main", address2: "", city: "x", state: "OK", zip: "1", country: "US" });

  it("saves the address and position OpenStreetMap finds", async () => {
    mock.method(globalThis, "fetch", async () => Response.json([{ lat: "36.1", lon: "-95.9", address: { house_number: "1", road: "Main Street", town: "Tulsa", state: "Oklahoma", postcode: "74103", country: "United States" } }]));
    const c = church();
    await GeoHelper.updateChurchAddress(c);
    assert.deepEqual([c.address1, c.city, c.state, c.zip, c.country, c.latitude, c.longitude], ["1 Main Street", "Tulsa", "Oklahoma", "74103", "United States", 36.1, -95.9]);
    assert.equal(save.mock.callCount(), 1);
  });

  it("keeps the typed address when only the area is found, and saves nothing when nothing is", async () => {
    mock.method(globalThis, "fetch", async () => Response.json([{ lat: "36.1", lon: "-95.9", address: { city: "Tulsa" } }]));
    const c = church();
    await GeoHelper.updateChurchAddress(c);
    assert.equal(c.address1, "1 main");
    assert.equal(c.latitude, 36.1);
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => Response.json([]));
    await GeoHelper.updateChurchAddress(church());
    assert.equal(save.mock.callCount(), 1);
  });
});

describe("HubspotHelper.register", () => {
  it("creates the company and contact, then links them", async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      calls.push({ method: init.method, path: new URL(url).pathname, body: JSON.parse(init.body as string) });
      return Response.json({ id: url.endsWith("companies") ? "co1" : "ct1" }, { status: 201 });
    });
    await HubspotHelper.register("CHU1", "Grace", "Ann", "Lee", "1 Main", "Tulsa", "OK", "74103", "US", "ann@example.com", "B1");
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST /crm/v3/objects/companies", "POST /crm/v3/objects/contacts", "PUT /crm/v4/objects/companies/co1/associations/contacts/ct1"]);
    assert.deepEqual(calls[2].body, [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 280 }]);
  });
});
