import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });

const { RoomController } = await import("../RoomController.js");
const { ResourceController } = await import("../ResourceController.js");

function wire<T extends object>(controller: T, access: string[] = ["contentEdit"]) {
  const repos = {
    room: { delete: mock.fn(async () => undefined) },
    resource: { delete: mock.fn(async () => undefined) },
    eventBooking: { deleteForRoom: mock.fn(async () => undefined), deleteForResource: mock.fn(async () => undefined) }
  };
  const au = { churchId: "c1", personId: "p1", checkAccess: (perm: string) => access.includes(perm) };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return repos;
}

const req = {} as express.Request<{}, {}, null>;
const res = {} as express.Response;

describe("room/resource delete removes their requests (#1729)", () => {
  it("deleting a room deletes its bookings", async () => {
    const controller = new RoomController();
    const repos = wire(controller);
    await controller.delete("r1", req, res);
    assertCalledWith(repos.room.delete, "c1", "r1");
    assertCalledWith(repos.eventBooking.deleteForRoom, "c1", "r1");
  });

  it("deleting a resource deletes its bookings", async () => {
    const controller = new ResourceController();
    const repos = wire(controller);
    await controller.delete("x1", req, res);
    assertCalledWith(repos.resource.delete, "c1", "x1");
    assertCalledWith(repos.eventBooking.deleteForResource, "c1", "x1");
  });

  it("leaves bookings alone when the caller cannot edit content", async () => {
    const controller = new RoomController();
    const repos = wire(controller, []);
    await controller.delete("r1", req, res);
    assert.equal(repos.room.delete.mock.callCount(), 0);
    assert.equal(repos.eventBooking.deleteForRoom.mock.callCount(), 0);
  });
});
