import "reflect-metadata";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import type { ContentProviderAuth } from "../../models/index.js";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
// Mirrors apihelper's EncryptionHelper (AES-256-CTR, "base64(iv)|base64(ciphertext)", "" when not a pair).
const key = "0123456789abcdef0123456789abcdef";
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "gen_id" },
    EncryptionHelper: {
      encrypt: (plain: string) => {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv("aes-256-ctr", key, iv);
        return iv.toString("base64") + "|" + Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
      },
      decrypt: (pair: string) => {
        const parts = pair.split("|");
        if (parts.length !== 2) return "";
        const decipher = crypto.createDecipheriv("aes-256-ctr", key, Buffer.from(parts[0], "base64"));
        return Buffer.concat([decipher.update(Buffer.from(parts[1], "base64")), decipher.final()]).toString();
      }
    }
  }
});

const { EncryptionHelper } = await import("@churchapps/apihelper");
const { ContentProviderAuthRepo } = await import("../ContentProviderAuthRepo.js");

// Records calls on a Kysely chain and returns the given rows from execute/executeTakeFirst.
function recordingDb(rows: Partial<ContentProviderAuth>[] = []) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => rows;
      if (prop === "executeTakeFirst") return async () => rows[0];
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

const baseModel = (): ContentProviderAuth => ({ churchId: "c1", ministryId: "m1", providerId: "dropbox", accessToken: "sl.access-token", refreshToken: "refresh-token", tokenType: "Bearer", scope: "files.content.read" });

// Issue #1400: content provider tokens were stored as plain text.
describe("ContentProviderAuthRepo token encryption", () => {
  afterEach(() => mock.restoreAll());

  it("encrypts both tokens on create and leaves the caller's model in plain text", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    const model = baseModel();
    const saved = await new ContentProviderAuthRepo().save(model);

    const values = calls.find((c) => c.method === "values")?.args[0] as ContentProviderAuth;
    assert.notEqual(values.accessToken, "sl.access-token");
    assert.ok(values.accessToken.includes("|"));
    assert.notEqual(values.refreshToken, "refresh-token");
    assert.equal(EncryptionHelper.decrypt(values.accessToken), "sl.access-token");
    assert.equal(EncryptionHelper.decrypt(values.refreshToken), "refresh-token");
    assert.equal(saved.accessToken, "sl.access-token");
    assert.equal(model.refreshToken, "refresh-token");
  });

  it("encrypts both tokens on update", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    const model = { ...baseModel(), id: "a1" };
    await new ContentProviderAuthRepo().save(model);

    const set = calls.find((c) => c.method === "set")?.args[0] as ContentProviderAuth;
    assert.equal(EncryptionHelper.decrypt(set.accessToken), "sl.access-token");
    assert.equal(EncryptionHelper.decrypt(set.refreshToken), "refresh-token");
    assert.equal(model.accessToken, "sl.access-token");
  });

  it("keeps an empty refresh token empty", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new ContentProviderAuthRepo().save({ ...baseModel(), refreshToken: "" });
    assert.equal((calls.find((c) => c.method === "values")?.args[0] as ContentProviderAuth).refreshToken, "");
  });

  it("decrypts tokens on load", async () => {
    const row = { id: "a1", churchId: "c1", providerId: "dropbox", accessToken: EncryptionHelper.encrypt("sl.access-token"), refreshToken: EncryptionHelper.encrypt("refresh-token") };
    getDb.mock.mockImplementation(() => recordingDb([row]).proxy);
    const repo = new ContentProviderAuthRepo();

    const one = await repo.load("c1", "a1");
    assert.equal(one.accessToken, "sl.access-token");
    assert.equal(one.refreshToken, "refresh-token");

    const byProvider = await repo.loadChurchLevelByProvider("c1", "dropbox");
    assert.equal(byProvider.accessToken, "sl.access-token");

    const all = await repo.loadByMinistry("c1", "m1");
    assert.equal(all[0].accessToken, "sl.access-token");
    assert.equal(repo.convertAllToModel("c1", all)[0].refreshToken, "refresh-token");
  });

  it("returns legacy plain-text tokens unchanged", async () => {
    const row = { id: "a1", churchId: "c1", providerId: "gdrive", accessToken: "ya29.legacy", refreshToken: "1//legacy", expiresAt: new Date("2026-10-27T12:00:00Z") };
    getDb.mock.mockImplementation(() => recordingDb([row]).proxy);
    const loaded = await new ContentProviderAuthRepo().loadByMinistryAndProvider("c1", "m1", "gdrive");
    assert.equal(loaded.accessToken, "ya29.legacy");
    assert.equal(loaded.refreshToken, "1//legacy");
    assert.deepEqual(loaded.expiresAt, new Date("2026-10-27T12:00:00Z"));
  });

  it("returns null when nothing is found", async () => {
    getDb.mock.mockImplementation(() => recordingDb([]).proxy);
    assert.equal(await new ContentProviderAuthRepo().load("c1", "missing"), null);
  });
});
