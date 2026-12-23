interface GatewayFailure {
  type?: string;
  code?: string;
  statusCode?: number;
  isAxiosError?: boolean;
  response?: { status?: number };
}

const UNCLEAR_STRIPE_ERRORS = ["StripeConnectionError", "StripeAPIError", "StripeIdempotencyError"];
const NETWORK_CODES = ["ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED"];

// True when a gateway call failed in a way that does not say whether money moved: no answer, a server error, or an
// idempotency key that was already used for another version of the same payment. A decline is a clear answer.
export function paymentOutcomeUnknown(error: unknown): boolean {
  const e = (error || {}) as GatewayFailure;
  if (e.code === "idempotency_key_in_use") return true;
  if (e.type?.startsWith("Stripe")) return UNCLEAR_STRIPE_ERRORS.includes(e.type);
  const status = e.response?.status ?? e.statusCode;
  if (status) return status >= 500;
  return !!e.isAxiosError || NETWORK_CODES.includes(e.code || "");
}
