import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { McpProtocol } from "../McpProtocol.js";

const tool = {
  name: "echo",
  title: "Echo",
  description: "Repeats text",
  inputSchema: { properties: { text: { type: "string" as const }, mode: { type: "string" as const, enum: ["a", "b"] }, extra: { type: "object" as const } }, required: ["text"] },
  handler: async (args: { text: string }) => {
    if (args.text === "throw") throw new Error("broken");
    return { content: [{ type: "text" as const, text: args.text }] };
  }
};
let server: http.Server;
let url: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.post("/mcp", (req, res) => new McpProtocol({ name: "test", title: "Test", version: "1" }, [tool]).handle(req, res));
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
after(() => { server.closeAllConnections(); server.close(); });

async function post(body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const request = (method: string, params?: object, id: string | number = 1) => ({ jsonrpc: "2.0", id, method, params });
const call = async (args: unknown, name = "echo") => (await post(request("tools/call", { name, arguments: args }))).body.result;

describe("McpProtocol", () => {
  it("agrees on a protocol version, offering its newest for one it does not know", async () => {
    assert.equal((await post(request("initialize", { protocolVersion: "2025-06-18" }))).body.result.protocolVersion, "2025-06-18");
    assert.equal((await post(request("initialize", { protocolVersion: "1999-01-01" }))).body.result.protocolVersion, "2025-11-25");
    assert.equal((await post(request("ping"), { "MCP-Protocol-Version": "1999-01-01" })).status, 400);
  });

  it("lists and calls tools", async () => {
    const { tools } = (await post(request("tools/list"))).body.result;
    assert.equal(tools[0].name, "echo");
    assert.equal(tools[0].inputSchema.type, "object");
    assert.deepEqual(await call({ text: "hi" }), { content: [{ type: "text", text: "hi" }] });
  });

  it("returns bad arguments, unknown tools and tool failures as readable results", async () => {
    for (const [args, name, expected] of [
      [{}, "echo", /received undefined at text/],
      [{ text: 5 }, "echo", /received number at text/],
      [{ text: "x", mode: "c" }, "echo", /expected one of "a"\|"b" at mode/],
      [{ text: "x", extra: [] }, "echo", /received array at extra/],
      [[], "echo", /expected object/],
      [{}, "nope", /Tool nope not found/],
      [{ text: "throw" }, "echo", /broken/]
    ] as [unknown, string, RegExp][]) {
      const result = await call(args, name);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expected);
    }
  });

  it("answers batches, notifications and unknown methods by the JSON-RPC rules", async () => {
    assert.deepEqual((await post([request("ping", undefined, 1), request("ping", undefined, "b")])).body.map((r: { id: unknown }) => r.id), [1, "b"]);
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    assert.equal((await post(request("resources/list"))).body.error.code, -32601);
    assert.equal((await post({ foo: 1 })).status, 400);
  });

  it("refuses clients that do not speak the transport", async () => {
    assert.equal((await post(request("ping"), { Accept: "application/json" })).status, 406);
    assert.equal((await post(request("ping"), { "Content-Type": "text/plain" })).status, 415);
  });
});
