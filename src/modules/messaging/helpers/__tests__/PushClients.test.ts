import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import { gunzipSync } from "node:zlib";
import jwt from "jsonwebtoken";
import { ExpoPushClient } from "../ExpoPushClient.js";
import { WebPushError, WebPushSender } from "../WebPushSender.js";

const bytes = (value: string) => Buffer.from(value, "base64url");

describe("WebPushSender", () => {
  const keys = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };

  it("matches the worked example in RFC 8291", () => {
    const message = WebPushSender.encrypt(keys, "When I grow up, I want to be a watermelon", bytes("DGv6ra1nlYgDCS1FRnbzlw"), bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
    assert.equal(message.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
  });

  it("uses a new key and salt for each message", () => {
    assert.notDeepEqual(WebPushSender.encrypt(keys, "x").subarray(0, 86), WebPushSender.encrypt(keys, "x").subarray(0, 86));
  });

  it("refuses bad keys and oversized messages", () => {
    assert.throws(() => WebPushSender.encrypt({ ...keys, p256dh: "abc" }, "x"));
    assert.throws(() => WebPushSender.encrypt({ ...keys, auth: "abc" }, "x"));
    assert.throws(() => WebPushSender.encrypt(keys, "x".repeat(5000)), (e: WebPushError) => e.statusCode === 413);
  });

  it("signs a VAPID token the public key verifies", () => {
    const pair = crypto.createECDH("prime256v1");
    pair.generateKeys();
    const point = pair.getPublicKey();
    const vapid = { subject: "mailto:a@example.com", publicKey: point.toString("base64url"), privateKey: pair.getPrivateKey().toString("base64url").padStart(43, "A") };
    WebPushSender.validateVapid(vapid);
    const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(WebPushSender.vapidHeader("https://push.example.com:8443/send/abc", vapid));
    assert.equal(key, vapid.publicKey);
    const publicKey = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") }, format: "jwk" });
    const claims = jwt.verify(token, publicKey, { algorithms: ["ES256"], audience: "https://push.example.com:8443" }) as jwt.JwtPayload;
    assert.equal(claims.sub, vapid.subject);
    assert.ok(claims.exp - Date.now() / 1000 <= 24 * 60 * 60);
  });
});

describe("ExpoPushClient", () => {
  afterEach(() => mock.restoreAll());
  const ok = (init: RequestInit) => {
    const compressed = (init.headers as Record<string, string>)["Content-Encoding"] === "gzip";
    const messages = JSON.parse(compressed ? gunzipSync(init.body as Uint8Array).toString() : init.body as string) as { to: string }[];
    return Response.json({ data: messages.map((m) => ({ status: "ok", id: m.to })) });
  };

  it("returns one ticket per message, compressing large batches", async () => {
    mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => ok(init));
    for (const count of [1, 100]) {
      const tickets = await ExpoPushClient.send(Array.from({ length: count }, (_, i) => ({ to: `ExponentPushToken[${i}]` })));
      assert.equal(tickets.length, count);
      assert.deepEqual(tickets[0], { status: "ok", id: "ExponentPushToken[0]" });
    }
  });

  it("sends at most six requests at a time, and frees the slot of one that fails", async () => {
    let active = 0;
    let most = 0;
    let sent = 0;
    mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      most = Math.max(most, ++active);
      const fails = ++sent % 5 === 0;
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return fails ? new Response("no", { status: 500 }) : ok(init);
    });
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => ExpoPushClient.send([{ to: "ExponentPushToken[a]" }])));
    assert.equal(most, 6);
    assert.equal(results.filter((r) => r.status === "rejected").length, 6);
  });

  it("tries again when Expo is rate limiting", async () => {
    mock.method(globalThis, "setTimeout", (fn: () => void) => { queueMicrotask(fn); return 0; });
    let calls = 0;
    mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => (++calls < 3 ? new Response("", { status: 429 }) : ok(init)));
    assert.equal((await ExpoPushClient.send([{ to: "ExponentPushToken[a]" }])).length, 1);
    assert.equal(calls, 3);
  });
});
