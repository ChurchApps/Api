// IAM invocation only. No function URL, API Gateway route or caller-controlled host.
exports.handler = async (event) => {
  const response = await fetch("http://" + process.env.WORKER_IP + ":8080/v1", {
    method: "POST",
    body: JSON.stringify(event),
    headers: { "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw Error("SQLite worker unavailable");
  return response.json();
};
