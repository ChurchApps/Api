import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Setting } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    YouTubeHelper: {},
    VimeoHelper: {},
    OpenAiHelper: {},
    Environment: {}
  }
});
// EnvironmentBase: the Jest factory left it undefined; ESM needs the name to exist.
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: {}, EnvironmentBase: undefined } });
mock.module("../../helpers/PersonFileStorage.js", { exports: { PersonFileStorage: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { streamingServices: { edit: "streamingEdit" } } } });
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: mock.fn(async () => ({ id: "c1", name: "Grace & Peace", subDomain: "grace" })),
      loadSetting: mock.fn(async () => "https://cdn.test/logo.png")
    })
  }
});

const { SermonController } = await import("../SermonController.js");

const makeRes = () => {
  const res = { status: mock.fn((): unknown => res), send: mock.fn((_body: string) => {}), set: mock.fn() };
  return res;
};

const sermons = [
  { id: "s1", churchId: "c1", title: "Hope & Healing", description: "A <good> word", videoType: "youtube", videoUrl: "https://www.youtube.com/embed/abc", duration: 3725, publishDate: new Date("2026-09-01T00:00:00Z"), thumbnail: "https://cdn.test/s1.png" },
  { id: "s2", churchId: "c1", title: "Uploaded Audio", description: "", videoType: "custom", videoUrl: "https://www.youtube.com/embed/def", audioUrl: "https://cdn.test/s2.mp3", duration: 1800, publishDate: new Date("2026-08-25T00:00:00Z") },
  { id: "s3", churchId: "c1", title: "Direct Video", description: "", videoType: "custom", videoUrl: "https://cdn.test/s3.mp4", duration: 0 }
];

const runRss = async () => {
  const controller = new SermonController();
  Object.assign(controller, {
    repos: {
      sermon: { loadPublicAll: mock.fn(async () => sermons) },
      setting: { loadByKeyNames: mock.fn(async (): Promise<Setting[]> => []) }
    },
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action()
  });
  const res = makeRes();
  const query: express.Request["query"] = { siteUrl: "https://grace.b1.church/" };
  await controller.rss("c1", { query } as express.Request, res as unknown as express.Response);
  return { res, body: res.send.mock.calls[0].arguments[0] };
};

describe("SermonController.rss podcast feed", () => {
  it("includes only sermons with a direct media file", async () => {
    const { body } = await runRss();
    assert.ok(body.includes("Uploaded Audio"));
    assert.ok(body.includes("Direct Video"));
    assert.ok(!body.includes("Hope &amp; Healing"));
  });

  it("emits enclosures with the right mime types", async () => {
    const { body } = await runRss();
    assert.ok(body.includes('<enclosure url="https://cdn.test/s2.mp3" type="audio/mpeg"'));
    assert.ok(body.includes('<enclosure url="https://cdn.test/s3.mp4" type="video/mp4"'));
  });

  it("emits the itunes namespace, channel tags and durations", async () => {
    const { res, body } = await runRss();
    assertCalledWith(res.set, "Content-Type", "application/rss+xml");
    assert.ok(body.includes('xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"'));
    assert.ok(body.includes("<itunes:author>Grace &amp; Peace</itunes:author>"));
    assert.ok(body.includes("<itunes:explicit>false</itunes:explicit>"));
    assert.ok(body.includes('<itunes:category text="Religion &amp; Spirituality">'));
    assert.ok(body.includes('<itunes:image href="https://cdn.test/logo.png" />'));
    assert.ok(body.includes("<itunes:duration>30:00</itunes:duration>"));
  });

  it("escapes xml and links to the site url without a trailing slash", async () => {
    const { body } = await runRss();
    assert.ok(body.includes("<title>Grace &amp; Peace</title>"));
    assert.ok(body.includes("<link>https://grace.b1.church/sermons/s2</link>"));
  });

  it("prefers the podcastTitle and podcastImage settings", async () => {
    const controller = new SermonController();
    Object.assign(controller, {
      repos: {
        sermon: { loadPublicAll: mock.fn(async () => sermons) },
        setting: { loadByKeyNames: mock.fn(async () => [{ keyName: "podcastTitle", value: "Grace Sermons" }, { keyName: "podcastImage", value: "https://cdn.test/pod.png" }]) }
      },
      actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action()
    });
    const res = makeRes();
    await controller.rss("c1", { query: {} } as express.Request, res as unknown as express.Response);
    const body = res.send.mock.calls[0].arguments[0];
    assert.ok(body.includes("<title>Grace Sermons</title>"));
    assert.ok(body.includes('<itunes:image href="https://cdn.test/pod.png" />'));
  });
});
