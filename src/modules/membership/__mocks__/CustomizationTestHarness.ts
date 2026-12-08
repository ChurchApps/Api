// Builds a membership controller wired to the real custom-field / customization repos (over
// InMemoryMembershipDb, which the test mocks getDb() to return) and a fake signed-in user.
// Tests must also mock.module MembershipBaseController, @churchapps/apihelper and ../db/index, then load this file with await import().
import { mock } from "node:test";
import type express from "express";
import { CustomFieldRepo } from "../repositories/CustomFieldRepo.js";
import { CustomFieldValueRepo } from "../repositories/CustomFieldValueRepo.js";
import { ChurchCustomizationRepo } from "../repositories/ChurchCustomizationRepo.js";
import { PersonFieldRepo } from "../repositories/PersonFieldRepo.js";
import { PersonFieldValueRepo } from "../repositories/PersonFieldValueRepo.js";

export const CHURCH_ID = "church1";

export interface TestUser {
  id: string;
  churchId: string;
  personId: string;
  firstName: string;
  lastName: string;
  permissions: string[];
  checkAccess: (p: { apiName?: string; contentType: string; action: string }) => boolean;
}

/** perms use the real token format: "People__Edit" (monolith) or "MembershipApi_People__Edit". */
export function testUser(perms: string[], churchId = CHURCH_ID): TestUser {
  return {
    id: "user1",
    churchId,
    personId: "person1",
    firstName: "Pat",
    lastName: "Admin",
    permissions: perms,
    checkAccess: (p) => perms.includes(`${p.apiName ? p.apiName + "_" : ""}${p.contentType}__${p.action}`)
  };
}

export function testRepos() {
  return {
    customField: new CustomFieldRepo(),
    customFieldValue: new CustomFieldValueRepo(),
    churchCustomization: new ChurchCustomizationRepo(),
    personField: new PersonFieldRepo(),
    personFieldValue: new PersonFieldValueRepo(),
    webhook: { loadActiveByChurch: mock.fn(async (): Promise<{ id: string; name: string; url: string }[]> => []) },
    person: { load: mock.fn(async (churchId: string, id: string): Promise<{ id: string; churchId: string } | null> => (churchId === CHURCH_ID && id !== "missing" ? { id, churchId } : null)) }
  };
}

export type TestRepos = ReturnType<typeof testRepos>;

export function wire<T extends object>(controller: T, repos: TestRepos, user: TestUser): T {
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (au: TestUser) => Promise<unknown>) => action(user),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

/** A response that records headers and an explicit status/end (for ETag 304s). */
export function fakeRes() {
  const headers: Record<string, string> = {};
  const state = { status: 200, ended: false };
  const r = {
    headers,
    state,
    setHeader: (k: string, v: string) => { headers[k] = v; return r; },
    status: (code: number) => { state.status = code; return r; },
    end: () => { state.ended = true; return r; }
  };
  return r;
}

export const res = fakeRes() as unknown as express.Response;

export function req(parts: { body?: unknown; query?: Record<string, string>; headers?: Record<string, string> } = {}): express.Request {
  return { body: parts.body, query: parts.query ?? {}, params: {}, headers: parts.headers ?? {} } as unknown as express.Request;
}

export interface JsonResult<T = unknown> {
  obj: T;
  status: number;
}
