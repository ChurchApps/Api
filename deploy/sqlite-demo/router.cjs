// Isolated demo gateway only. The signed test client can exercise a single fixture.
const tenant = "LAB00000001";
exports.handler = async (event) => {
  const { authorizer, http } = event.requestContext || {};
  if (!authorizer?.iam?.userArn) return { statusCode: 403 };
  if (event.headers?.["x-lab-church-id"] !== tenant) return { statusCode: 404 };
  if (http?.path !== "/attendance/services" || !["GET", "PUT"].includes(http.method)) return { statusCode: 404 };
  if (event.isBase64Encoded || (event.body?.length ?? 0) > 512) return { statusCode: 400 };

  try {
    const response = await fetch("http://" + process.env.WORKER_IP + ":8080/attendance/services", {
      method: http.method,
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      headers: { "content-type": "application/json", "x-lab-church-id": tenant },
      body: http.method === "PUT" ? event.body : undefined,
    });
    const data = await response.json();
    const boot = response.headers.get("x-lab-boot");
    if (!response.ok || data.churchId !== tenant || data.engine !== "sqlite" || !boot) return { statusCode: 502 };
    return {
      statusCode: 200,
      headers: { "content-type": "application/json", "x-lab-boot": boot },
      body: JSON.stringify(data),
    };
  } catch {
    // A failed SQLite write must never be retried against MySQL.
    return { statusCode: 503 };
  }
};
