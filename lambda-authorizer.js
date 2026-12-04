// Separate entry so the /mcp authorizer's cold start loads only jsonwebtoken, not the whole Express app.
import { handleMcpAuthorizer } from "./dist/lambda/mcp-authorizer.js";

export const mcpAuthorizer = handleMcpAuthorizer;
