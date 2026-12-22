// Decides which audit detail values are never stored. Names are compared without case or separators, so
// api_key, apiKey and API-KEY are the same field.

export const REDACTED = "[redacted]";

const SENSITIVE_PARTS = new RegExp([
  "password",
  "passwd",
  "passphrase",
  "passcode",
  "secret(?!ar)",
  "token",
  "jwt",
  "credential",
  "nonce",
  "(?:private|api|webhook|access|signing|encryption)key",
  "connectorconfig",
  "authguid",
  "(?:auth|mfa|otp|totp|backup|recovery|verification|device|user|security)codes?$",
  "codeverifier",
  "accountnumber",
  "routingnumber",
  "cardnumber",
  "cvv",
  "cvc"
].join("|"));
// Too short to match inside other names ("pinned", "author").
const SENSITIVE_NAMES = new Set(["pin", "otp", "totp", "auth", "authorization"]);

export function isSensitiveName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_NAMES.has(normalized) || SENSITIVE_PARTS.test(normalized);
}

export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (typeof value === "string") {
    if (value.startsWith("data:") || value.length > 4096) return "[stripped]";
    return value;
  }
  // Dates have no own enumerable keys, so the object walk below would turn them into {} and undo
  // would later write "[object Object]" into datetime columns. Keep them as ISO strings.
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value.toISOString();
  if (Array.isArray(value)) return value.map((v) => sanitizeAuditValue(v, depth + 1));
  if (value && typeof value === "object") {
    // Settings rows name the secret in keyName and hold it in value.
    const { keyName } = value as { keyName?: unknown };
    const secretSetting = typeof keyName === "string" && isSensitiveName(keyName);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveName(k) || (secretSetting && k === "value")) out[k] = REDACTED;
      else out[k] = sanitizeAuditValue(v, depth + 1);
    }
    return out;
  }
  return value;
}
