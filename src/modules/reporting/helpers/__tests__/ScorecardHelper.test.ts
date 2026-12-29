import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import jwt from "jsonwebtoken";
import { ScorecardHelper } from "../ScorecardHelper.js";

describe("ScorecardHelper", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const connect = () => { process.env.FREESHOW_ANALYTICS = JSON.stringify({ property: "123", client_email: "reader@example.com", private_key: privateKey }); };
  afterEach(() => { delete process.env.FREESHOW_ANALYTICS; mock.restoreAll(); });

  it("estimates churches from computers, and leaves a month Google doesn't have empty", async () => {
    connect();
    const calls: { url: string; body: { assertion?: string; dateRanges?: { startDate: string }[] }; headers: Record<string, string> }[] = [];
    mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> });
      return Response.json(url.includes("token") ? { access_token: "t" } : { rows: [{ dimensionValues: [{ value: "202610" }], metricValues: [{ value: "9000" }] }] });
    });
    const rows: Record<string, unknown>[] = [{ month: "2026-10", signedIn: 1000, b1Admin: 500, b1: 700, lessons: 120, freeplay: 100 }, { month: "2026-11", signedIn: 600 }];
    await ScorecardHelper.addEstimates(rows);
    // 500×72 + 700×108 + 120×85.25 + 100×19.99 + 3000×55.5833
    const { equivalentPerChurch, costPerChurch, ...rest } = rows[0];
    assert.equal((equivalentPerChurch as number).toFixed(4), (290579 / 4000).toFixed(4));
    assert.equal(costPerChurch, 3.591);
    assert.equal(rest.churches, 4000);
    assert.equal(rest.freeshowHow, "9,000 computers ÷ 3 a church");
    assert.equal(rest.churchesHow, "1,000 signed in + 3,000 using FreeShow (estimate)");
    assert.equal(rest.costPerChurchHow, "$14,364 spent a month ÷ 4,000 active churches");
    const how = (rest.equivalentPerChurchHow as string).split("\n");
    assert.equal(how.length, 6);
    assert.equal(how[4], "FreeShow: 3,000 churches × $55.58 (ProPresenter, 3 seats)");
    assert.equal(how[5], "Total $290,579 ÷ 4,000 active churches");
    assert.deepEqual(rows[1], { month: "2026-11", signedIn: 600 });
    const claims = jwt.verify(calls[0].body.assertion, publicKey, { algorithms: ["RS256"], audience: calls[0].url, issuer: "reader@example.com" }) as jwt.JwtPayload;
    assert.equal(claims.scope, "https://www.googleapis.com/auth/analytics.readonly");
    assert.equal(calls[1].url, "https://analyticsdata.googleapis.com/v1beta/properties/123:runReport");
    assert.equal(calls[1].headers.Authorization, "Bearer t");
    assert.equal(calls[1].body.dateRanges[0].startDate, "2026-10-01");
  });

  it("asks nobody without a key, and never fails the report", async () => {
    const fetched = mock.method(globalThis, "fetch", async () => new Response("", { status: 403 }));
    mock.method(console, "error", () => undefined);
    const rows: Record<string, unknown>[] = [{ month: "2026-10" }];
    await ScorecardHelper.addEstimates(rows);
    assert.equal(fetched.mock.callCount(), 0);
    connect();
    await ScorecardHelper.addEstimates(rows);
    assert.deepEqual(rows, [{ month: "2026-10" }]);
  });
});
