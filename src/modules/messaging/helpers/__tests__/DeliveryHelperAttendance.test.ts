import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../SocketHelper.js", { exports: { SocketHelper: { getConnection: (): null => null, deleteConnection: mock.fn() } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { deliveryProvider: "local" } } });

const { DeliveryHelper } = await import("../DeliveryHelper.js");

// Production log: "DeliveryHelper.sendAttendance failed: AbortError" about 400 times a week. The viewer
// refresh was still running when the handler returned, so Lambda froze it half way.
describe("DeliveryHelper.sendConversationMessages", () => {
  it("finishes the viewer refresh for a gone socket before it resolves", async () => {
    let refreshed = false;
    const rooms = [[{ id: "c1", churchId: "ch1", conversationId: "room1", socketId: "gone1" }], []];
    DeliveryHelper.init({
      connection: {
        loadForConversation: async () => rooms.shift() ?? [],
        convertAllToModel: (rows: unknown[]) => rows,
        delete: async () => {},
        loadAttendance: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          refreshed = true;
          return [];
        }
      }
    } as unknown as Parameters<typeof DeliveryHelper.init>[0]);

    assert.equal(await DeliveryHelper.sendConversationMessages({ churchId: "ch1", conversationId: "room1", action: "message", data: {} }), 1);
    assert.equal(refreshed, true);
  });
});
