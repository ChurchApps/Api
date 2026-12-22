import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { Customer } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });

const { CustomerRepo } = await import("../CustomerRepo.js");

// Regression: save() must scope customer lookup by provider to prevent data loss.
describe("CustomerRepo.save (provider-scoped customer keying)", () => {
  const makeRepo = () => {
    const repo = new CustomerRepo();
    // create and update are private, so they are swapped through bracket access.
    const create = mock.fn(async (m: Customer) => m);
    const update = mock.fn(async (m: Customer) => m);
    repo["create"] = create;
    repo["update"] = update;
    const del = mock.method(repo, "delete", async () => undefined);
    const byPerson = mock.method(repo, "loadByPersonId", async () => null);
    mock.method(repo, "load", async () => null);
    return { repo, create, update, del, byPerson };
  };

  afterEach(() => mock.restoreAll());

  it("looks up the existing customer by person AND provider, never by person alone", async () => {
    const { repo, byPerson } = makeRepo();
    const scoped = mock.method(repo, "loadByPersonAndProvider", async () => null);
    await repo.save({ id: "ab_123", churchId: "C1", personId: "P1", provider: "kingdomfunding" });
    assertCalledWith(scoped, "C1", "P1", "kingdomfunding");
    assert.equal(byPerson.mock.callCount(), 0);
  });

  it("creates a new row for a second provider instead of clobbering the first provider's customer", async () => {
    const { repo, create, del } = makeRepo();
    // KingdomFunding customer doesn't exist (Stripe customer is a different provider).
    mock.method(repo, "loadByPersonAndProvider", async () => null);
    await repo.save({ id: "ab_123", churchId: "C1", personId: "P1", provider: "kingdomfunding" });
    assert.equal(create.mock.callCount(), 1);
    assert.equal(del.mock.callCount(), 0);
  });

  it("updates in place when the same provider's customer id already exists", async () => {
    const { repo, update, del } = makeRepo();
    mock.method(repo, "loadByPersonAndProvider", async () => ({ id: "cus_s", churchId: "C1", personId: "P1", provider: "stripe" }));
    await repo.save({ id: "cus_s", churchId: "C1", personId: "P1", provider: "stripe" });
    assert.equal(update.mock.callCount(), 1);
    assert.equal(del.mock.callCount(), 0);
  });

  it("replaces (delete + create) only when the provider matches but the external id changed", async () => {
    const { repo, create, del } = makeRepo();
    mock.method(repo, "loadByPersonAndProvider", async () => ({ id: "old", churchId: "C1", personId: "P1", provider: "stripe" }));
    await repo.save({ id: "new", churchId: "C1", personId: "P1", provider: "stripe" });
    assertCalledWith(del, "C1", "old");
    assert.equal(create.mock.callCount(), 1);
  });

  it("keeps the primary customer when the saved one is already on file for the person", async () => {
    const { repo, create, del } = makeRepo();
    mock.method(repo, "loadByPersonAndProvider", async () => ({ id: "primary", churchId: "C1", personId: "P1", provider: "stripe" }));
    mock.method(repo, "load", async () => ({ id: "extra", churchId: "C1", personId: "P1", provider: "stripe", metadata: { guest: true } }));
    assert.equal((await repo.save({ id: "extra", churchId: "C1", personId: "P1", provider: "stripe" })).id, "extra");
    assert.equal(del.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
  });

  it("defaults the provider to stripe when unset (legacy callers)", async () => {
    const { repo } = makeRepo();
    const scoped = mock.method(repo, "loadByPersonAndProvider", async () => null);
    await repo.save({ id: "cus_s", churchId: "C1", personId: "P1" });
    assertCalledWith(scoped, "C1", "P1", "stripe");
  });
});

describe("CustomerRepo guest customers", () => {
  afterEach(() => mock.restoreAll());

  it("adds a guest customer beside the person's existing one instead of replacing it", async () => {
    const repo = new CustomerRepo();
    const create = mock.fn(async (m: Customer) => m);
    repo["create"] = create;
    const del = mock.method(repo, "delete", async () => undefined);
    mock.method(repo, "load", async () => null);
    await repo.addGuest({ id: "cus_new", churchId: "C1", personId: "P1", provider: "stripe" });
    assert.equal(del.mock.callCount(), 0);
    assertCalledWithMatching(create, { id: "cus_new", personId: "P1", metadata: { guest: true } });
  });

  it("prefers the person's own customer over guest-added ones", () => {
    const repo = new CustomerRepo();
    const picked = repo["pickPrimary"]([
      { id: "cus_guest", churchId: "C1", personId: "P1", provider: "stripe", metadata: "{\"guest\":true}" },
      { id: "cus_own", churchId: "C1", personId: "P1", provider: "stripe", metadata: null }
    ]);
    assert.equal(picked.id, "cus_own");
  });
});
