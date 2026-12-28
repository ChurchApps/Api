import express from "express";

// Lets any site call the API: every response allows any origin, and a preflight is answered here with the headers it asked for.
export function allowAllOrigins(req: express.Request, res: express.Response, next: express.NextFunction): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method !== "OPTIONS") return next();

  res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE");
  res.vary("Access-Control-Request-Headers");
  const requested = req.headers["access-control-request-headers"];
  if (requested) res.setHeader("Access-Control-Allow-Headers", requested);
  // Safari waits for a body on a 204 without this.
  res.setHeader("Content-Length", "0");
  res.statusCode = 204;
  res.end();
}
