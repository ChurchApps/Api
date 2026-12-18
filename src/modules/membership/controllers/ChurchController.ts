import { localDirectory } from "../../../shared/infrastructure/localSQLite.js";
import { reactivateChurch } from "../../../shared/infrastructure/demo/churchArchive.js";
import { inPilot, reservedPilot } from "../../../shared/infrastructure/demo/productionPilot.js";
import { withDemoChurch, demoStore, registrationStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import { RegistrationRequest, Church, RegisterChurchRequest, LoginUserChurch, Group, RoleMember, User, Person } from "../models/index.js";
import express from "express";
import { body, validationResult } from "express-validator";
import { AuthenticatedUser } from "../auth/index.js";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Utils, Permissions, ChurchHelper, RoleHelper, Environment, HubspotHelper, MauticHelper, GeoHelper, PersonHelper, UserHelper } from "../helpers/index.js";
import { EveryonePermissionHelper } from "../helpers/EveryonePermissionHelper.js";
import { Repos } from "../repositories/index.js";
import { ArrayHelper } from "@churchapps/apihelper";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { CurrencyDefaults } from "../../../shared/helpers/CurrencyDefaults.js";
import { isDuplicateEntry } from "../db/transaction.js";

const churchRegisterValidation = [
  body("name").notEmpty().withMessage("Select a church name"),
  body("address1").notEmpty().withMessage("Enter an address"),
  body("city").notEmpty().withMessage("Enter a city"),
  body("state").notEmpty().withMessage("Select a state"),
  body("zip").notEmpty().withMessage("Enter a zip"),
  body("country").notEmpty().withMessage("Enter a country")
];

@controller("/membership/churches")
export class ChurchController extends MembershipBaseController {
  @httpGet("/all")
  public async loadAll(req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      const term = req.query.term?.toString() ?? "";
      const data = await this.repos.church.search(term, true);
      const churches = this.repos.church.convertAllToModel(data);
      return churches;
    });
  }

  // Clients send escape()-style names: %XX and %uXXXX. Anything that is not a valid escape stays as typed.
  private static decodeSearchName(name: string) {
    const unicode = name.replace(/%u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return unicode.replace(/(%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }

  @httpPost("/search")
  public async searchPost(req: express.Request<{}, {}, { name: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        let result: Church[] = [];
        if (req.body.name !== undefined) {
          const data = await this.repos.church.search(
            ChurchController.decodeSearchName(req.body.name.toString()),
            false
          );
          result = this.repos.church.convertAllToModel(data);
          await ChurchHelper.appendLogos(result);
          if (result.length > 0 && this.include(req, "favicon_400x400")) await this.appendLogos(result);
        }
        return this.json(result, 200);
      } catch (e) {
        this.logger.error(e);
        return this.json({ error: "Internal server error" }, 500);
      }
    });
  }

  @httpGet("/search/")
  public async search(req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        let result: Church[] = [];
        if (req.query.name !== undefined) {
          const _app = req.query.app === undefined ? "" : req.query.app.toString();
          const data = await this.repos.church.search(
            ChurchController.decodeSearchName(req.query.name.toString()),
            false
          );
          result = this.repos.church.convertAllToModel(data);
          await ChurchHelper.appendLogos(result);
          if (result.length > 0 && this.include(req, "favicon_400x400")) await this.appendLogos(result);
        }
        return this.json(result, 200);
      } catch (e) {
        this.logger.error(e);
        return this.json({ error: "Internal server error" }, 500);
      }
    });
  }

  @httpGet("/lookup/")
  public async getBySubDomain(req: express.Request<{}, {}, RegistrationRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        let result = {};
        if (req.query.subDomain !== undefined) {
          const sub = req.query.subDomain.toString();
          const data = await this.repos.church.loadBySubDomain(sub);
          if (data) {
            const church = this.repos.church.convertToModel(data);
            result = { id: church.id, name: church.name, subDomain: church.subDomain, firstDayOfWeek: church.firstDayOfWeek };
          } else {
            // Fall back to a site subdomain — resolve to its owning church, echoing the queried slug.
            const site = await this.repos.site.loadBySubDomain(sub);
            if (site) {
              const ownerData = await this.repos.church.loadById(site.churchId);
              // Archived churches are offline — their sites must not resolve either.
              if (ownerData && !ownerData.archivedDate) {
                const church = this.repos.church.convertToModel(ownerData);
                result = { id: church.id, name: church.name, subDomain: sub, siteId: site.id, firstDayOfWeek: church.firstDayOfWeek };
              }
            }
          }
        } else if (req.query.id !== undefined) {
          const data = await this.repos.church.loadById(req.query.id.toString());
          if (data) {
            const church = this.repos.church.convertToModel(data);
            result = { id: church.id, name: church.name, subDomain: church.subDomain, firstDayOfWeek: church.firstDayOfWeek };
          }
        }
        return this.json(result, 200);
      } catch (e) {
        this.logger.error(e);
        return this.json({ error: "Internal server error" }, 500);
      }
    });
  }

  @httpDelete("/deleteAbandoned")
  public async deleteAbandoned(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      else {
        const churches = await this.repos.church.deleteAbandoned(7);
        return this.json(churches, 200);
      }
    });
  }

  // The caller's own church, for clients (e.g. Zapier) that hold only a token and need a display name.
  @httpGet("/current")
  public async current(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const data = au.churchId ? await this.repos.church.loadById(au.churchId) : null;
      if (!data) return this.json({}, 404);
      const church = this.repos.church.convertToModel(data);
      return { id: church.id, name: church.name, subDomain: church.subDomain };
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, RegistrationRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (au.churchId !== id && !au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      const data = await this.repos.church.loadById(id);
      if (!data) return this.json({}, 404);
      return this.repos.church.convertToModel(data);
    });
  }

  @httpGet("/:id/getDomainAdmin")
  public async getDomainAdmin(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (id !== au.churchId && !au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      const roles = await this.repos.role.loadByChurchId(id);
      const domainRole = ArrayHelper.getOne(roles, "name", "Domain Admins");
      if (!domainRole) return null;
      const members = await this.repos.roleMember.loadByRoleId(domainRole.id, id);
      let domainAdmin: RoleMember;
      if (members.length > 0) {
        const member: RoleMember = members[0];
        const user: User = (await this.repos.user.load(member.userId)) as User;
        if (user) member.user = { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName } as User;
        domainAdmin = member;
      }
      return domainAdmin;
    });
  }

  @httpGet("/:id/impersonate")
  public async impersonate(@requestParam("id") id: string, req: express.Request<{}, {}, {}>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);

      const churchId = id.toString();
      const user = await this.repos.user.load(au.id);

      let universalChurch = null;
      const churches = await this.repos.rolePermission.loadForUser(au.id, false);
      churches.forEach((c) => {
        if (c.church.id === "0") universalChurch = c;
      });
      const result = await this.repos.rolePermission.loadForChurch(churchId, universalChurch);

      // Expand a real Domain Admin role; do not invent one if the church has none.
      UserHelper.replaceDomainAdminPermissions([result]);
      UserHelper.addAllReportingPermissions([result]);

      return await AuthenticatedUser.login([result], user);
    });
  }

  @httpGet("/")
  public async loadForUser(req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const churches = await this.repos.rolePermission.loadForUser(au.id, true);
      return this.json(churches, 200);
    });
  }

  @httpPost("/byIds")
  public async loadByIds(req: express.Request<{}, {}, string[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      let result: { id?: string; name: string; subDomain?: string }[] = [];
      const ids = req.body;
      if (ids.length > 0) {
        const data = await this.repos.church.loadByIds(ids);
        result = this.repos.church.convertAllToModel(data).map((c) => ({ id: c.id, name: c.name, subDomain: c.subDomain }));
      }
      return this.json(result, 200);
    });
  }

  static async validateSave(church: Church, repos: Repos) {
    const result: string[] = [];
    if (Utils.isEmpty(church.name)) result.push("Church name required");
    if (Utils.isEmpty(church.subDomain)) result.push("Subdomain required");
    else {
      if (/^([a-z0-9]{1,99})$/.test(church.subDomain) === false) result.push("Please enter only lower case letters and numbers for the subdomain.  Example: firstchurch");
      else {
        const c = await repos.church.loadBySubDomain(church.subDomain);
        if (c !== null && c.id !== church.id) result.push("Subdomain unavailable");
        // Church and site subdomains share one global namespace — any site hit is a collision.
        const s = await repos.site.loadBySubDomain(church.subDomain);
        if (s) result.push("Subdomain unavailable");
      }
    }

    return result;
  }

  @httpPost("/:id/archive")
  public async archive(@requestParam("id") id: string, req: express.Request<{}, {}, { archived: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      else {
        const church = await this.repos.church.loadById(id);
        if (!church) return this.json({}, 404);
        const archivedDate = req.body.archived ? new Date() : null;
        if (!archivedDate && church.archivedDate) {
          if (!/^[a-z0-9]{1,63}$/.test(church.subDomain ?? "")) {
            return this.json({ errors: ["A valid subdomain is required to restore this church"] }, 400);
          }
          const active = await this.repos.church.loadBySubDomain(church.subDomain);
          if ((active && active.id !== church.id) || (await this.repos.site.loadBySubDomain(church.subDomain))) {
            return this.json({ errors: ["Subdomain unavailable"] }, 409);
          }
        }
        try {
          await this.repos.church.setArchived(id, archivedDate);
        } catch (error) {
          if (!archivedDate && isDuplicateEntry(error)) return this.json({ errors: ["Subdomain unavailable"] }, 409);
          throw error;
        }
        return this.json({ ...church, archivedDate }, 200);
      }
    });
  }

  @httpPost("/:id/emailApproval")
  public async emailApproval(@requestParam("id") id: string, req: express.Request<{}, {}, { approved: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      if (!(await this.repos.church.loadById(id))) return this.json({}, 404);
      await this.repos.church.setEmailApproved(id, !!req.body.approved);
      return this.repos.church.convertToModel(await this.repos.church.loadById(id));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Church[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      else if (!Array.isArray(req.body)) return this.json({ error: "Expected an array of churches" }, 400);
      else {
        const allErrors: string[] = [];
        const churches: Church[] = [];
        for (const church of req.body) {
          if (church.id !== au.churchId) {
            allErrors.push("Unauthorized access to church data");
            continue;
          }
          const existing = await this.repos.church.loadById(church.id);
          church.archivedDate = existing?.archivedDate ?? null;
          const errors = await ChurchController.validateSave(church, this.repos);
          if (errors.length > 0) {
            allErrors.push(...errors);
            continue;
          }
          const saved = await this.repos.church.save(church);
          await GeoHelper.updateChurchAddress(saved);
          churches.push(saved);
        }
        if (allErrors.length > 0) return this.json({ errors: allErrors }, 401);
        else return this.json(churches, 200);
      }
    });
  }

  async validateRegister(church: Church, _au: AuthenticatedUser) {
    const result: string[] = [];
    // Verify subdomain isn't taken
    if (church.subDomain) {
      if (/^([a-z0-9]{1,99})$/.test(church.subDomain) === false) result.push("Please enter only lower case letters and numbers for the subdomain.  Example: firstchurch");
      else {
        const c = await this.repos.church.loadBySubDomain(church.subDomain);
        if (c !== null) result.push("Subdomain unavailable");
        else {
          // Site subdomains share the church namespace; selectSubDomain avoids them, this is the backstop.
          const s = await this.repos.site.loadBySubDomain(church.subDomain);
          if (s) result.push("Subdomain unavailable");
        }
      }
    }
    return result;
  }

  // authz-exempt: open to any authenticated user — self-service church registration; caller becomes owner via RoleHelper(savedChurch.id, au.id)
  @httpPost("/add", ...churchRegisterValidation)
  public async addChurch(req: express.Request<{}, {}, RegisterChurchRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au?.id) return this.json({}, 401);
      const validationErrors = validationResult(req);
      if (!validationErrors.isEmpty()) {
        return res.status(400).json({ errors: validationErrors.array() });
      }

      let church: RegisterChurchRequest = { ...req.body };
      // A body id would route ChurchRepo.save to update and hand the caller someone else's church
      delete church.id;
      delete church.archivedDate;
      const appName = church.appName;

      // Idempotency guard: double-submits sail past subdomain validation because selectSubDomain auto-increments (issue #957)
      const store = registrationStore();
      const existing = store ? await this.repos.church.loadForUser(au.id, false) : await this.repos.church.loadForUser(au.id);
      const sameName = (existing || []).find((uc) => uc.church?.name === church.name);
      if (sameName) {
        const recent = await this.repos.church.loadById(sameName.church.id);
        if (recent?.registrationDate && Date.now() - new Date(recent.registrationDate).getTime() < 5 * 60 * 1000) return recent;
      }
      if (store) {
        // A newly registered owner can hold local roles before claiming a People record.
        const recent = await this.repos.church.loadRecentByName(church.name, new Date(Date.now() - 5 * 60 * 1000));
        for (const candidate of recent) {
          if (await store.owns(candidate.id) && await this.repos.roleMember.existsForUser(candidate.id, au.id)) return candidate;
        }
      }

      church.subDomain = await ChurchHelper.selectSubDomain(church.name);

      const errors = await this.validateRegister(church, au);
      if (errors.length > 0) return this.json({ errors }, 401);
      else {
        // create the church
        const initializeRoles = (id: string) => new RoleHelper(id, au.id).init();
        const savedChurch = store ? await this.repos.church.save(church, initializeRoles) : await this.repos.church.save(church);
        church = savedChurch;
        // The SES vetting gate protects ChurchApps' sender reputation; a self-hosted SMTP server has no approver.
        if (process.env.SELF_HOSTED || process.env.RAILWAY_ENVIRONMENT) await this.repos.church.setEmailApproved(savedChurch.id, true);

        await withDemoChurch(savedChurch.id, async () => {
          // The store initializes owner roles before publishing the directory entry and assignment.
          if (!store) await initializeRoles(savedChurch.id);

          // Start giving on the country's currency instead of usd (#1483); a failed seed must not fail registration
          const currency = CurrencyDefaults.currencyForCountry(church.country);
          if (currency) await this.repos.setting.save({ churchId: savedChurch.id, keyName: "currency", value: currency, public: "1" }).catch((): null => null);
        });

        const postInitPromises: Promise<unknown>[] = [];
        if (Environment.emailOnRegistration) {
          postInitPromises.push(TransactionalEmailHelper.sendTransactional(
            Environment.supportEmail,
            Environment.supportEmail,
            appName,
            null,
            "New Church Registration",
            "<h2>" + UserHelper.escapeHtml(church.name) + "</h2><h3>App: " + UserHelper.escapeHtml(appName || "unknown") + "</h3>"
          ));
        }
        if (Environment.hubspotKey) {
          postInitPromises.push(HubspotHelper.register(savedChurch.id, church.name, au.firstName, au.lastName, church.address1, church.city, church.state, church.zip, church.country, au.email, appName).catch(() => {}));
        }
        if (Environment.mauticUrl) {
          postInitPromises.push(MauticHelper.register(savedChurch.id, church.name, au.firstName, au.lastName, church.address1, church.city, church.state, church.zip, church.country, au.email, appName).catch(() => {}));
        }
        //fire and forget
        void Promise.all(postInitPromises).catch((e) => console.error("Post-registration sync failed", e));
        return church;
      }
    });
  }

  private async appendLogos(churches: Church[]) {
    const ids = ArrayHelper.getIds(churches, "id");
    const settings = await this.repos.setting.loadMulipleChurches(["favicon_400x400"], ids);
    settings.forEach((s) => {
      const church = ArrayHelper.getOne(churches, "id", s.churchId);
      if (church.settings === undefined) church.settings = [];
      church.settings.push(s);
    });
  }

  // Used by select church modal after registration.
  // if both values (churchId and subDomain) are found in body, churchId will have first preference.
  @httpPost("/select")
  public async select(req: express.Request<{}, {}, { churchId: string; subDomain: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au?.id) return this.json({ message: "Unauthorized" }, 401);
      // PersonHelper.claim needs an email to find or create the person; API keys authenticate without one.
      if (!au.email) return this.json({ message: "Selecting a church requires a signed-in user" }, 401);
      // Any signed-in user may join a live church here - this is the member self-signup path.
      // authz-exempt: selection grants nothing beyond the role-less membership /people/claim already hands out
      let { churchId } = req.body;
      if (req.body.subDomain && !churchId) {
        const selectedChurch: Church = await this.repos.church.loadBySubDomain(req.body.subDomain);
        if (!selectedChurch) return this.json({ message: "Church not found" }, 404);
        churchId = selectedChurch.id;
      }
      if (!churchId) return this.json({ message: "No church specified" }, 400);
      if (reservedPilot(churchId) !== inPilot()) return this.json({ message: "Church not found" }, 404);
      const store = demoStore();
      if (store?.sqliteDirectory) await reactivateChurch(store, churchId);
      return withDemoChurch(churchId, async () => {
        const userChurch = (await this.fetchChurchPermissions(au, churchId)) ?? (await this.joinAsMember(au, churchId));
        if (!userChurch) return this.json({ message: "Church not found" }, 404);
        if (localDirectory() && churchId !== "0") {
          // Selection rebuilds the JWT. Preserve the same global permissions as login.
          const global = await this.repos.rolePermission.loadUserPermissionInChurch(au.id, "0");
          for (const api of global?.apis || []) {
            const target = userChurch.apis.find(a => a.keyName === api.keyName);
            if (target) target.permissions.push(...api.permissions);
            else userChurch.apis.push(api);
          }
        }
        if (demoStore()?.current()?.sqlite) await UserHelper.replaceDomainAdminPermissions([userChurch]);
        // The membership claim is complete. Resolve the account and Everyone
        // grants independently, then sign only once both have succeeded.
        const [user] = await Promise.all([
          this.repos.user.load(au.id),
          EveryonePermissionHelper.apply([userChurch], this.repos)
        ]);
        if (demoStore()?.current()?.sqlite) {
          // The single-church lookup omits the reporting container that login
          // uses to qualify existing grants with the owning API in the JWT.
          if (!userChurch.apis.some((api) => api.keyName === "ReportingApi")) userChurch.apis.unshift({ keyName: "ReportingApi", permissions: [] });
          UserHelper.addAllReportingPermissions([userChurch]);
        }
        // Reuse a custom status resolved by Everyone in this same request.
        const data = await AuthenticatedUser.login([userChurch], user, true);
        return this.json(data.userChurches[0], 200);
      });
    });
  }

  private async appendPersonInfo(userChurch: LoginUserChurch, au: AuthenticatedUser, churchId: string) {
    const uc = (await PersonHelper.claim(au, churchId)).userChurch;
    const [p, groups] = await Promise.all([
      this.repos.person.load(uc.churchId, uc.personId),
      this.repos.group.loadAllForPerson(uc.personId)
    ]) as [Person, Group[]];
    if (p) {
      userChurch.person = {
        id: p.id,
        membershipStatus: p.membershipStatus,
        name: {
          first: p.name?.first || "",
          last: p.name?.last || ""
        }
      };
    }
    userChurch.groups = [];
    (groups || []).forEach((g) => userChurch.groups.push({ id: g.id, tags: g.tags, name: g.name, leader: false }));
  }

  // Holding no role in a church is a normal member state - login merges these in via ChurchRepo.loadForUser -
  // so selection falls back to a role-less user church rather than rejecting the join.
  private async joinAsMember(au: AuthenticatedUser, churchId: string): Promise<LoginUserChurch> {
    const church: Church = this.repos.church.convertToModel(await this.repos.church.loadById(churchId));
    if (!church || church.archivedDate) return null;
    const userChurch: LoginUserChurch = {
      church: {
        id: church.id,
        name: church.name,
        subDomain: church.subDomain,
        archivedDate: church.archivedDate,
        address1: church.address1,
        address2: church.address2,
        city: church.city,
        state: church.state,
        zip: church.zip,
        country: church.country
      },
      person: { id: "", membershipStatus: "" },
      apis: []
    };
    await this.appendPersonInfo(userChurch, au, churchId);
    return userChurch;
  }

  private async fetchChurchPermissions(au: AuthenticatedUser, churchId: string): Promise<LoginUserChurch> {
    const userChurch = await this.repos.rolePermission.loadUserPermissionInChurch(au.id, churchId);
    if (!userChurch) return null;
    await this.appendPersonInfo(userChurch, au, churchId);
    return userChurch;
  }
}
