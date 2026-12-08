import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("../../helpers/index.js", { exports: { DateHelper: { toMysqlDate: (d: unknown) => d } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { FormRepo } = await import("../FormRepo.js");

interface SelectChain {
  selectAll: () => SelectChain;
  where: (col: string, op: string, val: unknown) => SelectChain;
  orderBy: () => SelectChain;
  execute: () => Promise<unknown[]>;
}

describe("FormRepo conversational-flag round-trip", () => {
  const repo = new FormRepo();

  it("maps the new conversational columns from a db row to the model", () => {
    const row = {
      id: "f1",
      churchId: "ch1",
      name: "Connect Card",
      contentType: "form",
      restricted: false,
      archived: false,
      thankYouMessage: "Thanks!",
      displayMode: "conversational",
      autoCreatePerson: true,
      followUpSubject: "Welcome {firstName}",
      followUpBody: "<p>Hi {firstName} from {churchName}</p>"
    };
    const model = repo.convertToModel("ch1", row);
    assert.equal(model.displayMode, "conversational");
    assert.equal(model.autoCreatePerson, true);
    assert.equal(model.followUpSubject, "Welcome {firstName}");
    assert.equal(model.followUpBody, "<p>Hi {firstName} from {churchName}</p>");
  });

  it("defaults are preserved when columns are absent/false", () => {
    const model = repo.convertToModel("ch1", { id: "f2", churchId: "ch1", displayMode: "standard", autoCreatePerson: false });
    assert.equal(model.displayMode, "standard");
    assert.equal(model.autoCreatePerson, false);
    assert.equal(model.followUpSubject, undefined);
  });
});

describe("FormRepo description round-trip", () => {
  const repo = new FormRepo();

  it("maps the description column from a db row to the model", () => {
    const model = repo.convertToModel("ch1", { id: "f3", churchId: "ch1", name: "Camp Signup", description: "Tell us about your camper." });
    assert.equal(model.description, "Tell us about your camper.");
  });

  it("writes description on create and update", async () => {
    const inserted: Record<string, unknown>[] = [];
    const updated: Record<string, unknown>[] = [];
    const insertChain = { values: (v: Record<string, unknown>) => { inserted.push(v); return { execute: async (): Promise<undefined> => undefined }; } };
    const updateChain = { set: (v: Record<string, unknown>) => { updated.push(v); return { where: () => ({ where: () => ({ execute: async (): Promise<undefined> => undefined }) }) }; } };
    getDb.mock.mockImplementation(() => ({ insertInto: () => insertChain, updateTable: () => updateChain }));

    await repo.save({ churchId: "ch1", name: "Camp Signup", contentType: "form", description: "Intro copy" });
    await repo.save({ id: "f3", churchId: "ch1", name: "Camp Signup", contentType: "form", description: "Updated intro" });

    assert.equal(inserted[0].description, "Intro copy");
    assert.equal(updated[0].description, "Updated intro");
  });
});

describe("FormRepo.loadByIds and submission history", () => {
  const repo = new FormRepo();

  it("does not filter out archived forms", async () => {
    // Issue #1067: PersonController.appendFormSubmissions hydrates a person's
    // submission history through loadByIds and drops any submission whose form
    // is missing. Filtering archived here erased the history of every archived
    // form from the person record and the person export.
    const wheres: [string, string, unknown][] = [];
    const chain: SelectChain = {
      selectAll: () => chain,
      where: (col: string, op: string, val: unknown) => { wheres.push([col, op, val]); return chain; },
      orderBy: () => chain,
      execute: async () => []
    };
    getDb.mock.mockImplementation(() => ({ selectFrom: () => chain }));

    await repo.loadByIds("ch1", ["f1", "f2"]);

    // toEqual(expect.arrayContaining([...]))
    for (const col of ["churchId", "removed", "id"]) assertContainsEqual(wheres.map((w) => w[0]), col);
    assert.ok(!(wheres.map((w) => w[0])).includes("archived"));
  });
});

describe("FormRepo header photo round-trip", () => {
  const repo = new FormRepo();

  it("maps the photoUrl column from a db row to the model", () => {
    const model = repo.convertToModel("ch1", { id: "f4", churchId: "ch1", name: "Summer Camp", photoUrl: "https://example.com/camp.jpg" });
    assert.equal(model.photoUrl, "https://example.com/camp.jpg");
  });

  it("writes photoUrl on create and clears it on update", async () => {
    const inserted: Record<string, unknown>[] = [];
    const updated: Record<string, unknown>[] = [];
    const insertChain = { values: (v: Record<string, unknown>) => { inserted.push(v); return { execute: async (): Promise<undefined> => undefined }; } };
    const updateChain = { set: (v: Record<string, unknown>) => { updated.push(v); return { where: () => ({ where: () => ({ execute: async (): Promise<undefined> => undefined }) }) }; } };
    getDb.mock.mockImplementation(() => ({ insertInto: () => insertChain, updateTable: () => updateChain }));

    await repo.save({ churchId: "ch1", name: "Summer Camp", contentType: "form", photoUrl: "https://example.com/camp.jpg" });
    await repo.save({ id: "f4", churchId: "ch1", name: "Summer Camp", contentType: "form", photoUrl: "" });

    assert.equal(inserted[0].photoUrl, "https://example.com/camp.jpg");
    assert.ok("photoUrl" in updated[0]);
    assert.equal(updated[0].photoUrl, null);
  });
});
