import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/index.js";

const HTTP_PORT = 8084;
const SOCKET_PORT = 8087;

const environment = { port: HTTP_PORT, websocketPort: SOCKET_PORT, websocketUrl: "", deliveryProvider: "local" };
const webSocketServer = mock.fn(function (_options: { port?: number }) { return { on: () => {} }; });

mock.module("ws", { exports: { WebSocketServer: webSocketServer } });
mock.module("../DeliveryHelper.js", { exports: { DeliveryHelper: { sendAttendance: async () => {} } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: environment } });

const { SocketHelper } = await import("../SocketHelper.js");

const repos = {} as Repos;
const ENV_KEYS = ["SELF_HOSTED", "RAILWAY_ENVIRONMENT", "SOCKET_URL"] as const;

// A self-host whose socket URL names its own port needs a listener there; every other hosted setup shares the HTTP port.
describe("SocketHelper.init on a hosted server", () => {
  const savedEnv: Record<string, string | undefined> = {};

  const resetSocketHelper = () => {
    const state = SocketHelper as unknown as { heartbeatInterval: NodeJS.Timeout | null; wss: unknown };
    if (state.heartbeatInterval) clearInterval(state.heartbeatInterval);
    state.heartbeatInterval = null;
    state.wss = null;
  };

  const openedPorts = () => webSocketServer.mock.calls.map((call) => call.arguments[0].port);

  beforeEach(() => {
    ENV_KEYS.forEach((key) => { savedEnv[key] = process.env[key]; delete process.env[key]; });
    process.env.SELF_HOSTED = "true";
    Object.assign(environment, { port: HTTP_PORT, websocketPort: SOCKET_PORT, websocketUrl: "", deliveryProvider: "local" });
    webSocketServer.mock.resetCalls();
    resetSocketHelper();
  });

  afterEach(() => {
    resetSocketHelper();
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
  });

  it("opens one server on the port named by SOCKET_URL", () => {
    process.env.SOCKET_URL = "ws://church.example.com:9001";
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), [9001]);
  });

  it("falls back to the configured websocket port when SOCKET_URL is not set", () => {
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), [SOCKET_PORT]);
  });

  it("does not open a second server when init runs again", () => {
    SocketHelper.init(repos);
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), [SOCKET_PORT]);
  });

  it("opens nothing on Railway", () => {
    process.env.RAILWAY_ENVIRONMENT = "production";
    process.env.SOCKET_URL = "ws://church.example.com:9001";
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), []);
  });

  it("opens nothing when no socket port is configured", () => {
    environment.websocketPort = 0;
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), []);
  });

  it("opens nothing when the socket port is the HTTP port", () => {
    process.env.SOCKET_URL = `ws://localhost:${HTTP_PORT}`;
    SocketHelper.init(repos);
    delete process.env.SOCKET_URL;
    environment.websocketPort = HTTP_PORT;
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), []);
  });

  for (const url of ["ws://church.example.com", "wss://church.example.com", "wss://church.example.com:80", "ws://church.example.com:443"]) {
    it(`opens nothing for ${url}, which resolves to port 80 or 443`, () => {
      process.env.SOCKET_URL = url;
      SocketHelper.init(repos);
      assert.deepEqual(openedPorts(), []);
    });
  }

  for (const port of [80, 443]) {
    it(`opens nothing when the configured websocket port is ${port}`, () => {
      environment.websocketPort = port;
      SocketHelper.init(repos);
      assert.deepEqual(openedPorts(), []);
    });
  }

  it("opens nothing when messages are not delivered locally", () => {
    process.env.SOCKET_URL = "ws://church.example.com:9001";
    environment.deliveryProvider = "aws";
    SocketHelper.init(repos);
    assert.deepEqual(openedPorts(), []);
  });
});
