import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Block, Element, Section } from "../../models/index.js";

// Each repo read is one storage round trip. Records the order calls start and finish.
const events: string[] = [];
const deferred = <T>(name: string, value: T) => mock.fn(async () => {
  events.push("start " + name);
  await new Promise((r) => setTimeout(r, 5));
  events.push("end " + name);
  return structuredClone(value);
});

const footer: Block[] = [{ id: "foot1", churchId: "c1", blockType: "footerBlock", siteId: "" }];
const blockSections = [
  { id: "bs1", churchId: "c1", blockId: "foot1", sort: 1, answersJSON: "{}" },
  { id: "bs2", churchId: "c1", blockId: "b2", sort: 1, answersJSON: "{}" }
];
const blockElements = [
  { id: "be1", churchId: "c1", blockId: "foot1", sectionId: "bs1", parentId: null as string | null, sort: 1, answersJSON: "{\"text\":\"f\"}" },
  { id: "be2", churchId: "c1", blockId: "b2", sectionId: "bs2", parentId: null as string | null, sort: 1, answersJSON: "{}" }
];

const repos = {
  block: { loadByBlockType: deferred("footer", footer) },
  section: { loadForBlocks: deferred("blockSections", blockSections) },
  element: { loadForBlocks: deferred("blockElements", blockElements) }
};
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: async () => repos } } });

const { TreeHelper } = await import("../TreeHelper.js");

const pageTree = () => {
  const sections: Section[] = [{ id: "s1", churchId: "c1", sort: 1, targetBlockId: "b2" }];
  const elements: Element[] = [{ id: "e1", churchId: "c1", sectionId: "s1", sort: 1, answers: {} }];
  return { sections, elements };
};

const reset = () => {
  events.length = 0;
  repos.block.loadByBlockType.mock.resetCalls();
  repos.section.loadForBlocks.mock.resetCalls();
  repos.element.loadForBlocks.mock.resetCalls();
};

describe("TreeHelper.insertBlocks storage round trips", () => {
  it("starts the block section and element reads together", async () => {
    reset();
    const { sections, elements } = pageTree();
    await TreeHelper.insertBlocks(sections, elements, "c1", "");
    const start = events.indexOf("start blockElements");
    assert.ok(start >= 0);
    assert.ok(start < events.indexOf("end blockSections"), events.join(", "));
  });

  it("does not reload footer blocks the caller already loaded", async () => {
    reset();
    const { sections, elements } = pageTree();
    await TreeHelper.insertBlocks(sections, elements, "c1", "", structuredClone(footer));
    assert.equal(repos.block.loadByBlockType.mock.callCount(), 0);
  });

  it("builds the same tree with or without preloaded footer blocks", async () => {
    reset();
    const a = pageTree();
    await TreeHelper.insertBlocks(a.sections, a.elements, "c1", "");
    const b = pageTree();
    await TreeHelper.insertBlocks(b.sections, b.elements, "c1", "", await TreeHelper.loadFooterBlocks("c1", ""));
    assert.deepEqual(b.sections, a.sections);
    // Target block content and the site footer are both inserted.
    assert.equal(a.sections.length, 2);
    assert.equal(a.sections[0].sections[0].id, "bs2");
    assert.equal(a.sections[1].zone, "siteFooter");
    assert.equal(a.sections[1].elements[0].id, "be1");
  });
});
