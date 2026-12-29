import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../../modules/membership/repositories/index.js";

const send = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../../helpers/Environment.js", { exports: { Environment: { supportEmail: "support@example.org" } } });
mock.module("../../helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: send } } });
const { ManyChurchesWatch } = await import("../ManyChurchesWatch.js");

let counts: Map<string, number>;
let admin = false;
const repos = {
  loginAttempt: {
    increment: async (key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); },
    loadCount: async (key: string) => counts.get(key) ?? 0,
    loadKeys: async (prefix: string) => [...counts.keys()].filter((k) => k.startsWith(prefix))
  },
  rolePermission: { isServerAdmin: async () => admin },
  church: { loadByIds: async (ids: string[]) => ids.map((id) => ({ id, name: `Grace <${id}>` })) }
} as unknown as Repos;
const visit = async (from: number, to: number, user = "u1") => {
  for (let i = from; i <= to; i++) await ManyChurchesWatch.record(repos, user, "ann@example.org", "c" + i);
};

describe("ManyChurchesWatch", () => {
  beforeEach(() => {
    counts = new Map();
    admin = false;
    send.mock.resetCalls();
    send.mock.mockImplementation(async () => undefined);
  });

  it("checks a login at a church once a day per process", () => {
    assert.equal(ManyChurchesWatch.isNew("a", "c1", 0), true);
    assert.equal(ManyChurchesWatch.isNew("a", "c1", 1000), false);
    assert.equal(ManyChurchesWatch.isNew("a", "c2", 1000), true);
    assert.equal(ManyChurchesWatch.isNew("a", "c1", 24 * 60 * 60 * 1000), true);
  });

  it("emails once, at the sixth church, naming the churches", async () => {
    await visit(1, 5);
    await visit(1, 5);
    assert.equal(send.mock.callCount(), 0);
    await visit(6, 8);
    assert.equal(send.mock.callCount(), 1);
    const [, to, , , , contents] = send.mock.calls[0].arguments as string[];
    assert.equal(to, "support@example.org");
    assert.match(contents, /ann@example\.org \(user u1\)/);
    assert.match(contents, /Grace &lt;c6&gt; \(c6\)/);
  });

  it("counts each login separately", async () => {
    await visit(1, 4, "u1");
    await visit(5, 8, "u2");
    assert.equal(send.mock.callCount(), 0);
  });

  it("does not alert on a server admin", async () => {
    admin = true;
    await visit(1, 7);
    assert.equal(send.mock.callCount(), 0);
  });

  it("tries again at the next church when the email failed", async () => {
    send.mock.mockImplementation(async () => { throw new Error("mail down"); });
    await assert.rejects(visit(1, 6));
    send.mock.mockImplementation(async () => undefined);
    await visit(7, 7);
    assert.equal(send.mock.callCount(), 2);
  });

  it("sends nothing from a self-hosted install without its own support address", async () => {
    process.env.SELF_HOSTED = "1";
    try {
      await visit(1, 6);
      assert.equal(send.mock.callCount(), 0);
    } finally { delete process.env.SELF_HOSTED; }
  });
});
