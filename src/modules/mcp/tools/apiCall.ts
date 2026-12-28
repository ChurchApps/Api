import type { ToolInputSchema } from "../McpProtocol.js";
import { dispatch } from "../internalDispatch.js";
import { forwardToLessons, isLessonsPath, McpPrincipal } from "../lessonsProxy.js";

// Blocked: provider webhooks need raw signed bodies; OAuth manages client credentials; credential endpoints are never needed by an already-authenticated session.
const BLOCKLIST: RegExp[] = [
  /^\/giving\/donate\/webhook\//i,
  /^\/membership\/oauth\/clients/i,
  /^\/membership\/users\/(login|loginWithCode|requestLoginCode|verifyCredentials|forgot|verifyCode|register|checkEmail|setPasswordGuid|mfa)\b/i,
  /^\/mcp\b/i
];

export const apiCallSchema: ToolInputSchema = {
  properties: {
    method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE", "PATCH"], description: "HTTP verb." },
    path: { type: "string", description: "Path including any module prefix, e.g. '/membership/people', '/membership/people/abc123', or '/lessons/classrooms' for FreePlay." },
    query: { description: "Optional query-string parameters as a flat object.", type: "object", propertyNames: { type: "string" }, additionalProperties: {} },
    body: { description: "Optional JSON request body. For most POST endpoints this is an array of model objects." }
  },
  required: ["method", "path"]
};

export function makeApiCallHandler(getAuthorization: () => string | undefined, getClientIp: () => string = () => "", getPrincipal: () => McpPrincipal | undefined = () => undefined) {
  return async (args: { method: string; path: string; query?: Record<string, unknown>; body?: unknown }) => {
    // Resolve "..", "\\" and the like first, so the blocklist sees the path that is dispatched.
    const url = new URL("http://internal/" + args.path.replace(/^[/\\]+/, ""));
    const path = url.pathname + url.search;
    if (BLOCKLIST.some((re) => re.test(path))) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: `Path ${path} is not exposed via MCP (webhook/admin/operator-only endpoint).` }]
      };
    }

    const auth = getAuthorization();
    if (!auth) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: "Missing Authorization header on the MCP session." }]
      };
    }

    if (isLessonsPath(path)) return callLessons(args, path, getPrincipal());

    try {
      const result = await dispatch({
        method: args.method,
        path,
        query: args.query,
        body: args.body,
        authorization: auth,
        clientIp: getClientIp()
      });
      const text = JSON.stringify(
        {
          status: result.status,
          truncated: result.truncated || undefined,
          body: result.body
        },
        null,
        2
      );
      return {
        isError: result.status >= 400,
        content: [{ type: "text" as const, text }]
      };
    } catch (err) {
      console.error("MCP api_call dispatch failed:", err);
      const timedOut = /timed out/i.test((err as Error | undefined)?.message || "");
      return {
        isError: true,
        content: [{ type: "text" as const, text: timedOut ? "Internal dispatch timed out." : "Internal dispatch failed." }]
      };
    }
  };
}

async function callLessons(args: { method: string; query?: Record<string, unknown>; body?: unknown }, path: string, principal: McpPrincipal | undefined) {
  if (!principal?.id || !principal?.churchId) {
    return { isError: true, content: [{ type: "text" as const, text: "This MCP session has no signed-in user to forward to FreePlay." }] };
  }
  try {
    const result = await forwardToLessons({ method: args.method, path, query: args.query, body: args.body, principal });
    const text = JSON.stringify({ status: result.status, truncated: result.truncated || undefined, body: result.body }, null, 2);
    return { isError: result.status >= 400, content: [{ type: "text" as const, text }] };
  } catch (err) {
    console.error("MCP api_call lessons forward failed:", err);
    const e = err as Error | undefined;
    const timedOut = e?.name === "TimeoutError" || /timed? ?out/i.test(e?.message || "");
    return { isError: true, content: [{ type: "text" as const, text: timedOut ? "FreePlay request timed out." : "FreePlay request failed." }] };
  }
}
