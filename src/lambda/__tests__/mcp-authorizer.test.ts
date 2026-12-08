import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { handleMcpAuthorizer, isPlausiblyAuthorized } from "../mcp-authorizer.js";

const SECRET = "test-secret-for-mcp-authorizer";
const ARN = "arn:aws:execute-api:us-east-2:123456789012:abc123/prod/POST/mcp";

describe("isPlausiblyAuthorized", () => {
  it("accepts a valid HS256 JWT", () => {
    const token = jwt.sign({ id: "u1" }, SECRET, { expiresIn: "5m" });
    assert.equal(isPlausiblyAuthorized("Bearer " + token, SECRET), true);
  });

  it("rejects an expired JWT", () => {
    const token = jwt.sign({ id: "u1", exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    assert.equal(isPlausiblyAuthorized("Bearer " + token, SECRET), false);
  });

  it("rejects a JWT signed with another secret", () => {
    const token = jwt.sign({ id: "u1" }, "someone-elses-secret");
    assert.equal(isPlausiblyAuthorized("Bearer " + token, SECRET), false);
  });

  it("rejects a JWT using another algorithm", () => {
    const token = jwt.sign({ id: "u1" }, SECRET, { algorithm: "HS512" });
    assert.equal(isPlausiblyAuthorized("Bearer " + token, SECRET), false);
  });

  it("passes cak_ API keys through to Express", () => {
    assert.equal(isPlausiblyAuthorized("Bearer cak_abc123.secretpart", SECRET), true);
  });

  it("rejects missing, empty, non-bearer and garbage values", () => {
    assert.equal(isPlausiblyAuthorized(undefined, SECRET), false);
    assert.equal(isPlausiblyAuthorized("", SECRET), false);
    assert.equal(isPlausiblyAuthorized("Bearer", SECRET), false);
    assert.equal(isPlausiblyAuthorized("Basic dXNlcjpwYXNz", SECRET), false);
    assert.equal(isPlausiblyAuthorized("Bearer not-a-jwt", SECRET), false);
  });

  it("accepts a lowercase bearer scheme", () => {
    const token = jwt.sign({ id: "u1" }, SECRET);
    assert.equal(isPlausiblyAuthorized("bearer " + token, SECRET), true);
  });

  it("defers to Express when the secret is missing", () => {
    assert.equal(isPlausiblyAuthorized("Bearer anything", ""), true);
  });
});

describe("handleMcpAuthorizer", () => {
  const original = process.env.JWT_SECRET;
  beforeEach(() => { process.env.JWT_SECRET = SECRET; });
  after(() => { process.env.JWT_SECRET = original; });

  it("returns an Allow policy for the called method", async () => {
    const token = jwt.sign({ id: "u1" }, SECRET);
    const result = await handleMcpAuthorizer({ type: "TOKEN", authorizationToken: "Bearer " + token, methodArn: ARN });
    assert.deepEqual(result.policyDocument.Statement, [{ Action: "execute-api:Invoke", Effect: "Allow", Resource: ARN }]);
  });

  it("throws exactly 'Unauthorized' so API Gateway answers 401", async () => {
    await assert.rejects(handleMcpAuthorizer({ type: "TOKEN", authorizationToken: "Bearer bad", methodArn: ARN }), { message: /^Unauthorized$/ });
  });
});
