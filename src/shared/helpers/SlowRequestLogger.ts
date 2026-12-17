import { createHash } from "node:crypto";
import express from "express";

const DEFAULT_SLOW_MS = 1000;

export const slowRequestThreshold = () => {
  const ms = parseInt(process.env.SLOW_REQUEST_MS || "", 10);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_SLOW_MS;
};

// Route pattern only (e.g. /membership/people/:id) - never the concrete URL, query, user or church.
export const routePattern = (req: express.Request) => {
  const path = req.route?.path;
  if (!path) return "<unmatched>";
  return (req.baseUrl || "") + String(path);
};

// Logs one `SLOW <METHOD> <route pattern> <status> <ms>ms` line when a request runs past SLOW_REQUEST_MS.
export const slowRequestLogger = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const start = process.hrtime.bigint();
  // A Lambda timeout never reaches finish. Use only the registered Express
  // template, never baseUrl, params or the requested URL. The inventory of
  // controller decorators lets the health report resolve this opaque tag.
  const pending = setTimeout(() => {
    const path = req.route?.path;
    const tag = typeof path === "string"
      ? createHash("sha256").update(req.method + " " + path).digest("hex").slice(0, 16)
      : "unmatched";
    console.warn("SLOW_PENDING " + tag);
  }, 15000);
  pending.unref();
  const cancel = () => clearTimeout(pending);
  res.once("close", cancel);
  res.once("finish", () => {
    cancel();
    const ms = Math.round(Number(process.hrtime.bigint() - start) / 1e6);
    const route = routePattern(req);
    const login = req.method === "POST" && ["/membership/users/login", "/users/login", "/login"].includes(route);
    const timed = login || (req.method === "GET" && route === "/membership/domains/hostmap");
    if (!timed && ms < slowRequestThreshold()) return;
    console.log(`${timed ? "TIMING" : "SLOW"} ${req.method} ${route} ${res.statusCode} ${ms}ms`);
  });
  next();
};
