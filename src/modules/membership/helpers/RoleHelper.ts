import { RepoManager } from "../../../shared/infrastructure/index.js";
import type { Actions, ContentType } from "../../../shared/helpers/index.js";
import { RolePermission } from "../models/index.js";
import type { Repos } from "../repositories/index.js";

export class RoleHelper {
  constructor(
    private readonly churchId: string,
    private readonly userId: string
  ) {}

  public async init() {
    const { churchId, userId } = this;
    const repos = await RepoManager.getRepos<Repos>("membership");

    const grant = (roleId: string | null, contentType: ContentType, action: Actions) =>
      repos.rolePermission.save(new RolePermission({ churchId, roleId, apiName: "MembershipApi", contentType, action }));

    const createRole = async (name: string, contentType: ContentType, action: Actions) => {
      const role = await repos.role.save({ churchId, name });
      await grant(role.id, contentType, action);
      await repos.roleMember.save({ churchId, roleId: role.id, userId, addedBy: userId });
    };

    await Promise.all([
      createRole("Domain Admins", "Domain", "Admin"),
      createRole("All Members", "People", "View Members"),
      grant(null, "People", "Edit Self")
    ]);
  }
}
