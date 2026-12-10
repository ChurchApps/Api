import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupExample } from "../examples.js";

// expect(items).toEqual(expect.arrayContaining([expect.stringContaining(s), ...])): each substring is in some item.
function assertSomeItemContains(items: readonly string[] | undefined, ...substrings: string[]) {
  assert.ok(Array.isArray(items), `expected an array, got ${JSON.stringify(items)}`);
  for (const s of substrings) assert.ok(items.some((i) => typeof i === "string" && i.includes(s)), `expected an item containing ${JSON.stringify(s)} in ${JSON.stringify(items)}`);
}

// expect(text).toContain(s) / expect.stringContaining(s) on a string.
function assertIncludes(text: unknown, s: string) {
  assert.ok(typeof text === "string" && text.includes(s), `expected ${JSON.stringify(text)} to contain ${JSON.stringify(s)}`);
}

describe("MCP Groups, Serving, and Events guidance", () => {
  it("distinguishes People Groups, Ministries, and Teams before group writes", () => {
    const example = lookupExample("POST", "/membership/groups");

    const importantFields = example?.guidance?.importantFields;
    assertIncludes(importantFields?.["tags=standard"], "People Group");
    assertIncludes(importantFields?.["tags=ministry"], "Serving Ministry");
    assertIncludes(importantFields?.["tags=team"], "Serving Team");
    assertSomeItemContains(example?.guidance?.companionCheck, "Do not create both automatically");
  });

  it("requires event groupIds to refer to standard People Groups", () => {
    const example = lookupExample("POST", "/content/events");

    assertSomeItemContains(example?.guidance?.requiredDiscovery, "tags includes standard");
    assertSomeItemContains(example?.guidance?.doNotUseWhen, "Serving Ministry or Team ID");
  });

  it("guides agents to inspect a target record before dependent writes", () => {
    const example = lookupExample("GET", "/membership/groups/:id");

    assertSomeItemContains(example?.guidance?.safeWrite, "Inspect tags");
  });

  it("explains that membership roles differ by record type", () => {
    const example = lookupExample("POST", "/membership/groupmembers");

    assertSomeItemContains(example?.guidance?.safeWrite, "scheduled", "service-planning", "community");
  });
});


describe("MCP serving confirmation guidance", () => {
  it("distinguishes configuration from issuance and documents response-aware tracking", () => {
    assertIncludes(lookupExample("POST", "/doing/workflows/fromTemplate")?.notes, "sends nothing");
    const issue = lookupExample("POST", "/doing/plans/:id/issueRequests");
    assertIncludes(issue?.notes, "can send");
    assertIncludes(issue?.notes, "Drafts");
    assertSomeItemContains(issue?.guidance?.verifyAfter, "Unconfirmed");
    assertIncludes(lookupExample("POST", "/doing/workflowStepActions")?.notes, "explicit SMS opt-in");
  });
});

describe("MCP sermon list paging hint", () => {
  it("tells the connector to page GET /content/sermons with limit and offset", () => {
    const example = lookupExample("GET", "/content/sermons");
    assertIncludes(example?.summary, "?limit=");
    assertIncludes(example?.notes, "offset=50");
  });
});
