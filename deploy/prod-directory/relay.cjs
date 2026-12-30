// The runner includes the same mTLS transport as demo, without its handler.
const { createHmac, timingSafeEqual } = require("node:crypto");
// Name the failure without logging SQL, credentials or response bodies.
function reason(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(error?.code)) return error.code;
  if (error?.message === "Worker response failed" || error?.message === "Oversized response") return error.message;
  return error?.name === "SyntaxError" ? "invalid JSON" : "rejected request";
}
exports.handler = async ({ body, mac }) => {
  try {
    if (typeof body !== "string" || Buffer.byteLength(body) > 5000000 || !/^[a-f0-9]{64}$/.test(mac)) throw Error();
    const expected = createHmac("sha256", process.env.AUTH).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(mac, "hex"))) return { ok: false, code: "DIRECTORY_REJECTED" };
    const { input, until } = JSON.parse(body);
    if (!Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + 30000) throw Error();
    const address = process.env.WORKER_IP;
    if (!isIPv4(address) || !address.startsWith("10.95.0.") || Number(address.split(".")[3]) < 132) throw Error();
    const credentials = JSON.parse(process.env.WORKER_TLS);
    return JSON.parse(await post(address, JSON.stringify(input), credentials));
  } catch (error) {
    console.error("Directory relay failure: " + reason(error));
    throw Error("Production directory unavailable");
  }
};
