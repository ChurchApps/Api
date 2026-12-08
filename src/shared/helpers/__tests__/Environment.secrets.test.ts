import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";
import { callArgs } from "../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
    EnvironmentBase: class {
      static async initBase() { return { appName: "API" }; }
    },
    AwsHelper: { readParameter: mock.fn(async () => "") }
  }
});

mock.module("../SsmParameters.js", { exports: { readSsmParameters: mock.fn(async () => ({})) } });

const { Environment } = await import("../Environment.js");

const SAMPLE_JWT = "jwt-secret-dev";
const SAMPLE_ENCRYPTION = "aSecretKeyOfExactly192BitsLength";
const VALID_JWT = "a-production-jwt-secret-32chars-min";
const VALID_ENCRYPTION = "a-production-encryption-key";

describe("Environment.init secret checks", () => {
  const saved: Record<string, string | undefined> = {};
  // jest.restoreAllMocks() in afterEach restored every spy made in a test.
  let spies: Mock<(...args: never[]) => unknown>[] = [];

  beforeEach(() => {
    ["JWT_SECRET", "ENCRYPTION_KEY", "GOCURRICULUM_CLIENT_SECRET", "GOOGLE_DRIVE_CLIENT_SECRET", "ONEDRIVE_CLIENT_SECRET"].forEach((key) => { saved[key] = process.env[key]; });
    process.env.GOCURRICULUM_CLIENT_SECRET = "x";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "x";
    process.env.ONEDRIVE_CLIENT_SECRET = "x";
    spies = [
      mock.method(Environment, "initBase", async () => ({ appName: "API" })),
      mock.method(Environment, "initializeDatabaseConnections", async () => undefined),
      mock.method(Environment, "initializeAppConfigs", async () => undefined)
    ];
  });

  afterEach(() => {
    Object.keys(saved).forEach((key) => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
    spies.forEach((s) => s.mock.restore());
    spies = [];
  });

  it("throws in prod on the sample JWT_SECRET", async () => {
    process.env.JWT_SECRET = SAMPLE_JWT;
    process.env.ENCRYPTION_KEY = VALID_ENCRYPTION;
    await assert.rejects(Environment.init("prod"), /JWT_SECRET/);
  });

  it("throws in staging on the sample JWT_SECRET", async () => {
    process.env.JWT_SECRET = SAMPLE_JWT;
    process.env.ENCRYPTION_KEY = VALID_ENCRYPTION;
    await assert.rejects(Environment.init("staging"), /JWT_SECRET/);
  });

  it("throws in prod on empty JWT_SECRET", async () => {
    delete process.env.JWT_SECRET;
    process.env.ENCRYPTION_KEY = VALID_ENCRYPTION;
    await assert.rejects(Environment.init("prod"), /JWT_SECRET/);
  });

  it("throws in staging on empty JWT_SECRET", async () => {
    process.env.JWT_SECRET = "";
    process.env.ENCRYPTION_KEY = VALID_ENCRYPTION;
    await assert.rejects(Environment.init("staging"), /JWT_SECRET/);
  });

  it("throws in prod when JWT_SECRET is shorter than 32 characters", async () => {
    process.env.JWT_SECRET = "too-short-to-be-safe";
    process.env.ENCRYPTION_KEY = VALID_ENCRYPTION;
    await assert.rejects(Environment.init("prod"), /JWT_SECRET/);
  });

  it("throws in prod on the sample ENCRYPTION_KEY", async () => {
    process.env.JWT_SECRET = VALID_JWT;
    process.env.ENCRYPTION_KEY = SAMPLE_ENCRYPTION;
    await assert.rejects(Environment.init("prod"), /ENCRYPTION_KEY/);
  });

  it("throws in staging on empty ENCRYPTION_KEY", async () => {
    process.env.JWT_SECRET = VALID_JWT;
    delete process.env.ENCRYPTION_KEY;
    await assert.rejects(Environment.init("staging"), /ENCRYPTION_KEY/);
  });

  it("accepts the sample ENCRYPTION_KEY in staging", async () => {
    process.env.JWT_SECRET = VALID_JWT;
    process.env.ENCRYPTION_KEY = SAMPLE_ENCRYPTION;
    assert.equal(await Environment.init("staging"), undefined);
    assert.equal(Environment.encryptionKey, SAMPLE_ENCRYPTION);
  });

  it("accepts the sample secrets in dev", async () => {
    process.env.JWT_SECRET = SAMPLE_JWT;
    process.env.ENCRYPTION_KEY = SAMPLE_ENCRYPTION;
    assert.equal(await Environment.init("dev"), undefined);
    assert.equal(Environment.jwtSecret, SAMPLE_JWT);
    assert.equal(Environment.encryptionKey, SAMPLE_ENCRYPTION);
  });

  it("accepts the sample secrets in docker", async () => {
    process.env.JWT_SECRET = SAMPLE_JWT;
    process.env.ENCRYPTION_KEY = SAMPLE_ENCRYPTION;
    assert.equal(await Environment.init("docker"), undefined);
  });

  it("warns but boots on the docker-compose defaults in docker", async () => {
    const warn = mock.method(console, "warn", () => undefined);
    spies.push(warn);
    process.env.JWT_SECRET = "please-change-this-jwt-secret";
    process.env.ENCRYPTION_KEY = "PleaseChangeThisDockerDefaultKey";
    assert.equal(await Environment.init("docker"), undefined);
    // toHaveBeenCalledWith(expect.stringContaining(...))
    const warnedWith = (s: string) => callArgs(warn).some((args) => args.length === 1 && typeof args[0] === "string" && args[0].includes(s));
    assert.ok(warnedWith("JWT_SECRET"));
    assert.ok(warnedWith("ENCRYPTION_KEY"));
  });

  it("refuses the docker-compose defaults outside docker", async () => {
    process.env.JWT_SECRET = "please-change-this-jwt-secret";
    process.env.ENCRYPTION_KEY = VALID_ENCRYPTION;
    await assert.rejects(Environment.init("railway"), /docker-compose default/);
    process.env.JWT_SECRET = VALID_JWT;
    process.env.ENCRYPTION_KEY = "PleaseChangeThisDockerDefaultKey";
    await assert.rejects(Environment.init("staging"), /docker-compose default/);
  });
});
