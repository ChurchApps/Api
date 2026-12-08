import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Form, MemberPermission } from "../../models/index.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { forms: { admin: "formsAdmin", edit: "formsEdit" } } } });
mock.module("../../models/index.js", { exports: {} });

const { FormController } = await import("../FormController.js");

type JsonResult = { obj: unknown; status: number };
type FormControllerOpts = { personId?: string; access?: string[]; formAccess?: boolean };

const res = {} as express.Response;
const saveRequest = (body: Form[]) => ({ body }) as express.Request<{}, {}, Form[]>;

function formController(opts: FormControllerOpts = {}) {
  const repos = {
    form: {
      save: mock.fn(async (f: Form) => { if (!f.id) f.id = "genF"; return f; }),
      convertAllToModel: (_c: string, arr: Form[]) => arr
    },
    memberPermission: { save: mock.fn(async (p: MemberPermission) => p) }
  };
  const au = { churchId: "c1", id: "u1", personId: opts.personId ?? "p1", checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new FormController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status }),
    formAccess: mock.fn(async () => opts.formAccess ?? false)
  });
  return { controller, repos };
}

describe("FormController.save authorization", () => {
  it("blocks create without forms.admin or forms.edit (401, nothing saved)", async () => {
    const { controller, repos } = formController({ access: [] });
    const result = (await controller.save(saveRequest([{ name: "Visitor Card" }]), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.form.save.mock.callCount(), 0);
  });

  it("allows create with forms.edit", async () => {
    const { controller, repos } = formController({ access: ["formsEdit"] });
    await controller.save(saveRequest([{ name: "Visitor Card" }]), res);
    assert.equal(repos.form.save.mock.callCount(), 1);
    assert.equal(repos.form.save.mock.calls[0].arguments[0].churchId, "c1");
  });

  it("allows create with forms.admin", async () => {
    const { controller, repos } = formController({ access: ["formsAdmin"] });
    await controller.save(saveRequest([{ name: "Visitor Card" }]), res);
    assert.equal(repos.form.save.mock.callCount(), 1);
  });

  it("allows update when formAccess is true even without forms.edit", async () => {
    const { controller, repos } = formController({ access: [], formAccess: true });
    await controller.save(saveRequest([{ id: "f1", name: "Updated" }]), res);
    assert.equal(repos.form.save.mock.callCount(), 1);
  });

  it("blocks update when formAccess is false", async () => {
    const { controller, repos } = formController({ access: [], formAccess: false });
    const result = (await controller.save(saveRequest([{ id: "f1", name: "Updated" }]), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.form.save.mock.callCount(), 0);
  });
});
