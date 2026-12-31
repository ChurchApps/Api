import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { isDelegated } from "../auth/credential.js";
import { getMembershipModuleGateway } from "../modules/MembershipModuleGateway.js";

// Lets a parent work with their child's records while signed in as themselves. The token always names the parent, so
// each endpoint that allows this names the child and asks here. Connected apps and API keys only act for their owner.
export class HouseholdAccess {
  public static async canActFor(context: Parameters<typeof isDelegated>[0], au: AuthenticatedUser, personId: string | undefined): Promise<boolean> {
    if (!personId || !au.personId) return false;
    if (personId === au.personId) return true;
    if (isDelegated(context)) return false;
    return (await getMembershipModuleGateway().loadActFor(au.churchId, au.personId)).some((p) => p.id === personId);
  }

  /** Who a "my" list is for: ?personId= when the caller may act for them, otherwise the caller. Null when refused. */
  public static async listPersonId(context: Parameters<typeof isDelegated>[0], au: AuthenticatedUser, req: express.Request): Promise<string | null> {
    const personId = req.query?.personId;
    if (personId === undefined) return au.personId;
    return typeof personId === "string" && await this.canActFor(context, au, personId) ? personId : null;
  }
}
