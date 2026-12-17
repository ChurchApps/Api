import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const env = { jwtSecret: "test-secret", captchaEnforce: true };
mock.module("../Environment.js", { exports: { Environment: env } });

const { CaptchaPass } = await import("../CaptchaPass.js");

const req = (captchaPass?: string): { body: { captchaPass?: string } } => ({ body: captchaPass === undefined ? {} : { captchaPass } });

beforeEach(() => {
  env.captchaEnforce = true;
  mock.timers.reset();
});

describe("CaptchaPass", () => {
  it("accepts a fresh pass for the same church", () => {
    assert.equal(CaptchaPass.verify(req(CaptchaPass.create("CHU1")), "CHU1"), true);
  });

  it("accepts a pass issued without a church for any church", () => {
    assert.equal(CaptchaPass.verify(req(CaptchaPass.create()), "CHU2"), true);
  });

  it("rejects a missing pass", () => {
    assert.equal(CaptchaPass.verify(req(), "CHU1"), false);
    assert.equal(CaptchaPass.verify(req(""), "CHU1"), false);
  });

  it("rejects a tampered pass", () => {
    const [body, sig] = CaptchaPass.create("CHU1").split(".");
    const forged = Buffer.from(JSON.stringify({ p: "give", c: "CHU1", exp: 9999999999 })).toString("base64url");
    assert.equal(CaptchaPass.verify(req(`${forged}.${sig}`), "CHU1"), false);
    const changed = sig.startsWith("x") ? "y" : "x";
    assert.equal(CaptchaPass.verify(req(`${body}.${changed}${sig.slice(1)}`), "CHU1"), false);
    assert.equal(CaptchaPass.verify(req("garbage"), "CHU1"), false);
  });

  it("rejects a pass for another church", () => {
    assert.equal(CaptchaPass.verify(req(CaptchaPass.create("CHU1")), "CHU2"), false);
  });

  it("rejects an expired pass", () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() - (CaptchaPass.ttlSeconds + 5) * 1000 });
    const old = CaptchaPass.create("CHU1");
    mock.timers.reset();
    assert.equal(CaptchaPass.verify(req(old), "CHU1"), false);
  });

  it("lets everything through while enforcement is off", () => {
    env.captchaEnforce = false;
    assert.equal(CaptchaPass.verify(req(), "CHU1"), true);
  });
});
