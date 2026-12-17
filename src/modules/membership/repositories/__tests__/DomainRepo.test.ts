import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { ...await import("@churchapps/apihelper"), UniqueIdHelper: { shortId: () => "dom_gen" } } });

const { DomainRepo, verifiedHostPairs } = await import("../DomainRepo.js");

interface Call {
  method: string;
  args: unknown[];
}

function recordingDb(opts: { execute?: unknown; executeTakeFirst?: unknown; takeFirstQueue?: unknown[] } = {}) {
  const calls: Call[] = [];
  const queue = opts.takeFirstQueue ? [...opts.takeFirstQueue] : null;
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => opts.execute ?? [];
      if (prop === "executeTakeFirst") return async () => (queue ? queue.shift() : (opts.executeTakeFirst ?? null));
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}
const firstArg = (calls: Call[], method: string) => calls.find((c) => c.method === method)?.args[0] as Record<string, unknown>;
const whereCalls = (calls: Call[]) => calls.filter((c) => c.method === "where");

describe("DomainRepo siteId persistence", () => {
  // jest.restoreAllMocks() (Jest 29): getDb is the only mock, so reset it.
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });

  it("create defaults siteId to '' when absent", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new DomainRepo().save({ churchId: "c1", domainName: "x.com" });
    assert.equal(firstArg(calls, "values").siteId, "");
  });

  it("update writes the provided siteId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new DomainRepo().save({ id: "d1", churchId: "c1", domainName: "x.com", siteId: "s1" });
    assert.equal(firstArg(calls, "set").siteId, "s1");
  });

  it("clearSiteId sets siteId='' scoped by churchId + siteId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new DomainRepo().clearSiteId("c1", "s1");
    assert.equal(firstArg(calls, "updateTable"), "domains");
    assert.deepEqual(firstArg(calls, "set"), { siteId: "" });
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "siteId" && c.args[2] === "s1"), true);
  });
});

describe("DomainRepo.loadPairs", () => {
  // jest.restoreAllMocks() (Jest 29): getDb is the only mock, so reset it.
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });

  it("joins sites and dials via COALESCE(NULLIF(s.subDomain, ...))", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new DomainRepo().loadPairs();
    assert.equal(calls.some((c) => c.method === "leftJoin" && c.args[0] === "sites as s"), true);
    const selectCall = calls.find((c) => c.method === "select");
    const serialized = (selectCall!.args[0] as Array<{ toOperationNode?: () => unknown }>)
      .filter((a) => a && typeof a === "object" && typeof a.toOperationNode === "function")
      .map((a) => JSON.stringify(a.toOperationNode()))
      .join(" ");
    assert.ok(serialized.includes("COALESCE"));
  });

  it("excludes www.*, empty, and space-containing domainName rows", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new DomainRepo().loadPairs();
    const wheres = calls.filter((c) => c.method === "where");
    assert.equal(wheres.some((c) => c.args[0] === "d.domainName" && c.args[1] === "not like" && c.args[2] === "%www.%"), true);
    assert.equal(wheres.some((c) => c.args[0] === "d.domainName" && c.args[1] === "<>" && c.args[2] === ""), true);
    assert.equal(wheres.some((c) => c.args[0] === "d.domainName" && c.args[1] === "not like" && c.args[2] === "% %"), true);
  });
});

describe("DomainRepo.loadByName", () => {
  // jest.restoreAllMocks() (Jest 29): getDb is the only mock, so reset it.
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });

  it("lowercases the input and returns an exact hit, joining sites", async () => {
    const { proxy, calls } = recordingDb({ takeFirstQueue: [{ id: "d1", domainName: "x.com" }] });
    getDb.mock.mockImplementation(() => proxy);
    const row = await new DomainRepo().loadByName("X.com");
    assert.deepEqual(row, { id: "d1", domainName: "x.com" });
    assert.equal(calls.some((c) => c.method === "leftJoin" && c.args[0] === "sites as s"), true);
    assert.equal(whereCalls(calls).some((c) => c.args[0] === "d.domainName" && c.args[2] === "x.com"), true);
  });

  it("retries once with the bare domain when a www.* lookup misses", async () => {
    const { proxy, calls } = recordingDb({ takeFirstQueue: [undefined, { id: "d1", domainName: "x.com" }] });
    getDb.mock.mockImplementation(() => proxy);
    const row = await new DomainRepo().loadByName("www.X.com");
    assert.deepEqual(row, { id: "d1", domainName: "x.com" });
    const domWheres = whereCalls(calls).filter((c) => c.args[0] === "d.domainName");
    assert.equal(domWheres.some((c) => c.args[2] === "www.x.com"), true);
    assert.equal(domWheres.some((c) => c.args[2] === "x.com"), true);
  });

  it("returns null when both the exact and bare lookups miss", async () => {
    const { proxy } = recordingDb({ takeFirstQueue: [undefined, undefined] });
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new DomainRepo().loadByName("www.gone.com"), null);
  });
});

describe("verifiedHostPairs", () => {
  it("only publishes the registered church and entity, even with duplicate or reassigned names", () => {
    const host = "Grace.example.invalid";
    const owner = { churchId: "owner", routeKey: host.toLowerCase(), entityId: "primary", subDomain: "grace" };
    const row = { id: "primary", churchId: "owner", domainName: host, siteId: "events", site: "grace-events" };
    assert.deepEqual(verifiedHostPairs([
      { ...row, churchId: "other", site: "wrong" },
      { ...row, id: "duplicate", site: "wrong" },
      { ...row, domainName: "stale.example.invalid" },
      row
    ], [owner]), [{ host, dial: "grace-events.b1.church:443" }]);
    assert.deepEqual(verifiedHostPairs([{ ...row, site: null }], [owner]), [{ host, dial: "grace.b1.church:443" }]);
    assert.deepEqual(verifiedHostPairs([row], []), []);
  });
});
