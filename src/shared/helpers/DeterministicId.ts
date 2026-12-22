import crypto from "crypto";

const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// The same parts always give the same 11-character id, so the primary key rejects a second insert of the same thing.
export function deterministicId(...parts: (string | number)[]): string {
  let n = BigInt("0x" + crypto.createHash("sha256").update(JSON.stringify(parts.map(String))).digest("hex"));
  let id = "";
  while (id.length < 11) {
    id += CHARS[Number(n % 62n)];
    n /= 62n;
  }
  return id;
}
