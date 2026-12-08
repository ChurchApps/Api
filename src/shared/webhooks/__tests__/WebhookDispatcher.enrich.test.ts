import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";
import { WebhookDispatcher, EnrichRepos } from "../WebhookDispatcher.js";

const enrich = async (repos: EnrichRepos, event: string, payload: unknown) => (await WebhookDispatcher["enrich"](repos, "c1", event, payload)) as Record<string, unknown>;

const repos = {
  person: { load: mock.fn(async () => ({ id: "p1", displayName: "Jane Doe", firstName: "Jane", lastName: "Doe" })) },
  group: { load: mock.fn(async () => ({ id: "g1", name: "Youth Group" })) },
  form: { load: mock.fn(async () => ({ id: "f1", name: "Connect Card" })) }
};

describe("WebhookDispatcher.enrich", () => {
  it("adds personName and groupName to group member events", async () => {
    const out = await enrich(repos, "group.member.added", { id: "gm1", groupId: "g1", personId: "p1" });
    assertObjectContains(out, { personName: "Jane Doe", groupName: "Youth Group" });
  });

  it("resolves the person from contentId for form submissions and adds formName", async () => {
    const out = await enrich(repos, "form.submission.created", { id: "fs1", formId: "f1", contentType: "person", contentId: "p1" });
    assertObjectContains(out, { formName: "Connect Card", personName: "Jane Doe" });
  });

  it("falls back to first/last when displayName is missing", async () => {
    const r = { ...repos, person: { load: mock.fn(async () => ({ firstName: "Jane", lastName: "Doe" })) } };
    const out = await enrich(r, "donation.created", { id: "d1", personId: "p1", amount: 5 });
    assert.equal(out.personName, "Jane Doe");
  });

  it("leaves unmapped events and anonymous donations untouched", async () => {
    const person = { id: "p1", name: { first: "Jane" } };
    assert.equal(await enrich(repos, "person.created", person), person);
    const anon = await enrich(repos, "donation.created", { id: "d1", personId: null, amount: 5 });
    assert.equal(anon.personName, undefined);
  });

  it("delivers the original payload when a lookup throws", async () => {
    const r = { ...repos, person: { load: mock.fn(async () => { throw new Error("db down"); }) } };
    const out = await enrich(r, "attendance.recorded", { id: "v1", personId: "p1" });
    assertObjectContains(out, { id: "v1", personId: "p1" });
    assert.equal(out.personName, undefined);
  });
});
