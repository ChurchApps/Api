import "reflect-metadata";
import { EnvironmentBase } from "@churchapps/apihelper";
import express from "express";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { scoped } from "./providers.js";
import type { Layout } from "./bundle.js";
import { Environment } from "../../src/shared/helpers/Environment.js";
import { WebhookDispatcher } from "../../src/shared/webhooks/index.js";

// Only used by the local demo kiosk rehearsal. No cloud configuration, delivery or timers.
export async function kiosk(layout: Layout, church: string, path: string, root: string) {
  const { chromium } = createRequire(join(root, "package.json"))("playwright");
  const before = visitIds(path);
  Object.assign(Environment, {
    currentEnvironment: "test",
    jwtSecret: randomBytes(40).toString("hex"),
    jwtExpiration: "1h",
    fileStore: "disk",
    membershipApi: "http://127.0.0.1",
    socketPort: 0,
  });
  EnvironmentBase.jwtSecret = Environment.jwtSecret;
  const { createApp } = await import("../../src/app.js");
  WebhookDispatcher.emit = async () => {};
  await scoped(
    layout,
    church,
    path,
    async () => {
      const app = express();
      const api = await createApp();
      app.use(express.static(join(root, "dist")));
      app.use((req, res, next) => {
        if (!/^\/(membership|attendance)\//.test(req.path)) {
          res.sendStatus(404);
          return;
        }
        res.on("finish", () => console.log(req.method, req.path, res.statusCode));
        next();
      });
      app.use(api);
      const server = app.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const addr = server.address();
        assert(addr && typeof addr !== "string");
        const origin = "http://127.0.0.1:" + addr.port;
        const browser = await chromium.launch({ headless: true });
        try {
          const { DEMO_EMAIL, DEMO_PASSWORD, tapDigits, confirmDuplicateIfPresent } = await import(
            join(root, "tests/helpers/kiosk.ts")
          );
          const kioskPage = await browser.newPage({
            baseURL: origin,
            viewport: { width: 800, height: 1280 },
            serviceWorkers: "block",
          });
          kioskPage.setDefaultTimeout(12000);
          kioskPage.on("pageerror", (e: Error) => console.log("browser error", e.message.slice(0, 120)));
          await kioskPage.route("**/*", (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin === origin) return route.continue();
            // Block all remote requests, including optional avatars and analytics.
            return route.abort();
          });
          await kioskPage.goto("/");
          await kioskPage.getByPlaceholder("Email").fill(DEMO_EMAIL);
          await kioskPage.getByPlaceholder("Password").fill(DEMO_PASSWORD);
          await kioskPage.getByRole("button", { name: "Login" }).click();
          const services = kioskPage.waitForResponse((r: any) => r.url() === origin + "/attendance/services");
          await kioskPage.getByRole("button", { name: /Grace Community Church/i }).click();
          // Local imports may have duplicate names. Choose the canonical demo service by ID in display order.
          const rows = (await (await services).json()).filter((s: any) => s.name === "Sunday Morning Service");
          const index = rows.findIndex((s: any) => s.id === "SER00000001");
          assert(index >= 0);
          await kioskPage
            .getByRole("button", { name: /Sunday Morning Service/i })
            .nth(index)
            .click();
          await tapDigits(kioskPage, "0101");
          const click = (name: RegExp) => kioskPage.getByRole("button", { name }).first().click();
          await click(/^Search$/);
          await click(/John Smith/);
          await kioskPage.getByText("Who's checking in?").waitFor();
          await click(/John Smith/);
          await click(/Select Group/);
          await click(/Children/);
          await click(/Preschool/);
          const response = kioskPage.waitForResponse(
            (r: any) =>
              r.request().method() === "POST" &&
              new URL(r.url()).pathname === "/attendance/visits/checkin" &&
              r.status() !== 409,
          );
          await click(/Check In/);
          await confirmDuplicateIfPresent(kioskPage);
          const saved = await response;
          assert.equal(saved.status(), 200, "Check-in did not return a success response");
          assert((await saved.json()).securityCode, "Check-in response did not include a pickup code");
          await kioskPage.getByText("You're all set!").waitFor();
          assert(
            [...visitIds(path)].some((id) => !before.has(id)),
            "No new SQLite visit for John",
          );
          console.log(
            "PASS: B1Checkin Chromium login, kiosk setup, family lookup, group selection and SQLite check-in",
          );
        } finally {
          await browser.close();
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
    true,
  );
}

function visitIds(path: string) {
  const file = new DatabaseSync(path, { readOnly: true });
  try {
    return new Set(
      file
        .prepare(
          "SELECT v.id FROM visits v JOIN visitSessions vs ON v.id=vs.visitId JOIN sessions s ON vs.sessionId=s.id WHERE v.personId='PER00000001'",
        )
        .all()
        .map((v) => v.id),
    );
  } finally {
    file.close();
  }
}
