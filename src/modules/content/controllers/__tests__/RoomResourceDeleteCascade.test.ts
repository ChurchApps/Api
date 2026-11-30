import "reflect-metadata";
import express from "express";
jest.mock("../ContentBaseController", () => ({ ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({ Permissions: { content: { edit: "contentEdit" } } }));

import { RoomController } from "../RoomController.js";
import { ResourceController } from "../ResourceController.js";

function wire<T extends object>(controller: T, access: string[] = ["contentEdit"]) {
  const repos = {
    room: { delete: jest.fn(async () => undefined) },
    resource: { delete: jest.fn(async () => undefined) },
    eventBooking: { deleteForRoom: jest.fn(async () => undefined), deleteForResource: jest.fn(async () => undefined) }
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
    expect(repos.room.delete).toHaveBeenCalledWith("c1", "r1");
    expect(repos.eventBooking.deleteForRoom).toHaveBeenCalledWith("c1", "r1");
  });

  it("deleting a resource deletes its bookings", async () => {
    const controller = new ResourceController();
    const repos = wire(controller);
    await controller.delete("x1", req, res);
    expect(repos.resource.delete).toHaveBeenCalledWith("c1", "x1");
    expect(repos.eventBooking.deleteForResource).toHaveBeenCalledWith("c1", "x1");
  });

  it("leaves bookings alone when the caller cannot edit content", async () => {
    const controller = new RoomController();
    const repos = wire(controller, []);
    await controller.delete("r1", req, res);
    expect(repos.room.delete).not.toHaveBeenCalled();
    expect(repos.eventBooking.deleteForRoom).not.toHaveBeenCalled();
  });
});
