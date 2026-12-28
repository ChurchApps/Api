import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { allowAllOrigins } from "../Cors.js";
import { receiveFile, type UploadRequest } from "../FileUpload.js";

const LIMIT = 2 * 1024 * 1024;
let server: http.Server;
let url: string;

before(async () => {
  const app = express();
  app.use(allowAllOrigins);
  app.use("/upload", receiveFile(LIMIT));
  app.post("/upload", (req: UploadRequest, res) => { res.json(req.uploadedFile ? { type: req.uploadedFile.mimetype, bytes: req.uploadedFile.data.toString("hex").slice(0, 20), size: req.uploadedFile.data.length } : {}); });
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
});
after(() => { server.closeAllConnections(); server.close(); });

const form = (data: Uint8Array<ArrayBuffer>, field = "file") => {
  const body = new FormData();
  body.append("key", "ignored");
  body.append(field, new Blob([data], { type: "image/png" }), "ü photo.png");
  return body;
};

describe("allowAllOrigins", () => {
  it("answers a preflight with the headers it asked for", async () => {
    const res = await fetch(url, { method: "OPTIONS", headers: { "Access-Control-Request-Headers": "authorization,x-batch-id" } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("access-control-allow-headers"), "authorization,x-batch-id");
    assert.equal(res.headers.get("access-control-allow-methods"), "GET,HEAD,PUT,PATCH,POST,DELETE");
    assert.equal(res.headers.get("vary"), "Access-Control-Request-Headers");
  });
});

describe("receiveFile", () => {
  it("reads the file unchanged", async () => {
    const res = await fetch(url, { method: "POST", body: form(Uint8Array.from([0, 13, 10, 255, 45, 45])) });
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await res.json(), { type: "image/png", bytes: "000d0aff2d2d", size: 6 });
  });

  it("passes on requests with no file", async () => {
    assert.deepEqual(await (await fetch(url, { method: "POST", body: form(new Uint8Array(3), "other") })).json(), {});
    assert.deepEqual(await (await fetch(url, { method: "POST", body: "x" })).json(), {});
  });

  it("refuses a file over the limit", async () => {
    assert.equal((await fetch(url, { method: "POST", body: form(new Uint8Array(LIMIT + 1)) })).status, 413);
  });

  it("refuses an oversized body that does not declare its length", async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=x", "Transfer-Encoding": "chunked" } }, (res) => { res.resume(); resolve(res.statusCode); req.destroy(); });
      req.on("error", reject);
      for (let i = 0; i < 4; i++) req.write(Buffer.alloc(1024 * 1024));
    });
    assert.equal(status, 413);
  });

  it("answers 400 to a broken form", async () => {
    assert.equal((await fetch(url, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=x" }, body: "nonsense" })).status, 400);
  });
});
