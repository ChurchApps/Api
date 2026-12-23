import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { asMock, assertCalledWithArgs, clearCalls, stringContaining, stringMatching } from "./matchers.js";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import type { Report, Submission } from "../models/index.js";

const sendTransactional = mock.fn(async () => {});
mock.module("../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional } } });
const loadByIds = mock.fn(async (_ids: string[]): Promise<{ id: string; email?: string }[]> => [{ id: "user0000001", email: "writer@example.com" }]);
mock.module("../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ user: { loadByIds } })) } } });
mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@churchapps.org", worshipCommonsRoot: "https://worshipcommons.org", b1AdminRoot: "https://admin.b1.church" } } });

const { CommonsMailHelper } = await import("../helpers/CommonsMailHelper.js");
const { TransactionalEmailHelper } = await import("../../../shared/helpers/TransactionalEmailHelper.js");
const { RepoManager } = await import("../../../shared/infrastructure/RepoManager.js");
const clearAllMocks = () => clearCalls(sendTransactional, loadByIds, RepoManager.getRepos);

const sub = (): Submission => ({ id: "sub00000001", submittedBy: "user0000001", payload: { name: "New Hymn" } });

describe("CommonsMailHelper writer emails", () => {
  beforeEach(() => {
    clearAllMocks();
    loadByIds.mock.mockImplementation(async () => ([{ id: "user0000001", email: "writer@example.com" }]));
  });

  it("emails the writer after a submission is received", async () => {
    await CommonsMailHelper.notifyReceived(sub());
    assertCalledWith(RepoManager.getRepos, "membership");
    assertCalledWith(loadByIds, ["user0000001"]);
    assertCalledWithArgs(TransactionalEmailHelper.sendTransactional, "support@churchapps.org", "writer@example.com", "WorshipCommons", "https://worshipcommons.org", "We received New Hymn", stringContaining("/my-songs"));
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("New Hymn"));
    assert.ok(body.includes("human reviewer"));
    assert.ok(body.includes("few days"));
    assert.ok(body.includes("https://worshipcommons.org/my-songs"));
  });

  it("emails the writer when a song is approved", async () => {
    await CommonsMailHelper.notifyApproved(sub(), "asset000001");
    assertCalledWithArgs(TransactionalEmailHelper.sendTransactional, "support@churchapps.org", "writer@example.com", "WorshipCommons", "https://worshipcommons.org", "New Hymn is live on WorshipCommons", stringContaining("https://worshipcommons.org/songs/asset000001"));
  });

  it("lists what a partial approve left out", async () => {
    await CommonsMailHelper.notifyApproved(sub(), "asset000001", [{ name: "sheetPdf.pdf", reason: "blurry scan" }, { name: "demoAudio.mp3", reason: "clipping <loud>" }]);
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("https://worshipcommons.org/songs/asset000001"));
    assert.ok(body.includes("Not included this time"));
    assert.ok(body.includes("<strong>sheetPdf.pdf</strong> — blurry scan"));
    assert.ok(body.includes("clipping &lt;loud&gt;"));
  });

  it("does not mention declined files on a full approve", async () => {
    await CommonsMailHelper.notifyApproved(sub(), "asset000001");
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(!body.includes("Not included"));
  });

  it("emails the writer when a reviewer asks for changes", async () => {
    await CommonsMailHelper.notifyChangesRequested(sub(), "  Bar 12 needs a chord.  ");
    const [from, to, app, url, subject, body] = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
    assert.equal(from, "support@churchapps.org");
    assert.equal(to, "writer@example.com");
    assert.equal(app, "WorshipCommons");
    assert.equal(url, "https://worshipcommons.org");
    assert.equal(subject, "Changes requested: New Hymn");
    assert.ok(body.includes("asked for changes"));
    assert.ok(body.includes("back in your drafts"));
    assert.ok(body.includes('<a href="https://worshipcommons.org/upload?draft=sub00000001">'));
    assert.ok(body.includes("<p>Bar 12 needs a chord.</p>"));
    assert.ok(body.includes("https://worshipcommons.org/my-songs"));
    assert.ok(body.includes("support@churchapps.org"));
  });

  it("sends a change to a live song back to its edit page", async () => {
    await CommonsMailHelper.notifyChangesRequested({ ...sub(), type: "correction", assetId: "asset000001" }, "Fix verse 2");
    assert.ok((asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5]).includes("https://worshipcommons.org/songs/asset000001/edit?draft=sub00000001"));
  });

  for (const method of ["notifyReceived", "notifyApproved", "notifyChangesRequested", "notifyRejected"] as const) {
    it(`${method} shares the my-songs link and support footer`, async () => {
      await CommonsMailHelper[method](sub(), method === "notifyApproved" ? "asset000001" : method === "notifyRejected" ? "quality" : "a note");
      const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
      assert.ok(body.includes('<a href="https://worshipcommons.org/my-songs">'));
      assert.ok(body.includes("Questions? Email support@churchapps.org."));
      assert.ok(body.includes("New Hymn"));
    });
  };

  it("escapes user text but keeps the SongSelect search on the raw title", async () => {
    await CommonsMailHelper.notifyRejected({ ...sub(), payload: { name: "Rock & Roll <3" } }, "ccli", "see <b>SongSelect</b>");
    const [, , , , subject, body] = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
    assert.equal(subject, "An update on Rock &amp; Roll &lt;3");
    assert.ok(body.includes("see &lt;b&gt;SongSelect&lt;/b&gt;"));
    assert.ok(body.includes("SearchText=Rock%20%26%20Roll%20%3C3"));
  });

  it("maps reject reasons and includes the reviewer note", async () => {
    await CommonsMailHelper.notifyRejected(sub(), "quality", "needs a chorus");
    const [from, to, app, url, subject, body] = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
    assert.equal(from, "support@churchapps.org");
    assert.equal(to, "writer@example.com");
    assert.equal(app, "WorshipCommons");
    assert.equal(url, "https://worshipcommons.org");
    assert.equal(subject, "An update on New Hymn");
    assert.ok(body.includes("didn't make the WorshipCommons library"));
    assert.ok(body.includes("quality bar"));
    assert.ok(body.includes("needs a chorus"));
    assert.ok(body.includes("support@churchapps.org"));
  });

  for (const [reason, snippet] of [
    ["duplicate", "duplicate"],
    ["licensing", "licensing"],
    ["offtopic", "isn't a fit"],
    ["incomplete", "missing required"],
    ["other", "not to add it"]
  ]) {
    it(`maps ${reason} to a human sentence`, async () => {
      await CommonsMailHelper.notifyRejected(sub(), reason);
      const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
      assert.ok(body.includes(snippet));
      assert.ok(!body.includes("needs a chorus"));
    });
  };

  it("points a ccli rejection at a SongSelect search for the title", async () => {
    await CommonsMailHelper.notifyRejected(sub(), "ccli");
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("CCLI catalog"));
    assert.ok(body.includes("https://songselect.ccli.com/search/results?SearchText=New%20Hymn"));
    assert.ok(!body.includes("{songselect}"));
  });

  it("skips the email when the writer has no address", async () => {
    loadByIds.mock.mockImplementationOnce(async () => ([{ id: "user0000001" }]));
    await CommonsMailHelper.notifyReceived(sub());
    assert.equal(TransactionalEmailHelper.sendTransactional.mock.callCount(), 0);
  });

  it("skips the email when membership has no user", async () => {
    loadByIds.mock.mockImplementationOnce(async () => ([]));
    await CommonsMailHelper.notifyApproved(sub(), "asset000001");
    assert.equal(TransactionalEmailHelper.sendTransactional.mock.callCount(), 0);
  });

  it("does not fail the caller when mail throws", async () => {
    const err = mock.method(console, "error", () => {});
    sendTransactional.mock.mockImplementationOnce(async () => { throw new Error("ses down"); });
    await assert.equal(await CommonsMailHelper.notifyReceived(sub()), undefined);
    assert.notEqual(err.mock.callCount(), 0);
    err.mock.restore();
  });
});

describe("CommonsMailHelper.notifyReviewerDigest", () => {
  beforeEach(() => clearAllMocks());

  it("emails support when the pending queue is not empty", async () => {
    await CommonsMailHelper.notifyReviewerDigest(3, 1);
    assertCalledWithArgs(TransactionalEmailHelper.sendTransactional, "support@churchapps.org", "support@churchapps.org", "WorshipCommons", "https://worshipcommons.org", "3 WorshipCommons submissions waiting", stringMatching(/3 WorshipCommons submissions waiting.*1 older than 72 hours/));
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("https://admin.b1.church/admin?tab=commons"));
  });

  it("omits the stale clause when none are older than 72 hours", async () => {
    await CommonsMailHelper.notifyReviewerDigest(2, 0);
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("2 WorshipCommons submissions waiting"));
    assert.ok(!body.includes("72 hours"));
  });

  it("skips the digest when the queue is empty", async () => {
    await CommonsMailHelper.notifyReviewerDigest(0, 0);
    assert.equal(TransactionalEmailHelper.sendTransactional.mock.callCount(), 0);
  });
});

describe("CommonsMailHelper report emails", () => {
  const report = (over: Report = {}): Report => ({ id: "rep00000001", contentText: "Old Hymn", reason: "copyright", email: "reporter@example.com", ...over });

  beforeEach(() => {
    clearAllMocks();
    loadByIds.mock.mockImplementation(async () => ([{ id: "owner000001", email: "publisher@example.com" }]));
  });

  it("acknowledges the reporter at the raw address on the report, with no user lookup", async () => {
    await CommonsMailHelper.notifyReportReceived(report());
    assert.equal(RepoManager.getRepos.mock.callCount(), 0);
    const [from, to, app, url, subject, body] = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
    assert.equal(from, "support@churchapps.org");
    assert.equal(to, "reporter@example.com");
    assert.equal(app, "WorshipCommons");
    assert.equal(url, "https://worshipcommons.org");
    assert.equal(subject, "We received your report (rep00000001)");
    assert.ok(body.includes("Old Hymn"));
    assert.ok(body.includes("rep00000001"));
    assert.ok(body.includes("support@churchapps.org"));
  });

  it("falls back to generic wording when the report has no content text", async () => {
    await CommonsMailHelper.notifyReportReceived(report({ contentText: "  " }));
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("the content you reported"));
  });

  for (const [resolution, snippet] of [
    ["upheld", "agreed with your report"],
    ["dismissed", "no action was needed"],
    ["duplicate", "already received this report"]
  ]) {
    it(`tells the reporter the ${resolution} outcome`, async () => {
      await CommonsMailHelper.notifyReportResolved(report({ resolutionNote: "removed at the writer's request" }), resolution);
      const [, to, , , subject, body] = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
      assert.equal(to, "reporter@example.com");
      assert.equal(subject, "Your report (rep00000001) is resolved");
      assert.ok(body.includes(snippet));
      assert.ok(body.includes("removed at the writer's request"));
    });
  };

  it("omits an empty resolution note", async () => {
    await CommonsMailHelper.notifyReportResolved(report({ resolutionNote: "   " }), "dismissed");
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("rep00000001"));
    assert.ok(!body.includes("<p>   </p>"));
  });

  for (const method of ["notifyReportReceived", "notifyReportResolved"] as const) {
    it(`skips ${method} when the report has no email`, async () => {
      await CommonsMailHelper[method](report({ email: undefined }), "upheld");
      assert.equal(TransactionalEmailHelper.sendTransactional.mock.callCount(), 0);
    });
  };

  it("emails the publisher when a report takes their song down", async () => {
    await CommonsMailHelper.notifyTakedown({ id: "asset000001", name: "Old Hymn", publisherUserId: "owner000001" }, report());
    assertCalledWith(loadByIds, ["owner000001"]);
    const [, to, , , subject, body] = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
    assert.equal(to, "publisher@example.com");
    assert.equal(subject, "Old Hymn was taken down from WorshipCommons");
    assert.ok(body.includes("a copyright report"));
    assert.ok(body.includes("counter-notice"));
  });

  it("names a policy report in the takedown notice", async () => {
    await CommonsMailHelper.notifyTakedown({ id: "asset000001", name: "Old Hymn", publisherUserId: "owner000001" }, report({ reason: "policy" }));
    const body = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments[5];
    assert.ok(body.includes("a policy report"));
  });

  it("skips the takedown notice when the asset has no publisher", async () => {
    await CommonsMailHelper.notifyTakedown({ id: "asset000001", name: "Old Hymn" }, report());
    assert.equal(TransactionalEmailHelper.sendTransactional.mock.callCount(), 0);
  });

  it("does not fail the caller when a report email throws", async () => {
    const err = mock.method(console, "error", () => {});
    sendTransactional.mock.mockImplementationOnce(async () => { throw new Error("ses down"); });
    await assert.equal(await CommonsMailHelper.notifyReportReceived(report()), undefined);
    assert.notEqual(err.mock.callCount(), 0);
    err.mock.restore();
  });
});

describe("CommonsMailHelper proposal-type wording", () => {
  beforeEach(() => {
    clearAllMocks();
    loadByIds.mock.mockImplementation(async () => ([{ id: "user0000001", email: "writer@example.com" }]));
  });
  const typed = (type: string): Submission => ({ ...sub(), type });
  const last = () => asMock(TransactionalEmailHelper.sendTransactional).mock.calls.at(-1).arguments;

  it("names the proposal in the received, approved and rejected mails", async () => {
    await CommonsMailHelper.notifyReceived(typed("correction"));
    assert.equal(last()[4], "We received your correction to New Hymn");
    await CommonsMailHelper.notifyApproved(typed("correction"), "asset000001");
    assert.equal(last()[4], "Your correction to New Hymn was approved");
    assert.ok((last()[5]).includes("https://worshipcommons.org/songs/asset000001"));
    await CommonsMailHelper.notifyRejected(typed("additionalFile"), "quality", "the scan is blurry");
    assert.equal(last()[4], "An update on your file for New Hymn");
    assert.ok((last()[5]).includes("not to apply <strong>your file for New Hymn</strong>"));
    assert.ok((last()[5]).includes("the scan is blurry"));
    await CommonsMailHelper.notifyApproved(typed("translation"), "asset000001");
    assert.equal(last()[4], "Your translation (New Hymn) was approved");
    await CommonsMailHelper.notifyReceived(typed("arrangement"));
    assert.equal(last()[4], "We received your arrangement (New Hymn)");
  });

  it("tells a writer their removal request was applied and that the page is kept", async () => {
    await CommonsMailHelper.notifyApproved(typed("removal"), "asset000001");
    assert.equal(last()[4], "Your removal request for New Hymn was approved");
    assert.ok((last()[5]).includes("no longer listed"));
    assert.ok(!(last()[5]).includes("/songs/asset000001"));
  });

  it("keeps the plain title wording for a new song", async () => {
    await CommonsMailHelper.notifyApproved(typed("new"), "asset000001");
    assert.equal(last()[4], "New Hymn is live on WorshipCommons");
  });
});

describe("CommonsMailHelper.notifyDraftsExpiring", () => {
  beforeEach(() => clearAllMocks());

  it("lists the drafts, escapes titles and reports that the mail went out", async () => {
    assert.equal(await CommonsMailHelper.notifyDraftsExpiring("user0000001", [sub(), { ...sub(), payload: { name: "<b>Two" } }], 14), true);
    const args = asMock(TransactionalEmailHelper.sendTransactional).mock.calls[0].arguments;
    assert.equal(args[4], "2 of your drafts will be deleted in about 14 days");
    assert.ok(args[5].includes("New Hymn") && args[5].includes("&lt;b&gt;Two") && args[5].includes("/my-songs"));
  });

  it("reports false when there is no address or the send fails", async () => {
    loadByIds.mock.mockImplementationOnce(async () => []);
    assert.equal(await CommonsMailHelper.notifyDraftsExpiring("user0000001", [sub()], 14), false);
    const err = mock.method(console, "error", () => {});
    asMock(TransactionalEmailHelper.sendTransactional).mock.mockImplementationOnce(async () => { throw new Error("ses down"); });
    assert.equal(await CommonsMailHelper.notifyDraftsExpiring("user0000001", [sub()], 14), false);
    err.mock.restore();
  });
});
