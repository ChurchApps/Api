import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toConnections, type OAuthConnectionRow } from "../OAuthConnectionHelper.js";

const now = new Date("2026-05-19T00:00:00Z");
const future = new Date("2026-08-01T00:00:00Z");
const past = new Date("2026-01-01T00:00:00Z");

describe("toConnections", () => {
  it("returns an empty array for empty/absent input", () => {
    assert.deepEqual(toConnections([], now), []);
    assert.deepEqual(toConnections(undefined, now), []);
  });

  it("maps a live token row to a connection", () => {
    const conn = { id: "tok1", clientId: "cid1", clientName: "Zapier", scopes: "people:read", createdAt: past, expiresAt: future };
    assert.deepEqual(toConnections([conn], now), [conn]);
  });

  it("drops tokens whose refresh window has already expired", () => {
    const rows = [
      { id: "live", clientId: "c", clientName: "A", scopes: "", createdAt: past, expiresAt: future },
      { id: "dead", clientId: "c", clientName: "B", scopes: "", createdAt: past, expiresAt: past }
    ];
    assert.deepEqual(toConnections(rows, now).map((c) => c.id), ["live"]);
  });

  it("falls back to clientId when the client name is missing", () => {
    const rows: OAuthConnectionRow[] = [{ id: "t", clientId: "cid-xyz", clientName: null, scopes: null, createdAt: past, expiresAt: future }];
    const result = toConnections(rows, now);
    assert.equal(result[0].clientName, "cid-xyz");
    assert.equal(result[0].scopes, "");
  });
});

describe("toConnections refresh rotation (#1024)", () => {
  it("hides a token kept only for the rotation grace window", () => {
    const rows = [
      { id: "current", clientId: "fp", clientName: "FreePlay", scopes: "", createdAt: now, expiresAt: future },
      { id: "rotated", clientId: "fp", clientName: "FreePlay", scopes: "", createdAt: past, expiresAt: future, replacedById: "current" }
    ];
    assert.deepEqual(toConnections(rows, now).map((c) => c.id), ["current"]);
  });
});
