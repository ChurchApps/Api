import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

// Each church is a separate storage file. Simulates 30 church files, one query per file.
let usedBy: string[] = [];
let current = "";
let filesOpened = 0;
const { anyInBatches } = await import("../../../../shared/infrastructure/demo/anyInBatches.js");
const churchIds = Array.from({ length: 30 }, (_, i) => "c" + i);
const forEachChurch = async <T>(read: () => Promise<T>) => {
  const results: T[] = [];
  for (const id of churchIds) { current = id; filesOpened++; results.push(await read()); }
  return results;
};
mock.module("../../../../shared/infrastructure/demo/ChurchStore.js", {
  exports: {
    readAcrossChurches: forEachChurch,
    anyAcrossChurches: (read: () => Promise<unknown>) => anyInBatches(churchIds, 3, async (id) => { current = id; filesOpened++; return read(); })
  }
});
const query = {
  selectFrom: () => query,
  selectAll: () => query,
  select: () => query,
  wheres: [] as unknown[][],
  where: (...args: unknown[]) => { query.wheres.push(args); return query; },
  executeTakeFirst: async () => {
    const other = query.wheres.find(w => w[1] === "<>")?.[2];
    const forDetail = query.wheres.some(w => w[0] === "songDetailId");
    query.wheres = [];
    if (!forDetail) return { id: "sd1" };
    return usedBy.includes(current) && current !== other ? { id: "song-" + current } : undefined;
  }
};
mock.module("../../db/index.js", { exports: { getDb: () => query } });
mock.module("../../db/context.js", { exports: { isSqlite: () => true } });
mock.module("../SongDetailLookup.js", { exports: { loadSongDetailsByIds: async () => [] } });

const { SongDetailRepo } = await import("../SongDetailRepo.js");
const repo = new SongDetailRepo();
const check = async (church: string, users: string[]) => { usedBy = users; filesOpened = 0; return { exclusive: await repo.isExclusiveTo(church, "sd1"), filesOpened }; };

describe("SongDetailRepo.isExclusiveTo", () => {
  it("is exclusive when only the asking church uses the detail", async () => {
    assert.deepEqual(await check("c7", ["c7"]), { exclusive: true, filesOpened: 30 });
  });

  it("is exclusive when nobody uses the detail", async () => {
    assert.equal((await check("c7", [])).exclusive, true);
  });

  it("is shared when another church uses it, without opening every church file", async () => {
    const result = await check("c7", ["c7", "c1"]);
    assert.equal(result.exclusive, false);
    assert.equal(result.filesOpened, 3);
  });

  it("is shared when the only other user is the last church", async () => {
    assert.deepEqual(await check("c7", ["c29"]), { exclusive: false, filesOpened: 30 });
  });
});
