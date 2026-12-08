/** A OneDrive link lookup that never answers falls back to the bearer url instead of holding the manifest build past the Lambda timeout. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";

mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: () => undefined,
    getProviderConfig: () => null,
    getProvider: () => null,
    // Imported by other loaded files; undefined as under jest's factory mock.
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    TokenHelper: undefined,
    navigateToPath: undefined
  }
});
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => null, loadGroup: async () => null }) } });

const { ScreenManifestHelper } = await import("../ScreenManifestHelper.js");

const fileUrl = "https://graph.microsoft.com/v1.0/me/drive/items/FILE1/content";

function ctx() {
  const auth = new Map<string, Promise<{ access_token: string }>>([["onedrive|", Promise.resolve({ access_token: "tok" })]]);
  return { repos: {}, churchId: "CHU1", files: new Map(), instructions: new Map(), folderTitles: new Map(), auth, timings: new Map(), counts: { entries: 0, occurrences: 0, items: 0 } };
}

type Direct = { directDownload: (c: ReturnType<typeof ctx>, providerId: string, fileId: string, ministryId: string | null) => Promise<unknown> };
const directDownload = (c: ReturnType<typeof ctx>) => (ScreenManifestHelper as unknown as Direct).directDownload(c, "onedrive", "FILE1", null);

describe("ScreenManifestHelper OneDrive link lookup", () => {
  const realFetch = global.fetch;
  const linkTimeout = ScreenManifestHelper.linkTimeoutMs;
  let errorSpy: Mock<typeof console.error>;

  beforeEach(() => { errorSpy = mock.method(console, "error", () => undefined); });
  afterEach(() => {
    global.fetch = realFetch;
    ScreenManifestHelper.linkTimeoutMs = linkTimeout;
    errorSpy.mock.restore();
  });

  it("still returns the pre-signed link when OneDrive answers with a redirect", async () => {
    global.fetch = mock.fn(async () => new Response(null, { status: 302, headers: { location: "https://signed.example.com/f" } }));
    assert.deepEqual(await directDownload(ctx()), { url: "https://signed.example.com/f" });
  });

  it("gives up on a hung lookup and falls back to the bearer url", async () => {
    ScreenManifestHelper.linkTimeoutMs = 50;
    // Hangs until aborted, like the calls SLOW_MANIFEST_PENDING showed waiting at 20 s.
    const hung = mock.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason));
    }));
    global.fetch = hung;

    const guard = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1000));
    const result = await Promise.race([directDownload(ctx()), guard]);

    assert.deepEqual(result, { url: fileUrl, headers: { Authorization: "Bearer tok" } });
    assert.notEqual(hung.mock.calls[0].arguments[1]?.signal, undefined);
  });
});
