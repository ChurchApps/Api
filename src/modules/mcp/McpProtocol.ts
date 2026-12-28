// The part of the Model Context Protocol this server needs: stateless Streamable HTTP with JSON replies, serving tools only.
// https://modelcontextprotocol.io/specification/2025-11-25/basic/transports

import express from "express";

const LATEST_VERSION = "2025-11-25";
const SUPPORTED_VERSIONS = [LATEST_VERSION, "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

const PARSE_ERROR = -32700;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const BAD_REQUEST = -32000;

interface JsonSchemaProperty {
  type?: "string" | "object";
  enum?: string[];
  description?: string;
  propertyNames?: { type: string };
  additionalProperties?: Record<string, never>;
}

export interface ToolInputSchema {
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface ToolResult {
  isError?: boolean;
  content: { type: "text"; text: string }[];
}

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations?: Record<string, boolean>;
  handler(args: Record<string, unknown>): Promise<ToolResult>;
}

export interface McpServerInfo {
  name: string;
  title: string;
  version: string;
  websiteUrl?: string;
  icons?: { src: string; mimeType: string; sizes: string[] }[];
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

type JsonRpcReply = { jsonrpc: "2.0"; id: string | number } & ({ result: unknown } | { error: { code: number; message: string } });

class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class McpProtocol {
  constructor(private info: McpServerInfo, private tools: McpTool[]) {}

  async handle(req: express.Request, res: express.Response): Promise<void> {
    const accept = req.headers.accept || "";
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      return McpProtocol.reject(res, 406, BAD_REQUEST, "Not Acceptable: Client must accept both application/json and text/event-stream");
    }
    if (!(req.headers["content-type"] || "").includes("application/json")) {
      return McpProtocol.reject(res, 415, BAD_REQUEST, "Unsupported Media Type: Content-Type must be application/json");
    }

    const isBatch = Array.isArray(req.body);
    const messages: unknown[] = isBatch ? req.body : [req.body];
    if (!messages.every(McpProtocol.isMessage)) return McpProtocol.reject(res, 400, PARSE_ERROR, "Parse error: Invalid JSON-RPC message");

    // An initialize request settles the version in its body, so the header only counts on the others.
    const version = req.headers["mcp-protocol-version"];
    if (version && !messages.some((m) => m.method === "initialize") && !SUPPORTED_VERSIONS.includes(String(version))) {
      return McpProtocol.reject(res, 400, BAD_REQUEST, `Bad Request: Unsupported protocol version: ${version} (supported versions: ${SUPPORTED_VERSIONS.join(", ")})`);
    }

    // Notifications and replies get no answer.
    const requests = messages.filter((m) => m.method !== undefined && m.id !== undefined);
    if (requests.length === 0) {
      res.status(202).end();
      return;
    }
    const replies = await Promise.all(requests.map((m) => this.reply(m)));
    McpProtocol.send(res, 200, isBatch && replies.length > 1 ? replies : replies[0]);
  }

  private async reply(message: JsonRpcMessage): Promise<JsonRpcReply> {
    try {
      return { result: await this.dispatch(message.method, message.params || {}), jsonrpc: "2.0", id: message.id };
    } catch (err) {
      if (!(err instanceof RpcError)) console.error("MCP request failed:", err);
      const error = err instanceof RpcError ? { code: err.code, message: err.message } : { code: INTERNAL_ERROR, message: "Internal error" };
      return { jsonrpc: "2.0", id: message.id, error };
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize": {
        if (typeof params.protocolVersion !== "string") throw new RpcError(INVALID_PARAMS, "protocolVersion is required");
        const protocolVersion = SUPPORTED_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LATEST_VERSION;
        return { protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: this.info };
      }
      case "ping": return {};
      case "tools/list": return { tools: this.tools.map((t) => McpProtocol.describe(t)) };
      case "tools/call": return await this.callTool(params);
      default: throw new RpcError(METHOD_NOT_FOUND, "Method not found");
    }
  }

  // A bad tool call is a result the model can read and correct, not a protocol error.
  private async callTool(params: Record<string, unknown>): Promise<ToolResult> {
    if (typeof params.name !== "string") throw new RpcError(INVALID_PARAMS, "Tool name is required");
    const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
    const tool = this.tools.find((t) => t.name === params.name);
    if (!tool) return failed(`MCP error ${INVALID_PARAMS}: Tool ${params.name} not found`);

    const args = params.arguments ?? {};
    const problems = McpProtocol.validate(tool.inputSchema, args);
    if (problems.length > 0) return failed(`MCP error ${INVALID_PARAMS}: Input validation error: Invalid arguments for tool ${tool.name}: ${problems.join("\n")}`);
    try {
      return await tool.handler(args as Record<string, unknown>);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  }

  static validate(schema: ToolInputSchema, args: unknown): string[] {
    if (!isRecord(args)) return ["Invalid input: expected object"];
    const problems: string[] = [];
    for (const [name, property] of Object.entries(schema.properties)) {
      const value = Object.hasOwn(args, name) ? args[name] : undefined;
      if (value === undefined) {
        if (schema.required?.includes(name)) problems.push(`Invalid input: expected ${property.type}, received undefined at ${name}`);
      } else if (property.enum && !property.enum.includes(value as string)) {
        problems.push(`Invalid option: expected one of ${property.enum.map((o) => `"${o}"`).join("|")} at ${name}`);
      } else if ((property.type === "string" && typeof value !== "string") || (property.type === "object" && !isRecord(value))) {
        problems.push(`Invalid input: expected ${property.type}, received ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value} at ${name}`);
      }
    }
    return problems;
  }

  private static describe({ name, title, description, inputSchema, annotations }: McpTool) {
    return {
      name,
      title,
      description,
      inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", ...inputSchema },
      ...(annotations ? { annotations } : {}),
      execution: { taskSupport: "forbidden" }
    };
  }

  private static isMessage(message: unknown): message is JsonRpcMessage {
    if (!isRecord(message) || message.jsonrpc !== "2.0") return false;
    const idOk = typeof message.id === "string" || Number.isInteger(message.id);
    if (message.method !== undefined) return typeof message.method === "string" && (message.id === undefined || idOk) && (message.params === undefined || isRecord(message.params));
    return idOk && (isRecord(message.result) || isRecord(message.error));
  }

  private static reject(res: express.Response, status: number, code: number, message: string): void {
    McpProtocol.send(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
  }

  // Not res.json(): MCP clients get the bare media type, without a charset.
  private static send(res: express.Response, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
  }
}
