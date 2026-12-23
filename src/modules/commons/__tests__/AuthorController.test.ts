import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import type express from "express";
import type { Author, AuthorLink } from "../models/index.js";

mock.module("../controllers/CommonsBaseController.js", { exports: { CommonsBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../helpers/index.js", { exports: { ContentLibraryHelper: { publicUrl: (key: string) => `http://cdn/${key}` } } });

const { CommonsAuthorController } = await import("../controllers/CommonsAuthorController.js");

type JsonOut = { obj: { errors: string[] }; status: number };
type Profile = { links: AuthorLink[]; supportLinks: AuthorLink[] };
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

const ADA: Author = { id: "author00001", name: "Ada Crosby", bio: "Hymn writer", portraitUrl: "commons/writers/ada.jpg", links: JSON.stringify([{ label: "Site", url: "https://ada.example" }]) };

function authorController(author: Author | null = ADA) {
  const repos = {
    author: {
      loadById: mock.fn(async () => author),
      loadByUserId: mock.fn(async () => author),
      loadByName: mock.fn(async (_name: string) => author),
      update: mock.fn(async () => {})
    },
    song: { loadPublishedByAuthor: mock.fn(async () => [{ id: "asset000001", title: "Blessed Assurance", year: 1873, language: "English", license: "PD" }]) }
  };
  const controller = new CommonsAuthorController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => Promise<unknown>) => action(),
    actionWrapperAuth: (_req: express.Request, _res: express.Response, action: (au: { id: string }) => Promise<unknown>) => action({ id: "user0000001" }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("CommonsAuthorController", () => {
  it("returns published songs for an author, a public portrait URL and parsed links", async () => {
    const { controller } = authorController();
    assert.deepEqual(await controller.get(req({ params: { id: "author00001" } }), res), {
      id: "author00001",
      name: "Ada Crosby",
      bio: "Hymn writer",
      portraitUrl: "http://cdn/commons/writers/ada.jpg",
      links: [{ label: "Site", url: "https://ada.example" }],
      supportLinks: [],
      songs: [{ id: "asset000001", title: "Blessed Assurance", year: 1873, language: "English", license: "PD" }]
    });
  });

  it("finds a writer by the name on a credit, and answers empty for nobody", async () => {
    const { controller, repos } = authorController();
    assertObjectContains(await controller.byName(req({ query: { name: " Ada Crosby " } }), res), { id: "author00001", bio: "Hymn writer" });
    assertCalledWith(repos.author.loadByName, "Ada Crosby");
    assert.deepEqual(await authorController(null).controller.byName(req({ query: { name: "Nobody" } }), res), {});
  });

  it("404s when the author is missing", async () => {
    const { controller } = authorController(null);
    assert.deepEqual(await controller.get(req({ params: { id: "missing0001" } }), res), { obj: {}, status: 404 });
  });

  it("returns an empty links list when the stored JSON is unusable", async () => {
    const { controller } = authorController({ ...ADA, links: "not json" });
    const profile = (await controller.get(req({ params: { id: "author00001" } }), res)) as Profile;
    assert.deepEqual(profile.links, []);
    assert.deepEqual(profile.supportLinks, []);
  });

  it("splits support links out of the stored JSON", async () => {
    const { controller } = authorController({
      ...ADA,
      links: JSON.stringify([
        { label: "Site", url: "https://ada.example" },
        { label: "Bandcamp", url: "https://ada.bandcamp.com", support: true }
      ])
    });
    assertObjectContains(await controller.get(req({ params: { id: "author00001" } }), res), {
      links: [{ label: "Site", url: "https://ada.example" }],
      supportLinks: [{ label: "Bandcamp", url: "https://ada.bandcamp.com" }]
    });
  });

  it("mine returns the caller's own profile", async () => {
    const { controller, repos } = authorController();
    assert.deepEqual(await controller.mine(req({}), res), {
      id: "author00001",
      name: "Ada Crosby",
      bio: "Hymn writer",
      portraitUrl: "http://cdn/commons/writers/ada.jpg",
      links: [{ label: "Site", url: "https://ada.example" }],
      supportLinks: []
    });
    assertCalledWith(repos.author.loadByUserId, "user0000001");
  });

  it("mine is empty when the caller owns no author row", async () => {
    const { controller } = authorController(null);
    assert.deepEqual(await controller.mine(req({}), res), {});
  });

  it("saves the bio and cleaned links", async () => {
    const { controller, repos } = authorController();
    const body = { bio: "  Writes hymns.  ", links: [{ label: "Site", url: "https://ada.example" }, { label: "", url: "  " }] };
    const result = await controller.saveMine(req({ body }), res);
    assertCalledWith(repos.author.update, "author00001", { bio: "Writes hymns.", links: JSON.stringify([{ label: "Site", url: "https://ada.example" }]) });
    assertObjectContains(result, { bio: "Writes hymns.", links: [{ label: "Site", url: "https://ada.example" }] });
  });

  it("clears the bio and links when both are empty", async () => {
    const { controller, repos } = authorController();
    await controller.saveMine(req({ body: { bio: "", links: [] } }), res);
    assertCalledWith(repos.author.update, "author00001", { bio: null, links: null });
  });

  it("rejects a caller who owns no author row", async () => {
    const { controller, repos } = authorController(null);
    assertObjectContains(await controller.saveMine(req({ body: { bio: "hi" } }), res), { status: 404 });
    assert.equal(repos.author.update.mock.callCount(), 0);
  });

  it("rejects a bio over 2000 characters", async () => {
    const { controller, repos } = authorController();
    assertObjectContains(await controller.saveMine(req({ body: { bio: "x".repeat(2001) } }), res), { status: 400 });
    assert.equal(repos.author.update.mock.callCount(), 0);
  });

  it("rejects more than five links", async () => {
    const { controller, repos } = authorController();
    const links = Array.from({ length: 6 }, (_, i) => ({ label: `L${i}`, url: `https://a${i}.example` }));
    assertObjectContains(await controller.saveMine(req({ body: { links } }), res), { status: 400 });
    assert.equal(repos.author.update.mock.callCount(), 0);
  });

  it("rejects a link that is not http or https", async () => {
    const { controller, repos } = authorController();
    const result = (await controller.saveMine(req({ body: { links: [{ label: "x", url: "javascript:alert(1)" }] } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.ok(result.obj.errors[0].includes("javascript:alert(1)"));
    assert.equal(repos.author.update.mock.callCount(), 0);
  });

  it("saves support links beside site links", async () => {
    const { controller, repos } = authorController();
    const body = {
      bio: "Writes hymns.",
      links: [{ label: "Site", url: "https://ada.example" }],
      supportLinks: [{ label: "Bandcamp", url: "https://ada.bandcamp.com" }]
    };
    const result = await controller.saveMine(req({ body }), res);
    assertCalledWith(repos.author.update, "author00001", {
      bio: "Writes hymns.",
      links: JSON.stringify([
        { label: "Site", url: "https://ada.example" },
        { label: "Bandcamp", url: "https://ada.bandcamp.com", support: true }
      ])
    });
    assertObjectContains(result, {
      links: [{ label: "Site", url: "https://ada.example" }],
      supportLinks: [{ label: "Bandcamp", url: "https://ada.bandcamp.com" }]
    });
  });

  it("keeps existing support links when the body omits them", async () => {
    const { controller, repos } = authorController({
      ...ADA,
      links: JSON.stringify([
        { label: "Site", url: "https://ada.example" },
        { label: "Bandcamp", url: "https://ada.bandcamp.com", support: true }
      ])
    });
    await controller.saveMine(req({ body: { bio: "Hi", links: [{ label: "Site", url: "https://ada.example" }] } }), res);
    assertCalledWith(repos.author.update, "author00001", {
      bio: "Hi",
      links: JSON.stringify([
        { label: "Site", url: "https://ada.example" },
        { label: "Bandcamp", url: "https://ada.bandcamp.com", support: true }
      ])
    });
  });

  it("clears support links when the body sends an empty list", async () => {
    const { controller, repos } = authorController({
      ...ADA,
      links: JSON.stringify([{ label: "Bandcamp", url: "https://ada.bandcamp.com", support: true }])
    });
    await controller.saveMine(req({ body: { bio: "Hi", links: [], supportLinks: [] } }), res);
    assertCalledWith(repos.author.update, "author00001", { bio: "Hi", links: null });
  });

  it("rejects more than five support links", async () => {
    const { controller, repos } = authorController();
    const supportLinks = Array.from({ length: 6 }, (_, i) => ({ label: `S${i}`, url: `https://s${i}.example` }));
    assertObjectContains(await controller.saveMine(req({ body: { supportLinks } }), res), { status: 400 });
    assert.equal(repos.author.update.mock.callCount(), 0);
  });

  it("rejects a support link that is not http or https", async () => {
    const { controller, repos } = authorController();
    const result = (await controller.saveMine(req({ body: { supportLinks: [{ label: "x", url: "javascript:alert(1)" }] } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.ok(result.obj.errors[0].includes("javascript:alert(1)"));
    assert.equal(repos.author.update.mock.callCount(), 0);
  });
});
