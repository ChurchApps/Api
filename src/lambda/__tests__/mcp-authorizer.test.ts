import jwt from "jsonwebtoken";
import { handleMcpAuthorizer, isPlausiblyAuthorized } from "../mcp-authorizer";

const SECRET = "test-secret-for-mcp-authorizer";
const ARN = "arn:aws:execute-api:us-east-2:123456789012:abc123/prod/POST/mcp";

describe("isPlausiblyAuthorized", () => {
  it("accepts a valid HS256 JWT", () => {
    const token = jwt.sign({ id: "u1" }, SECRET, { expiresIn: "5m" });
    expect(isPlausiblyAuthorized("Bearer " + token, SECRET)).toBe(true);
  });

  it("rejects an expired JWT", () => {
    const token = jwt.sign({ id: "u1", exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    expect(isPlausiblyAuthorized("Bearer " + token, SECRET)).toBe(false);
  });

  it("rejects a JWT signed with another secret", () => {
    const token = jwt.sign({ id: "u1" }, "someone-elses-secret");
    expect(isPlausiblyAuthorized("Bearer " + token, SECRET)).toBe(false);
  });

  it("rejects a JWT using another algorithm", () => {
    const token = jwt.sign({ id: "u1" }, SECRET, { algorithm: "HS512" });
    expect(isPlausiblyAuthorized("Bearer " + token, SECRET)).toBe(false);
  });

  it("passes cak_ API keys through to Express", () => {
    expect(isPlausiblyAuthorized("Bearer cak_abc123.secretpart", SECRET)).toBe(true);
  });

  it("rejects missing, empty, non-bearer and garbage values", () => {
    expect(isPlausiblyAuthorized(undefined, SECRET)).toBe(false);
    expect(isPlausiblyAuthorized("", SECRET)).toBe(false);
    expect(isPlausiblyAuthorized("Bearer", SECRET)).toBe(false);
    expect(isPlausiblyAuthorized("Basic dXNlcjpwYXNz", SECRET)).toBe(false);
    expect(isPlausiblyAuthorized("Bearer not-a-jwt", SECRET)).toBe(false);
  });

  it("accepts a lowercase bearer scheme", () => {
    const token = jwt.sign({ id: "u1" }, SECRET);
    expect(isPlausiblyAuthorized("bearer " + token, SECRET)).toBe(true);
  });

  it("defers to Express when the secret is missing", () => {
    expect(isPlausiblyAuthorized("Bearer anything", "")).toBe(true);
  });
});

describe("handleMcpAuthorizer", () => {
  const original = process.env.JWT_SECRET;
  beforeEach(() => { process.env.JWT_SECRET = SECRET; });
  afterAll(() => { process.env.JWT_SECRET = original; });

  it("returns an Allow policy for the called method", async () => {
    const token = jwt.sign({ id: "u1" }, SECRET);
    const result = await handleMcpAuthorizer({ type: "TOKEN", authorizationToken: "Bearer " + token, methodArn: ARN });
    expect(result.policyDocument.Statement).toEqual([{ Action: "execute-api:Invoke", Effect: "Allow", Resource: ARN }]);
  });

  it("throws exactly 'Unauthorized' so API Gateway answers 401", async () => {
    await expect(handleMcpAuthorizer({ type: "TOKEN", authorizationToken: "Bearer bad", methodArn: ARN })).rejects.toThrow(/^Unauthorized$/);
  });
});
