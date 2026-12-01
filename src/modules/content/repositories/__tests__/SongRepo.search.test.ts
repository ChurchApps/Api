import "reflect-metadata";
jest.mock("../../db/index", () => ({ getDb: jest.fn() }));
jest.mock("@churchapps/apihelper", () => ({
  UniqueIdHelper: { shortId: () => "gen_id" },
  DateHelper: { toMysqlDate: (d: Date) => d }
}));

import { getDb } from "../../db/index.js";
import { SongRepo } from "../SongRepo.js";

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute" || prop === "executeTakeFirst") return async (): Promise<unknown[]> => [];
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

// Issue #1084: /songs/search ran an unbounded 4-table join, so a church with a
// large library waited on (and downloaded) every matching arrangement key.
describe("SongRepo.search", () => {
  afterEach(() => jest.restoreAllMocks());

  it("bounds the result set with a default limit", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace");
    const limit = calls.find((c) => c.method === "limit");
    expect(limit).toBeDefined();
    expect(limit?.args[0]).toBeGreaterThan(0);
  });

  it("honors an explicit limit", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace", 25);
    expect(calls.find((c) => c.method === "limit")?.args[0]).toBe(25);
  });

  it("orders results so the bounded page is deterministic", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace");
    expect(calls.filter((c) => c.method === "orderBy").map((c) => c.args[0])).toEqual(["sd.title", "sd.artist"]);
  });

  it("still scopes the search to the church", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace");
    expect(calls.find((c) => c.method === "where" && c.args[0] === "s.churchId")?.args).toEqual(["s.churchId", "=", "c1"]);
  });

  // Issue #1406: the plan song picker could not tell arrangements apart.
  it("returns each key's arrangement name", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace");
    const columns = calls.filter((c) => c.method === "select").flatMap((c) => c.args[0]);
    expect(columns).toContain("a.name as arrangementName");
  });

  // Issue #1726: only songs was scoped to the church, so MySQL scanned every
  // church's arrangement keys before filtering. Each join must carry churchId.
  it("scopes the arrangement and key joins to the church", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace");
    const joinConditions = (table: string) => {
      const join = calls.find((c) => c.method === "innerJoin" && c.args[0] === table);
      expect(typeof join?.args[1]).toBe("function");
      const { proxy: jb, calls: jbCalls } = recordingDb();
      (join?.args[1] as (j: unknown) => unknown)(jb);
      return jbCalls;
    };
    const a = joinConditions("arrangements as a");
    expect(a).toContainEqual({ method: "onRef", args: ["a.songId", "=", "s.id"] });
    expect(a).toContainEqual({ method: "on", args: ["a.churchId", "=", "c1"] });
    const ak = joinConditions("arrangementKeys as ak");
    expect(ak).toContainEqual({ method: "onRef", args: ["ak.arrangementId", "=", "a.id"] });
    expect(ak).toContainEqual({ method: "on", args: ["ak.churchId", "=", "c1"] });
  });

  // Issue #1733: a plan item took the library's length even when the church
  // set a length on the arrangement it picked.
  it("returns the arrangement's length alongside the library's", async () => {
    const { proxy, calls } = recordingDb();
    (getDb as jest.Mock).mockReturnValue(proxy);
    await new SongRepo().search("c1", "amazing grace");
    const columns = calls.filter((c) => c.method === "select").flatMap((c) => c.args[0]);
    expect(columns).toContain("a.seconds as arrangementSeconds");
  });
});
