import crypto from "crypto";
import https from "https";
import jwt from "jsonwebtoken";

export interface VapidDetails {
  subject: string;
  publicKey: string;
  privateKey: string;
}

interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

interface PushOptions {
  agent: https.Agent;
  TTL: number;
  urgency: "very-low" | "low" | "normal" | "high";
  topic: string;
}

const RECORD_SIZE = 4096;
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

export class WebPushError extends Error {
  constructor(message: string, public statusCode: number, public headers: Record<string, unknown> = {}, public body: string = "") {
    super(message);
  }
}

// Sends Web Push messages: encryption by RFC 8291 (aes128gcm), sender identity by RFC 8292 (VAPID).
export class WebPushSender {
  static validateVapid({ subject, publicKey, privateKey }: VapidDetails): void {
    if (!["https:", "mailto:"].includes(new URL(subject).protocol)) throw new Error("Vapid subject is not an https: or mailto: URL");
    if (Buffer.from(publicKey, "base64url").length !== 65) throw new Error("Vapid public key should be 65 bytes long when decoded");
    if (Buffer.from(privateKey, "base64url").length !== 32) throw new Error("Vapid private key should be 32 bytes long when decoded");
  }

  static encrypt(keys: PushSubscription["keys"], payload: string, salt = crypto.randomBytes(16), serverPrivateKey?: Buffer): Buffer {
    const clientKey = Buffer.from(keys.p256dh, "base64url");
    const auth = Buffer.from(keys.auth, "base64url");
    if (clientKey.length !== 65) throw new Error("The subscription p256dh value should be 65 bytes long");
    if (auth.length < 16) throw new Error("The subscription auth key should be at least 16 bytes long");

    // The 0x02 marks the last (here the only) record.
    const plaintext = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
    // Push services refuse anything that needs a second record, so do not send it.
    if (plaintext.length + 16 > RECORD_SIZE) throw new WebPushError("Push payload is too large", 413);

    const server = crypto.createECDH("prime256v1");
    if (serverPrivateKey) server.setPrivateKey(serverPrivateKey);
    else server.generateKeys();
    const serverKey = server.getPublicKey();

    const hkdf = (secret: Buffer, hkdfSalt: Buffer, info: Buffer | string, length: number) => Buffer.from(crypto.hkdfSync("sha256", secret, hkdfSalt, info, length));
    const secret = hkdf(server.computeSecret(clientKey), auth, Buffer.concat([Buffer.from("WebPush: info\0"), clientKey, serverKey]), 32);
    const key = hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16);
    const nonce = hkdf(secret, salt, "Content-Encoding: nonce\0", 12);
    const cipher = crypto.createCipheriv("aes-128-gcm", key, nonce);

    const recordSize = Buffer.alloc(4);
    recordSize.writeUInt32BE(RECORD_SIZE);
    return Buffer.concat([salt, recordSize, Buffer.from([serverKey.length]), serverKey, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  static vapidHeader(endpoint: string, { subject, publicKey, privateKey }: VapidDetails): string {
    // The public half is worked out from the private key, so a mismatched pair is refused by the push service (403), not here.
    const pair = crypto.createECDH("prime256v1");
    pair.setPrivateKey(Buffer.from(privateKey, "base64url"));
    const point = pair.getPublicKey();
    const jwk = { kty: "EC", crv: "P-256", d: privateKey, x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") };
    const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + VAPID_LIFETIME_SECONDS, sub: subject };
    const token = jwt.sign(claims, crypto.createPrivateKey({ key: jwk, format: "jwk" }), { algorithm: "ES256", noTimestamp: true });
    return `vapid t=${token}, k=${publicKey}`;
  }

  static async send(subscription: PushSubscription, payload: string, vapid: VapidDetails, options: PushOptions): Promise<void> {
    const body = this.encrypt(subscription.keys, payload);
    const headers = {
      TTL: options.TTL,
      "Content-Length": body.length,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: this.vapidHeader(subscription.endpoint, vapid),
      Urgency: options.urgency,
      Topic: options.topic
    };
    await new Promise<void>((resolve, reject) => {
      const request = https.request(subscription.endpoint, { method: "POST", headers, agent: options.agent }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { text += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode >= 200 && response.statusCode <= 299) resolve();
          else reject(new WebPushError("Received unexpected response code", response.statusCode, response.headers, text));
        });
      });
      request.on("error", reject);
      request.end(body);
    });
  }
}
