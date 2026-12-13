import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("../../db/context.js", { exports: { isSqlite: () => true } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" }, DateHelper: { toMysqlDate: (d: Date) => d } } });

const { SongDetailRepo } = await import("../SongDetailRepo.js");
const { SongRepo } = await import("../SongRepo.js");
const { SongDetailLinkRepo } = await import("../SongDetailLinkRepo.js");

type Call = { table: string; method: string; args: unknown[] };
function recordingDb(data: { songs?: Record<string, unknown>[]; joined?: Record<string, unknown>[]; details?: Record<string, unknown>[]; links?: Record<string, unknown>[] }) {
  const calls: Call[] = [];
  const makeQuery = (table: string) => {
    const wheres: unknown[][] = [];
    const query: Record<string, unknown> = {};
    for (const method of ["select", "selectAll", "innerJoin", "orderBy", "limit", "offset", "distinct"]) {
      query[method] = (...args: unknown[]) => {
        calls.push({ table, method, args });
        return query;
      };
    }
    query.where = (...args: unknown[]) => {
      calls.push({ table, method: "where", args });
      if (typeof args[0] === "string") wheres.push(args);
      return query;
    };
    query.execute = async () => {
      calls.push({ table, method: "execute", args: [] });
      if (table === "songDetails") {
        const ids = wheres.find(([key, op]) => key === "id" && op === "in")?.[2] as string[] | undefined;
        return (data.details || []).filter((detail) => ids?.includes(String(detail.id)));
      }
      if (table === "songDetailLinks") {
        const ids = wheres.find(([key, op]) => key === "songDetailId" && op === "in")?.[2] as string[] | undefined;
        const service = wheres.find(([key]) => key === "service")?.[2];
        return (data.links || []).filter((link) => ids?.includes(String(link.songDetailId)) && link.service === service);
      }
      if (table === "songs as s") return data.joined || [];
      return data.songs || [];
    };
    return query;
  };
  const db = { selectFrom: (table: string) => { calls.push({ table, method: "selectFrom", args: [] }); return makeQuery(table); } };
  return { db, calls };
}

describe("content song joins in the SQLite church store", () => {
  afterEach(() => getDb.mock.restore());

  it("merges only details referenced by the church songs and applies category/page", async () => {
    const { db, calls } = recordingDb({
      songs: [
        { songId: "song1", songDetailId: "detail1", churchId: "churchA", categoryName: "Sunday" },
        { songId: "song2", songDetailId: "detail2", churchId: "churchA", categoryName: "Sunday" }
      ],
      details: [
        { id: "detail1", title: "Alpha", artist: "One" },
        { id: "detail2", title: "Beta", artist: "Two" },
        { id: "foreign", title: "Private catalog row", artist: "Other" }
      ]
    });
    getDb.mock.mockImplementation(() => db);

    const result = await new SongDetailRepo().loadForChurch("churchA", 1, 0, undefined, "Sunday");

    assert.deepEqual(result, [{ id: "detail1", title: "Alpha", artist: "One", songId: "song1", churchId: "churchA", categoryName: "Sunday" }]);
    assert.deepEqual(calls.find((call) => call.table === "songDetails" && call.method === "where")?.args, ["id", "in", ["detail1", "detail2"]]);
    assert.ok(calls.some((call) => call.table === "songs" && call.method === "where" && call.args[0] === "churchId" && call.args[2] === "churchA"));
  });

  it("counts only the church's matching song references", async () => {
    const { db } = recordingDb({
      songs: [
        { songDetailId: "detail1", categoryName: "Sunday" },
        { songDetailId: "detail1", categoryName: "Sunday" },
        { songDetailId: "detail2", categoryName: "Sunday" }
      ],
      details: [{ id: "detail1", title: "Alpha" }, { id: "foreign", title: "Foreign" }]
    });
    getDb.mock.mockImplementation(() => db);

    assert.equal(await new SongDetailRepo().loadCountForChurch("churchA", "alpha", "Sunday"), 2);
  });

  it("joins church-local arrangements to only referenced shared details for song search", async () => {
    const { db, calls } = recordingDb({
      joined: [{ songDetailId: "detail1", arrangementKeyId: "key1", arrangementKeySignature: "G", shortDescription: "short", arrangementName: "Acoustic", arrangementSeconds: 120 }],
      details: [{ id: "detail1", title: "Alpha", artist: "One" }, { id: "foreign", title: "Foreign", artist: "Other" }]
    });
    getDb.mock.mockImplementation(() => db);

    const result = await new SongRepo().search("churchA", "alpha");

    assert.equal(result.length, 1);
    assert.equal(result[0].id, "detail1");
    assert.equal(result[0].arrangementName, "Acoustic");
    assert.ok(calls.some((call) => call.table === "songs as s" && call.method === "where" && call.args[0] === "s.churchId" && call.args[2] === "churchA"));
    assert.deepEqual(calls.find((call) => call.table === "songDetails" && call.method === "where")?.args, ["id", "in", ["detail1"]]);
  });

  it("loads shared song-detail links only for song identities in the church", async () => {
    const { db, calls } = recordingDb({
      songs: [{ songDetailId: "detail1" }, { songDetailId: "detail1" }],
      links: [
        { id: "link1", songDetailId: "detail1", service: "CCLI" },
        { id: "foreign", songDetailId: "otherChurchDetail", service: "CCLI" },
        { id: "otherService", songDetailId: "detail1", service: "MusicBrainz" }
      ]
    });
    getDb.mock.mockImplementation(() => db);

    const result = await new SongDetailLinkRepo().loadForChurchByService("churchA", "CCLI");

    assert.deepEqual(result, [{ id: "link1", songDetailId: "detail1", service: "CCLI" }]);
    assert.ok(calls.some((call) => call.table === "songs" && call.method === "where" && call.args[0] === "churchId" && call.args[2] === "churchA"));
    assert.ok(calls.some((call) => call.table === "songDetailLinks" && call.method === "where" && call.args[0] === "songDetailId" && call.args[2][0] === "detail1"));
  });
});
