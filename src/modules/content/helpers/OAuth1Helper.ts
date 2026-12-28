import crypto from "crypto";

interface KeyPair { key: string; secret: string }

// OAuth 1.0a request signing (RFC 5849) with HMAC-SHA1.
export class OAuth1Helper {
  static percentEncode(value: string): string {
    return encodeURIComponent(value).replace(/[!*'()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  }

  // "data" holds oauth_* extras such as oauth_callback; they are signed and sent in the header.
  static authorizationHeader(
    request: { url: string; method: string; data?: Record<string, string> },
    consumer: KeyPair,
    token?: KeyPair,
    nonce = crypto.randomBytes(16).toString("hex"),
    timestamp = Math.floor(Date.now() / 1000)
  ): string {
    const encode = this.percentEncode;
    const oauth: Record<string, string> = {
      oauth_consumer_key: consumer.key,
      oauth_nonce: nonce,
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: String(timestamp),
      oauth_version: "1.0",
      ...(token?.key !== undefined ? { oauth_token: token.key } : {}),
      ...request.data
    };

    const [baseUrl, query = ""] = request.url.split("?");
    const pairs = Object.entries(oauth);
    for (const part of query.split("&").filter(Boolean)) {
      const [name, value = ""] = part.split("=");
      pairs.push([decodeURIComponent(name), decodeURIComponent(value)]);
    }
    const parameters = pairs.map(([name, value]) => [encode(name), encode(value)]).sort(this.byNameThenValue).map((pair) => pair.join("=")).join("&");
    const base = [request.method.toUpperCase(), encode(baseUrl), encode(parameters)].join("&");
    const signingKey = `${encode(consumer.secret)}&${encode(token?.secret || "")}`;
    const signature = crypto.createHmac("sha1", signingKey).update(base).digest("base64");

    const header = Object.entries({ ...oauth, oauth_signature: signature }).sort(this.byNameThenValue);
    return "OAuth " + header.map(([name, value]) => `${encode(name)}="${encode(value)}"`).join(", ");
  }

  private static byNameThenValue([aName, aValue]: string[], [bName, bValue]: string[]): number {
    if (aName !== bName) return aName < bName ? -1 : 1;
    return aValue < bValue ? -1 : aValue > bValue ? 1 : 0;
  }
}
