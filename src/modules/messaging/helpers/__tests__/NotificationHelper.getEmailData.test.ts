import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// getReposMock and axiosPost are recreated in beforeEach (mockReset); the module mocks read them at call time.
let getReposMock = mock.fn<(name: string) => Promise<unknown>>();
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: (...a: [string]) => getReposMock(...a) } } });
mock.module("../WebPushHelper.js", { exports: { B1_ADMIN_PUSH_APP: "B1AdminPwa", WebPushHelper: {} } });
mock.module("../ExpoPushHelper.js", { exports: { ExpoPushHelper: {} } });
mock.module("../DeliveryHelper.js", { exports: { DeliveryHelper: {} } });
mock.module("@churchapps/apihelper", {
  exports: {
    FileStorageHelper: undefined,
    PersonHelper: undefined,
    EmailHelper: { sendEmail: mock.fn(), sendTemplatedEmail: mock.fn() }
  }
});
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "should-not-be-posted", membershipApi: "http://unused" } } });
let axiosPost = mock.fn();
const axiosPostProxy = (...a: unknown[]) => axiosPost(...a);
mock.module("axios", { exports: { default: { post: axiosPostProxy, get: mock.fn() }, post: axiosPostProxy } });

const { NotificationHelper } = await import("../NotificationHelper.js");

describe("NotificationHelper.getEmailData", () => {
  beforeEach(() => {
    getReposMock = mock.fn<(name: string) => Promise<unknown>>();
    axiosPost = mock.fn();
  });

  it("loads emails from membership repos and does not POST jwtSecret", async () => {
    const loadByIdsOnly = mock.fn(async () => [{ id: "p1", email: "a@b.com" }, { id: "p2", email: "c@d.com" }]);
    getReposMock.mock.mockImplementation(async () => ({ person: { loadByIdsOnly } }));

    const result = await NotificationHelper.getEmailData([{ personId: "p1" }, {}, { personId: "" }, { personId: "p2" }, { personId: "p1" }]);

    assertCalledWith(getReposMock, "membership");
    assertCalledWith(loadByIdsOnly, ["p1", "p2"]);
    // Jest's toEqual ignored the undefined firstName/displayName the helper copies over.
    assert.deepEqual(result, [{ id: "p1", email: "a@b.com", firstName: undefined, displayName: undefined }, { id: "p2", email: "c@d.com", firstName: undefined, displayName: undefined }]);
    assert.equal(axiosPost.mock.callCount(), 0);
  });
});
