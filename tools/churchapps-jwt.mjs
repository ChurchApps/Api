#!/usr/bin/env node
// Standalone Node 20+ CLI. Only the public OAuth client ID persists across runs.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const api = "https://api.churchapps.org/membership/oauth";
const host = "127.0.0.1";
const port = 53682;
const redirect = `http://${host}:${port}/callback`;
const usage = `Usage: churchapps-jwt [--no-browser] (people:read [groups:read ...] | --full-access)
Pass one or more ChurchApps OAuth scopes, or --full-access for all your church permissions.
Capture stdout in your tool. The JWT is a secret.`;

async function post(path, body) {
  const response = await fetch(api + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`OAuth ${path} failed (HTTP ${response.status}).`);
  return response.json();
}

async function clientId() {
  const dir = join(homedir(), ".churchapps");
  const file = join(dir, "cli-client-id");
  try {
    const saved = (await readFile(file, "utf8")).trim();
    if (saved) return saved;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const result = await post("/register", { client_name: "ChurchApps CLI", redirect_uris: [redirect] });
  if (!result.client_id) throw new Error("Missing OAuth client ID.");
  await writeFile(file, result.client_id, { mode: 0o600 });
  return result.client_id;
}

function openBrowser(url) {
  const command = { darwin: "open", win32: "rundll32.exe" }[process.platform] || "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => console.error("Open the link above manually."));
  child.unref();
}

function waitForCode(server, state) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Login timed out.")), 300000);
    server.on("request", (req, res) => {
      const params = new URLSearchParams(req.url.slice("/callback?".length));
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      if (!req.url.startsWith("/callback?") || req.method !== "GET" || req.headers.host !== `${host}:${port}` ||
          params.get("state") !== state ||
          !(params.get("code") || params.get("error"))) {
        res.writeHead(400).end("Invalid login callback.");
        return;
      }
      clearTimeout(timer);
      if (params.has("error")) {
        res.end("Login declined. You can close this tab.");
        reject(new Error("Login declined."));
      } else {
        res.end("Authorization received. Return to your terminal.");
        resolve(params.get("code"));
      }
    });
  });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean" }, "no-browser": { type: "boolean" }, "full-access": { type: "boolean" } }
  });
  if (values.help) return console.log(usage);
  const fullAccess = Boolean(values["full-access"]);
  if (fullAccess === (positionals.length > 0)) throw new Error(usage);
  if (positionals.some(s => !/^(?:[a-z]+:(read|write)|plans)$/.test(s))) throw new Error(usage);

  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const server = createServer();
  server.listen(port, host);
  await once(server, "listening");
  try {
    const client_id = await clientId();
    const params = new URLSearchParams({
      client_id, redirect_uri: redirect, response_type: "code", scope: positionals.join(" "), state,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url")
    });
    const url = "https://admin.b1.church/oauth?" + params;
    const pending = waitForCode(server, state);
    console.error("Approve ChurchApps CLI for the intended church on this computer:\n" + url);
    if (!values["no-browser"]) openBrowser(url);
    const code = await pending;
    const token = await post("/token", {
      grant_type: "authorization_code", client_id, redirect_uri: redirect, code, code_verifier: verifier
    });
    if (!token.access_token) throw new Error("Missing OAuth access token.");
    console.log(token.access_token);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
