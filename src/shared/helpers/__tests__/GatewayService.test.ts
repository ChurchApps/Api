import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Gateway } from "../../../modules/giving/models/index.js";
import { assertCalledWith, assertObjectContains, objectContains } from "../../../__tests__/assertHelpers.js";

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Stub repo/db imports so the static import chain doesn't pull in Environment.ts.
mock.module("../../../modules/giving/repositories/GatewayRepo.js", { exports: { GatewayRepo: mock.fn() } });

// Mock dependencies
const GatewayFactory = { getProvider: mock.fn<AnyFn>() };
mock.module("../gateways/index.js", { exports: { GatewayFactory } });

const EncryptionHelper = { decrypt: mock.fn((value: string) => `decrypted_${value}`) };
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper } });

const { GatewayService } = await import("../GatewayService.js");

// Mock console.log to capture any unauthorized logging
const mockConsoleLog = mock.method(console, "log", () => {});
const mockConsoleError = mock.method(console, "error", () => {});
const mockConsoleWarn = mock.method(console, "warn", () => {});
const mockConsoleInfo = mock.method(console, "info", () => {});
const mockConsoleDebug = mock.method(console, "debug", () => {});
const consoleMocks = [mockConsoleLog, mockConsoleError, mockConsoleWarn, mockConsoleInfo, mockConsoleDebug];

// expect(promise).rejects.toThrow(message): rejects with an error whose message contains `message`.
const rejectsWith = (promise: Promise<unknown>, message: string) => assert.rejects(promise, (err: Error) => err.message.includes(message));
// toHaveBeenCalledWith(expect.objectContaining(config), ...rest)
const assertCalledWithConfig = (fn: { mock: { calls: { arguments: unknown[] }[] } }, config: Record<string, unknown>, ...rest: unknown[]) => {
  assert.ok(fn.mock.calls.some((c) => c.arguments.length === rest.length + 1 && objectContains(c.arguments[0], config) && rest.every((r, i) => c.arguments[i + 1] === r)), `expected a call with ${JSON.stringify([config, ...rest])}`);
};
// toHaveBeenCalledWith(expect.anything(), ...rest)
const assertCalledWithAnything = (fn: { mock: { calls: { arguments: unknown[] }[] } }, ...rest: unknown[]) => {
  assert.ok(fn.mock.calls.some((c) => c.arguments.length === rest.length + 1 && c.arguments[0] !== null && c.arguments[0] !== undefined && rest.every((r, i) => c.arguments[i + 1] === r)));
};
const assertNoConsole = () => { for (const m of consoleMocks) assert.equal(m.mock.callCount(), 0); };

describe("GatewayService", () => {
  beforeEach(() => {
    // jest.clearAllMocks()
    for (const m of [...consoleMocks, GatewayFactory.getProvider, EncryptionHelper.decrypt]) m.mock.resetCalls();
  });

  afterEach(() => {
    // Reset console mocks after each test
    for (const m of consoleMocks) m.mock.resetCalls();
  });

  describe("getGatewayConfig", () => {
    it("should return decrypted gateway configuration", () => {
      const mockGateway = { publicKey: "public_test_key", privateKey: "encrypted_private_key", webhookKey: "encrypted_webhook_key", productId: "test_product_id" };

      const result = GatewayService.getGatewayConfig(mockGateway);

      assertObjectContains(result, { publicKey: "public_test_key", privateKey: "decrypted_encrypted_private_key", webhookKey: "decrypted_encrypted_webhook_key", productId: "test_product_id" });

      assertCalledWith(EncryptionHelper.decrypt, "encrypted_private_key");
      assertCalledWith(EncryptionHelper.decrypt, "encrypted_webhook_key");
    });

    it("should not log any sensitive information", () => {
      const mockGateway = { publicKey: "public_test_key", privateKey: "encrypted_private_key", webhookKey: "encrypted_webhook_key", productId: "test_product_id" };

      GatewayService.getGatewayConfig(mockGateway);

      // Verify no console logging occurred
      assertNoConsole();
    });

    it("should not log private keys, secrets, or configuration objects", () => {
      const mockGateway = { publicKey: "public_test_key", privateKey: "secret_private_key", webhookKey: "secret_webhook_key", productId: "test_product_id" };

      GatewayService.getGatewayConfig(mockGateway);

      // Verify that sensitive information is not logged
      const allConsoleCalls = [
        ...mockConsoleLog.mock.calls,
        ...mockConsoleError.mock.calls,
        ...mockConsoleWarn.mock.calls,
        ...mockConsoleInfo.mock.calls,
        ...mockConsoleDebug.mock.calls
      ].map((c) => c.arguments);

      // Check that no console calls contain sensitive information
      allConsoleCalls.forEach(call => {
        const callString = call.join(" ");
        assert.ok(!callString.includes("secret_private_key"));
        assert.ok(!callString.includes("secret_webhook_key"));
        assert.ok(!callString.includes("decrypted_"));
        assert.ok(!callString.toLowerCase().includes("privatekey"));
        assert.ok(!callString.toLowerCase().includes("webhookkey"));
        assert.ok(!callString.toLowerCase().includes("config"));
      });
    });
  });

  describe("deleteWebhooks", () => {
    it("should call provider deleteWebhooksByChurchId without logging sensitive data", async () => {
      const mockProvider = { deleteWebhooksByChurchId: mock.fn(async (..._args: unknown[]) => undefined) };

      GatewayFactory.getProvider.mock.mockImplementation(() => mockProvider);

      const mockGateway = { provider: "stripe", publicKey: "public_key", privateKey: "encrypted_private_key", webhookKey: "encrypted_webhook_key", productId: "product_id" };

      await GatewayService.deleteWebhooks(mockGateway, "church123");

      assertCalledWithConfig(mockProvider.deleteWebhooksByChurchId, { publicKey: "public_key", privateKey: "decrypted_encrypted_private_key", webhookKey: "decrypted_encrypted_webhook_key", productId: "product_id" }, "church123");

      // Verify no console logging occurred
      assertNoConsole();
    });
  });

  describe("pauseSubscription / resumeSubscription", () => {
    it("should call provider pauseSubscription with the resolved config and subscriptionId", async () => {
      const mockProvider = { pauseSubscription: mock.fn(async (..._args: unknown[]) => undefined) };
      GatewayFactory.getProvider.mock.mockImplementation(() => mockProvider);
      const mockGateway = { provider: "stripe", publicKey: "public_key", privateKey: "encrypted_private_key", webhookKey: "encrypted_webhook_key", productId: "product_id" };

      await GatewayService.pauseSubscription(mockGateway, "sub_123");

      assertCalledWithConfig(mockProvider.pauseSubscription, { publicKey: "public_key", privateKey: "decrypted_encrypted_private_key" }, "sub_123");
    });

    it("should call provider resumeSubscription with the resolved config and subscriptionId", async () => {
      const mockProvider = { resumeSubscription: mock.fn(async (..._args: unknown[]) => undefined) };
      GatewayFactory.getProvider.mock.mockImplementation(() => mockProvider);
      const mockGateway = { provider: "stripe", publicKey: "public_key", privateKey: "encrypted_private_key", webhookKey: "encrypted_webhook_key", productId: "product_id" };

      await GatewayService.resumeSubscription(mockGateway, "sub_123");

      assertCalledWithConfig(mockProvider.resumeSubscription, { publicKey: "public_key", privateKey: "decrypted_encrypted_private_key" }, "sub_123");
    });

    it("should propagate a provider's not-supported error", async () => {
      const mockProvider = { pauseSubscription: mock.fn(async () => { throw new Error("PayPal does not support subscription pausing"); }) };
      GatewayFactory.getProvider.mock.mockImplementation(() => mockProvider);
      const mockGateway = { provider: "paypal", publicKey: "public_key", privateKey: "encrypted_private_key" };

      await rejectsWith(GatewayService.pauseSubscription(mockGateway, "sub_123"), "PayPal does not support subscription pausing");
    });
  });

  describe("getGatewayForChurch", () => {
    const createRepo = (gateways: Gateway[]) => ({ loadAll: mock.fn(async (..._args: unknown[]) => gateways) });

    it("should throw when churchId is missing", async () => {
      const repo = createRepo([]);
      await rejectsWith(GatewayService.getGatewayForChurch("", {}, repo), "churchId is required");
    });

    it("should throw when no gateways are configured", async () => {
      const repo = createRepo([]);
      await rejectsWith(GatewayService.getGatewayForChurch("church1", {}, repo), "No payment gateway configured");
    });

    it("should return gateway by ID when gatewayId is provided", async () => {
      const gateways = [
        { id: "gateway1", provider: "stripe", environment: "test", settings: { webhookEnabled: true } },
        { id: "gateway2", provider: "paypal", environment: "production", settings: { webhookEnabled: false } }
      ];
      const repo = createRepo(gateways);

      const result = await GatewayService.getGatewayForChurch(
        "church1",
        { gatewayId: "gateway2" },
        repo
      );

      assertObjectContains(result, { id: "gateway2", provider: "paypal", environment: "production" });
      assert.deepEqual(result.settings, { webhookEnabled: false });
    });

    it("should throw when gatewayId is provided but not found", async () => {
      const repo = createRepo([{ id: "gateway1", provider: "stripe", environment: "test" }]);

      await rejectsWith(GatewayService.getGatewayForChurch("church1", { gatewayId: "missing" }, repo), "Gateway missing is not configured");
    });

    it("should return gateway by provider with environment preference", async () => {
      const gateways = [
        { id: "gateway1", provider: "stripe", environment: "test", settings: { webhookEnabled: true } },
        { id: "gateway2", provider: "stripe", environment: "production", settings: { webhookEnabled: false } }
      ];
      const repo = createRepo(gateways);

      const result = await GatewayService.getGatewayForChurch("church1", { provider: "stripe" }, repo);

      assertObjectContains(result, { id: "gateway2", provider: "stripe", environment: "production" });
    });

    it("should throw when multiple gateways exist for the requested provider", async () => {
      const gateways = [
        { id: "gateway1", provider: "stripe", environment: "production" },
        { id: "gateway2", provider: "stripe", environment: "production" }
      ];
      const repo = createRepo(gateways);

      await rejectsWith(GatewayService.getGatewayForChurch("church1", { provider: "stripe" }, repo), "Multiple stripe payment gateways");
    });

    it("should treat provider lookups case insensitively", async () => {
      const gateways = [{ id: "gateway1", provider: "Stripe", environment: "sandbox" }];
      const repo = createRepo(gateways);

      const result = await GatewayService.getGatewayForChurch("church1", { provider: "stripe" }, repo);
      assertObjectContains(result, { id: "gateway1", provider: "Stripe" });
    });

    it("should throw when provider is provided but not found", async () => {
      const repo = createRepo([{ id: "gateway1", provider: "stripe", environment: "test" }]);

      await rejectsWith(GatewayService.getGatewayForChurch("church1", { provider: "square" }, repo), "No square gateway configured");
    });

    it("should prefer production environment by default", async () => {
      const gateways = [
        { id: "gateway1", provider: "stripe", environment: "sandbox" },
        { id: "gateway2", provider: "paypal", environment: "production" }
      ];
      const repo = createRepo(gateways);

      const result = await GatewayService.getGatewayForChurch("church1", {}, repo);
      assertObjectContains(result, { id: "gateway2", provider: "paypal" });
    });

    it("should throw when multiple gateways share the same priority environment", async () => {
      const gateways = [
        { id: "gateway1", provider: "stripe", environment: "production" },
        { id: "gateway2", provider: "paypal", environment: "production" }
      ];
      const repo = createRepo(gateways);

      await rejectsWith(GatewayService.getGatewayForChurch("church1", {}, repo), "Multiple payment gateways");
    });
  });

  describe("getProviderCapabilities", () => {
    // Capability data lives on each provider class; this only verifies delegation.
    it("returns the registered provider's capabilities", () => {
      const capabilities = { supportsVault: true, supportsOrders: true };
      GatewayFactory.getProvider.mock.mockImplementation(() => ({ capabilities }));

      assert.equal(GatewayService.getProviderCapabilities("stripe"), capabilities);
      assertCalledWith(GatewayFactory.getProvider, "stripe");
    });

    it("accepts a gateway object and resolves by its provider name", () => {
      const capabilities = { supportsOrders: true };
      GatewayFactory.getProvider.mock.mockImplementation(() => ({ capabilities }));

      assert.equal(GatewayService.getProviderCapabilities({ provider: "PayPal" }), capabilities);
      assertCalledWith(GatewayFactory.getProvider, "PayPal");
    });

    it("should return null for unknown provider", () => {
      GatewayFactory.getProvider.mock.mockImplementation(() => {
        throw new Error("Unsupported payment gateway: unknown");
      });
      assert.equal(GatewayService.getProviderCapabilities("unknown"), null);
    });

    it("should return null for empty provider", () => {
      assert.equal(GatewayService.getProviderCapabilities(""), null);
    });
  });
  describe("validateSettings", () => {
    it("should return null when gateway has no settings", () => {
      const gateway = { provider: "stripe" };
      const result = GatewayService.validateSettings(gateway);
      assert.equal(result, null);
    });

    it("should return null when gateway settings is null", () => {
      const gateway = { provider: "stripe", settings: null };
      const result = GatewayService.validateSettings(gateway);
      assert.equal(result, null);
    });

    it("should validate stripe settings correctly", () => {
      const gateway = { provider: "stripe", settings: { webhookEnabled: true, testMode: false, statementDescriptor: "CHURCH DONATION", paymentMethodTypes: ["card", "ach_debit"] } };

      const result = GatewayService.validateSettings(gateway);
      assert.deepEqual(result, { webhookEnabled: true, testMode: false, statementDescriptor: "CHURCH DONATION", paymentMethodTypes: ["card", "ach_debit"] });
    });

    it("should validate paypal settings correctly", () => {
      const gateway = { provider: "paypal", settings: { webhookEnabled: true, brandName: "My Church", landingPage: "LOGIN", userAction: "PAY_NOW" } };

      const result = GatewayService.validateSettings(gateway);
      assert.deepEqual(result, { webhookEnabled: true, brandName: "My Church", landingPage: "LOGIN", userAction: "PAY_NOW" });
    });

    it("should validate square settings correctly", () => {
      const gateway = { provider: "square", settings: { webhookEnabled: false, locationId: "loc123", applicationId: "app456" } };

      const result = GatewayService.validateSettings(gateway);
      assert.deepEqual(result, { webhookEnabled: false, locationId: "loc123", applicationId: "app456" });
    });

    it("should validate epaymints settings correctly", () => {
      const gateway = { provider: "epaymints", settings: { merchantId: "merchant123", terminalId: "term456", testMode: true } };

      const result = GatewayService.validateSettings(gateway);
      assert.deepEqual(result, { merchantId: "merchant123", terminalId: "term456", testMode: true });
    });

    it("should return null for unknown provider", () => {
      const gateway = { provider: "unknown", settings: { webhookEnabled: true } };

      const result = GatewayService.validateSettings(gateway);
      assert.equal(result, null);
    });

    it("should handle provider names case insensitively", () => {
      const gateway = { provider: "STRIPE", settings: { webhookEnabled: true } };

      const result = GatewayService.validateSettings(gateway);
      assert.deepEqual(result, { webhookEnabled: true });
    });

    it("should not log any sensitive information during validation", () => {
      const gateway = { provider: "stripe", settings: { webhookEnabled: true, testMode: false, statementDescriptor: "SECRET_DESCRIPTOR" } };

      GatewayService.validateSettings(gateway);

      // Verify no console logging occurred
      assertNoConsole();
    });
  });

  describe("activeSubscriptionIdsUsingMethod", () => {
    const gateway = { id: "GAT1", churchId: "CHU1", provider: "kingdomfunding", privateKey: "k" } as Gateway;

    it("uses the provider's own lookup when it has one", async () => {
      const activeSubscriptionIdsUsingMethod = mock.fn(async (..._args: unknown[]) => ["sub_1"]);
      GatewayFactory.getProvider.mock.mockImplementation(() => ({ activeSubscriptionIdsUsingMethod }));
      assert.deepEqual(await GatewayService.activeSubscriptionIdsUsingMethod(gateway, "pm_1", "cus_1"), ["sub_1"]);
      assertCalledWithAnything(activeSubscriptionIdsUsingMethod, "pm_1", "cus_1");
    });

    it("otherwise matches the customer's listed recurring gifts by default_payment_method", async () => {
      const listNormalizedSubscriptions = mock.fn(async (..._args: unknown[]) => [
        { id: "s1", default_payment_method: "123" },
        { id: "s2", default_payment_method: "456" }
      ]);
      GatewayFactory.getProvider.mock.mockImplementation(() => ({ listNormalizedSubscriptions }));
      assert.deepEqual(await GatewayService.activeSubscriptionIdsUsingMethod(gateway, "123", "cus_1"), ["s1"]);
      assertCalledWithAnything(listNormalizedSubscriptions, "cus_1");
    });

    it("returns null when the provider can't list recurring gifts", async () => {
      GatewayFactory.getProvider.mock.mockImplementation(() => ({}));
      assert.equal(await GatewayService.activeSubscriptionIdsUsingMethod(gateway, "pm_1", "cus_1"), null);
    });
  });
});
