import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });

const { MessagingBaseController } = await import("../MessagingBaseController.js");

const ctrl = Object.create(MessagingBaseController.prototype) as InstanceType<typeof MessagingBaseController>;

describe("MessagingBaseController.isAnonPublicConversation", () => {
  it("allows only public streamingLive rooms with anonymous posts", () => {
    assert.equal(ctrl["isAnonPublicConversation"]({ contentType: "streamingLive", allowAnonymousPosts: true, visibility: "public" }), true);
  });

  it("rejects host chat, groups, and rooms missing the public/anon flags", () => {
    assert.equal(ctrl["isAnonPublicConversation"]({ contentType: "streamingLiveHost", allowAnonymousPosts: true, visibility: "public" }), false);
    assert.equal(ctrl["isAnonPublicConversation"]({ contentType: "group", allowAnonymousPosts: true, visibility: "public" }), false);
    assert.equal(ctrl["isAnonPublicConversation"]({ contentType: "streamingLive", allowAnonymousPosts: false, visibility: "public" }), false);
    assert.equal(ctrl["isAnonPublicConversation"]({ contentType: "streamingLive", allowAnonymousPosts: true, visibility: "hidden" }), false);
    assert.equal(ctrl["isAnonPublicConversation"](null), false);
  });
});

describe("MessagingBaseController.isAuthenticated / isSameChurch", () => {
  // CustomBaseController builds an AuthenticatedUser out of an empty Principal for anonymous
  // requests, so every field is "" rather than the object being null.
  const anon = { id: "", churchId: "", personId: "" };
  const member = { id: "u1", churchId: "c1", personId: "p1" };

  it("treats the empty anonymous AuthenticatedUser as unauthenticated", () => {
    assert.equal(ctrl["isAuthenticated"](anon), false);
    assert.equal(ctrl["isAuthenticated"](null), false);
    assert.equal(ctrl["isAuthenticated"](undefined), false);
    assert.equal(ctrl["isAuthenticated"]({ id: "u1", churchId: "" }), false);
    assert.equal(ctrl["isAuthenticated"](member), true);
  });

  it("only matches a real principal against a non-empty church", () => {
    assert.equal(ctrl["isSameChurch"](member, "c1"), true);
    assert.equal(ctrl["isSameChurch"](member, "c2"), false);
    assert.equal(ctrl["isSameChurch"](anon, ""), false);
    assert.equal(ctrl["isSameChurch"](anon, "c1"), false);
    assert.equal(ctrl["isSameChurch"](member, undefined), false);
  });
});
