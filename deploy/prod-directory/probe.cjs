const { createHmac, createHash, randomUUID } = require("node:crypto");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
const assert = require("node:assert/strict");

exports.handler = async (event) => {
  let phase = "authorize";
  const samples = [];
  try {
    assert(typeof event === "string" && Date.now() < Number(process.env.EXPIRES));
    assert.equal(createHash("sha256").update(event).digest("hex"), process.env.CHALLENGE);
    const { auth } = JSON.parse(event);
    const client = new LambdaClient({ region: "us-east-2", maxAttempts: 1 });
    const request = async (input) => {
      const body = JSON.stringify({ input, until: Date.now() + 25000 });
      const mac = createHmac("sha256", auth).update(body).digest("hex");
      const reply = await client.send(
        new InvokeCommand({ FunctionName: "api-Prod-directory", Payload: Buffer.from(JSON.stringify({ body, mac })) }),
      );
      if (reply.FunctionError) throw Object.assign(new Error(), { code: "RELAY_ERROR" });
      const result = JSON.parse(Buffer.from(reply.Payload).toString("utf8"));
      if (!result.ok) throw Object.assign(new Error(), { code: "WORKER_ERROR" });
      return result;
    };
    const query = async (sql, args = [], session) => request({ op: "query", module: "membership", sql, args, session });
    phase = "health";
    const health = await request({ op: "health" });
    assert(health.live === false && !health.active);
    phase = "read";
    const [{ id, subDomain }] = (
      await query("select id,subDomain from churches where archivedDate is null and subDomain<>'' order by id limit 1")
    ).rows;
    const [{ id: userId, email }] = (
      await query("select id,email from users where email like '%@%' order by id limit 1")
    ).rows;
    assert(id && userId);
    phase = "lock";
    const session = randomUUID();
    await request({ op: "begin", session, module: "doing" });
    try {
      const write = await request({
        op: "query",
        session,
        module: "doing",
        sql: "insert into assignmentLocks (lockKey,owner,expiresAt) values(?,?,unixepoch()+120)",
        args: [session, session],
      });
      assert.equal(write.changes, 1);
    } finally {
      await request({ op: "rollback", session, module: "doing" });
    }
    assert.equal((await query("select count(*) as n from assignmentLocks where lockKey=?", [session])).rows[0].n, 0);
    for (const concurrency of [4, 16, 48]) {
      phase = "burst-" + concurrency;
      const ms = [];
      await Promise.all(
        Array.from({ length: concurrency }, async (_, i) => {
          for (let j = 0; j < 6; j++) {
            const start = Date.now(),
              type = (i + j) % 3;
            const data =
              type === 0
                ? await query("select id from users where email=?", [email])
                : type === 1
                  ? await query("select id from churches where subDomain=? and archivedDate is null", [subDomain])
                  : await query("select churchId as id from demoChurchStorage where churchId collate nocase=?", [id]);
            assert.equal(data.rows.length, 1);
            assert.equal(data.rows[0].id, type === 0 ? userId : id);
            ms.push(Date.now() - start);
          }
        }),
      );
      ms.sort((a, b) => a - b);
      samples.push({ concurrency, reads: ms.length, p95: ms[Math.ceil(ms.length * 0.95) - 1], max: ms.at(-1) });
    }
    return { ok: true, samples };
  } catch (e) {
    const code = ["ERR_ASSERTION", "RELAY_ERROR", "WORKER_ERROR", "ECONNRESET", "ETIMEDOUT"].includes(e.code)
      ? e.code
      : ["TooManyRequestsException", "ServiceException", "TimeoutError", "AccessDeniedException"].includes(e.name)
        ? e.name
        : "FAILED";
    return { phase, code, samples, http: e.$metadata?.httpStatusCode };
  }
};
