import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import jwt from "jsonwebtoken";
import type { Repos } from "../../repositories/index.js";
import type { User } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
    FileStorageHelper: { store: mock.fn(), remove: mock.fn() },
    AwsHelper: { S3Read: mock.fn() }
  }
});
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
let createForNewUser = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
mock.module("../UserChurchHelper.js", { exports: { UserChurchHelper: { createForNewUser: (...args: unknown[]) => createForNewUser(...args) } } });

const { SsoHelper } = await import("../SsoHelper.js");
const { Environment } = await import("../../../../shared/helpers/Environment.js");

before(() => {
  Environment.jwtSecret = "test-secret";
  Environment.ssoAllowedOrigins = "https://myapp.com";
});

describe("SsoHelper state JWT", () => {
  it("round-trips a valid state token", () => {
    const token = SsoHelper.createState("https://church.b1.church/login");
    const payload = SsoHelper.verifyState(token);
    assert.equal(payload?.returnUrl, "https://church.b1.church/login");
    assert.equal(typeof payload?.nonce, "string");
    assert.ok(payload?.nonce.length > 0);
  });

  it("rejects a tampered token", () => {
    const token = SsoHelper.createState("https://church.b1.church/login");
    const tampered = token.slice(0, -3) + (token.slice(-3) === "AAA" ? "BBB" : "AAA");
    assert.equal(SsoHelper.verifyState(tampered), null);
  });

  it("rejects an expired token", () => {
    const expired = jwt.sign({ returnUrl: "https://church.b1.church/x", nonce: "n" }, Environment.jwtSecret, { expiresIn: "-10s" });
    assert.equal(SsoHelper.verifyState(expired), null);
  });

  it("rejects a token signed with the wrong secret", () => {
    assert.equal(SsoHelper.verifyState(jwt.sign({ returnUrl: "https://church.b1.church/x", nonce: "n" }, Environment.jwtSecret, { algorithm: "HS512" })), null);
    const forged = jwt.sign({ returnUrl: "https://church.b1.church/x", nonce: "n" }, "wrong-secret");
    assert.equal(SsoHelper.verifyState(forged), null);
  });
});

describe("SsoHelper.validateReturnUrl", () => {
  it("rejects an untrusted origin", async () => {
    assert.equal(await SsoHelper.validateReturnUrl("https://evil.com/login"), false);
  });

  it("accepts *.b1.church hosts", async () => {
    assert.equal(await SsoHelper.validateReturnUrl("https://grace.b1.church/login"), true);
    assert.equal(await SsoHelper.validateReturnUrl("https://b1.church/login"), true);
  });

  it("accepts localhost on any port only in dev-like environments", async () => {
    Environment.currentEnvironment = "prod";
    assert.equal(await SsoHelper.validateReturnUrl("http://localhost:3101/login"), false);
    Environment.currentEnvironment = "dev";
    assert.equal(await SsoHelper.validateReturnUrl("http://localhost:3101/login"), true);
    assert.equal(await SsoHelper.validateReturnUrl("http://127.0.0.1:8080/x"), true);
  });

  it("rejects plain-http b1.church hosts", async () => {
    assert.equal(await SsoHelper.validateReturnUrl("http://grace.b1.church/login"), false);
  });

  it("accepts the FreePlay Admin and Lessons.church sites over https only", async () => {
    for (const host of ["admin.freeplay.church", "lessons.church"]) {
      assert.equal(await SsoHelper.validateReturnUrl(`https://${host}/login`), true);
      assert.equal(await SsoHelper.validateReturnUrl(`http://${host}/login`), false);
    }
  });

  it("rejects other subdomains, ports and lookalikes of the first-party sites", async () => {
    assert.equal(await SsoHelper.validateReturnUrl("https://evil.freeplay.church/login"), false);
    assert.equal(await SsoHelper.validateReturnUrl("https://evil.lessons.church/login"), false);
    assert.equal(await SsoHelper.validateReturnUrl("https://admin.freeplay.church:8443/login"), false);
    assert.equal(await SsoHelper.validateReturnUrl("https://admin.freeplay.church.evil.com/login"), false);
    assert.equal(await SsoHelper.validateReturnUrl("https://admin.freeplay.church@evil.com/login"), false);
  });

  it("accepts a configured SSO_ALLOWED_ORIGINS entry", async () => {
    assert.equal(await SsoHelper.validateReturnUrl("https://myapp.com/login?foo=1"), true);
  });

  it("rejects non-http(s) protocols and garbage", async () => {
    assert.equal(await SsoHelper.validateReturnUrl("ftp://grace.b1.church/x"), false);
    assert.equal(await SsoHelper.validateReturnUrl("not a url"), false);
    assert.equal(await SsoHelper.validateReturnUrl(""), false);
  });

  it("rejects a church-domains-table host that is not in SSO_ALLOWED_ORIGINS", async () => {
    // The domains table is populated without ownership/DNS verification, so it is no longer trusted.
    assert.equal(await SsoHelper.validateReturnUrl("https://custom.org/login"), false);
  });

  it("accepts a church-domains-table host only once it is in SSO_ALLOWED_ORIGINS", async () => {
    const prev = Environment.ssoAllowedOrigins;
    Environment.ssoAllowedOrigins = "https://custom.org";
    try {
      assert.equal(await SsoHelper.validateReturnUrl("https://custom.org/login"), true);
    } finally {
      Environment.ssoAllowedOrigins = prev;
    }
  });
});

describe("SsoHelper.checkEmailTrust", () => {
  it("accepts a verified Google email", () => {
    assert.deepEqual(SsoHelper.checkEmailTrust("google", { email: "A@Example.com", email_verified: true }), { ok: true, email: "a@example.com" });
  });

  it("rejects an unverified Google email", () => {
    const result = SsoHelper.checkEmailTrust("google", { email: "a@example.com", email_verified: false });
    assert.equal(result.ok, false);
  });

  it("accepts a Microsoft consumer-tenant email", () => {
    const result = SsoHelper.checkEmailTrust("microsoft", { email: "a@outlook.com", tid: "9188040d-6c67-4c5b-b112-36a304b66dad" });
    assert.deepEqual(result, { ok: true, email: "a@outlook.com" });
  });

  it("rejects a Microsoft foreign-tenant email without xms_edov", () => {
    const result = SsoHelper.checkEmailTrust("microsoft", { email: "a@corp.com", tid: "some-other-tenant" });
    assert.equal(result.ok, false);
  });

  it("accepts a Microsoft foreign-tenant email when xms_edov is true", () => {
    const result = SsoHelper.checkEmailTrust("microsoft", { email: "a@corp.com", tid: "some-other-tenant", xms_edov: true });
    assert.deepEqual(result, { ok: true, email: "a@corp.com" });
  });

  it("uses the email claim (not preferred_username/UPN) when trusting via xms_edov", () => {
    const result = SsoHelper.checkEmailTrust("microsoft", { email: "real@corp.com", preferred_username: "upn@corp.com", tid: "some-other-tenant", xms_edov: true });
    assert.deepEqual(result, { ok: true, email: "real@corp.com" });
  });

  it("rejects an xms_edov account with no email claim (UPN alone is not trusted)", () => {
    const result = SsoHelper.checkEmailTrust("microsoft", { preferred_username: "upn@corp.com", tid: "some-other-tenant", xms_edov: true });
    assert.equal(result.ok, false);
  });

  it("rejects when no email claim is present", () => {
    assert.equal(SsoHelper.checkEmailTrust("google", { email_verified: true }).ok, false);
  });
});

describe("SsoHelper.fetchProviderPhoto", () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  const mockRes = (contentType: string, bytes: number, contentLength?: string) => ({
    ok: true,
    status: 200,
    headers: {
      get: (h: string) => {
        const key = h.toLowerCase();
        if (key === "content-type") return contentType;
        if (key === "content-length") return contentLength ?? String(bytes);
        return null;
      }
    },
    arrayBuffer: async () => new Uint8Array(bytes).buffer
  });

  it("rejects a non-image content-type", async () => {
    global.fetch = mock.fn(async () => mockRes("text/html", 100)) as typeof fetch;
    assert.equal(await SsoHelper.fetchProviderPhoto("google", { picture: "https://x/p.jpg" }), null);
  });

  it("rejects a photo over the size cap", async () => {
    global.fetch = mock.fn(async () => mockRes("image/jpeg", 3 * 1024 * 1024)) as typeof fetch;
    assert.equal(await SsoHelper.fetchProviderPhoto("google", { picture: "https://x/p.jpg" }), null);
  });

  it("rejects a photo whose declared content-length exceeds the cap", async () => {
    global.fetch = mock.fn(async () => mockRes("image/jpeg", 1024, String(3 * 1024 * 1024))) as typeof fetch;
    assert.equal(await SsoHelper.fetchProviderPhoto("google", { picture: "https://x/p.jpg" }), null);
  });

  it("accepts a valid image within the cap", async () => {
    global.fetch = mock.fn(async () => mockRes("image/png", 1024)) as typeof fetch;
    const result = await SsoHelper.fetchProviderPhoto("google", { picture: "https://x/p.png" });
    assert.match(result, /^data:image\/png;base64,/);
  });
});

describe("SsoHelper.extractNames", () => {
  it("prefers given_name/family_name", () => {
    assert.deepEqual(SsoHelper.extractNames({ given_name: "Jane", family_name: "Doe", name: "ignored" }), { firstName: "Jane", lastName: "Doe" });
  });

  it("falls back to splitting name", () => {
    assert.deepEqual(SsoHelper.extractNames({ name: "Jane Q Doe" }), { firstName: "Jane", lastName: "Q Doe" });
  });
});

describe("SsoHelper.findOrCreateUser", () => {
  // jest's mockReset().mockResolvedValue(undefined): a fresh mock each test.
  beforeEach(() => { createForNewUser = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined); });

  it("returns an existing user without creating", async () => {
    const existing = { id: "u1", email: "a@example.com" };
    const repos = Object.assign({} as Repos, { user: { loadByEmail: mock.fn(async () => existing), save: mock.fn() } });

    const result = await SsoHelper.findOrCreateUser("A@Example.com", "Jane", "Doe", repos);

    assert.deepEqual(result, { user: existing, isNew: false });
    assert.equal(repos.user.save.mock.callCount(), 0);
    assert.equal(createForNewUser.mock.callCount(), 0);
  });

  it("creates a normalized user and links matching people when none exists", async () => {
    const repos = Object.assign({} as Repos, {
      user: {
        loadByEmail: mock.fn(async () => null),
        save: mock.fn(async (u: User) => ({ ...u, id: "new1" }))
      }
    });

    const result = await SsoHelper.findOrCreateUser("New@Example.com", "New", "User", repos);

    assert.equal(result.isNew, true);
    assert.equal(result.user.id, "new1");
    assert.equal(result.user.email, "new@example.com");
    assert.ok(result.user.password);
    assert.equal(result.user.authGuid, undefined);
    assertCalledWith(createForNewUser, "new1", "new@example.com");
  });
});

describe("SsoHelper.appendParam", () => {
  it("adds a query string when none exists", () => {
    assert.equal(SsoHelper.appendParam("https://x.b1.church/login", "jwt", "abc"), "https://x.b1.church/login?jwt=abc");
  });

  it("appends to an existing query string and encodes the value", () => {
    assert.equal(SsoHelper.appendParam("https://x.b1.church/login?a=1", "loginError", "bad thing"), "https://x.b1.church/login?a=1&loginError=bad%20thing");
  });
});

describe("SsoHelper.configuredProviders", () => {
  afterEach(() => {
    Environment.googleSsoClientId = "";
    Environment.googleSsoClientSecret = "";
    Environment.microsoftSsoClientId = "";
    Environment.microsoftSsoClientSecret = "";
  });

  it("lists only providers with both id and secret set", () => {
    Environment.googleSsoClientId = "gid";
    Environment.googleSsoClientSecret = "gsecret";
    assert.deepEqual(SsoHelper.configuredProviders(), ["google"]);
  });

  it("returns an empty array when nothing is configured", () => {
    assert.deepEqual(SsoHelper.configuredProviders(), []);
  });
});
