import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import { PublicEmailThrottle } from "../PublicEmailThrottle.js";
import type { AuditLog } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";
import type { AuditLogFilter } from "../../repositories/AuditLogRepo.js";

function repos(counts: number[] = [0, 0]) {
  const loadCount = mock.fn(async (_churchId: string, _filter: AuditLogFilter) => counts.shift() ?? 0);
  const create = mock.fn(async (log: AuditLog) => log);
  return Object.assign({} as Repos, { auditLog: { loadCount, create } });
}

describe("PublicEmailThrottle.allow", () => {
  it("counts only recent public-email entries for the target person", async () => {
    const r = repos();
    const before = Date.now() - PublicEmailThrottle.windowMs;
    assert.equal(await PublicEmailThrottle.allow(r, "c1", "p9"), true);
    const [churchId, filter] = r.auditLog.loadCount.mock.calls[0].arguments;
    assert.equal(churchId, "c1");
    assert.equal(filter.category, "publicEmail");
    assert.equal(filter.entityType, "person");
    assert.equal(filter.entityId, "p9");
    assert.ok(filter.startDate.getTime() >= before);
  });

  it("blocks once the per-person cap is reached, without a second query", async () => {
    const r = repos([PublicEmailThrottle.maxPerPerson]);
    assert.equal(await PublicEmailThrottle.allow(r, "c1", "p9"), false);
    assert.equal(r.auditLog.loadCount.mock.callCount(), 1);
  });

  it("blocks once the church-wide cap is reached even for a fresh target", async () => {
    const r = repos([0, PublicEmailThrottle.maxPerChurch]);
    assert.equal(await PublicEmailThrottle.allow(r, "c1", "p9"), false);
    const churchFilter = r.auditLog.loadCount.mock.calls[1].arguments[1];
    assert.equal(churchFilter.entityId, undefined);
  });

  it("allows when both counts are under their caps", async () => {
    const r = repos([PublicEmailThrottle.maxPerPerson - 1, PublicEmailThrottle.maxPerChurch - 1]);
    assert.equal(await PublicEmailThrottle.allow(r, "c1", "p9"), true);
  });
});

describe("PublicEmailThrottle.record", () => {
  it("writes a countable audit row for the target person", async () => {
    const r = repos();
    await PublicEmailThrottle.record(r, "c1", "p9", "1.2.3.4");
    assertCalledWith(r.auditLog.create, {
      churchId: "c1",
      userId: "anonymous",
      category: "publicEmail",
      action: "public_email_sent",
      entityType: "person",
      entityId: "p9",
      ipAddress: "1.2.3.4",
      module: "membership"
    });
  });
});
