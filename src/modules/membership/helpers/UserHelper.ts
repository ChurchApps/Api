import { Api, LoginUserChurch, RolePermission } from "../models/index.js";
import { Environment, permissionsList } from "./index.js";
import { Repos } from "../repositories/index.js";
import { ArrayHelper } from "@churchapps/apihelper";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { EveryonePermissionHelper } from "./EveryonePermissionHelper.js";

export class UserHelper {
  private static addAllPermissions(luc: LoginUserChurch) {
    permissionsList.forEach((perm) => {
      let api = ArrayHelper.getOne(luc.apis, "keyName", perm.apiName);
      if (api === null) {
        api = { keyName: perm.apiName, permissions: [] };
        luc.apis.push(api);
      }

      const existing = ArrayHelper.getOne(ArrayHelper.getAll(api.permissions, "contentType", perm.section), "action", perm.action);

      if (!existing) {
        const permission: RolePermission = { action: perm.action, contentType: perm.section, contentId: "" };
        api.permissions.push(permission);
      }
    });
  }

  public static addAllReportingPermissions(lucs: LoginUserChurch[]) {
    lucs.forEach((luc) => {
      this.addReportingPermissions(luc);
    });
  }


  private static addReportingPermissions(luc: LoginUserChurch) {
    const reportingApi = ArrayHelper.getOne(luc.apis, "keyName", "ReportingApi");
    if (reportingApi !== null) {
      luc.apis.forEach((api) => {
        if (api.keyName !== "ReportingApi") {
          api.permissions.forEach((perm: RolePermission) => {
            const reportingPermission = { ...perm, apiName: api.keyName };
            reportingApi.permissions.push(reportingPermission);
          });
        }
      });
    }
  }

  static async replaceDomainAdminPermissions(roleUserChurches: LoginUserChurch[]) {
    roleUserChurches.forEach((luc) => {
      luc.apis.forEach((api) => {
        if (api.keyName === "MembershipApi") {
          for (let i = api.permissions.length - 1; i >= 0; i--) {
            const perm = api.permissions[i];
            if (perm.contentType === "Domain" && perm.action === "Admin") {
              // Kept (normalized) next to the expanded set so checks can require a domain admin.
              api.permissions[i] = { action: "Admin", contentType: "Domain", contentId: "" };
              UserHelper.addAllPermissions(luc);
            }
          }
        }
      });
    });
  }

  // Resolves a user's permissions in one church with domain-admin, Everyone, and reporting
  // permissions expanded — the shape both JWT minting and API-key auth consume.
  static async loadExpandedPermissions(userId: string, churchId: string, repos: Repos, universal: Api[] = []): Promise<Api[]> {
    const luc = (await repos.rolePermission.loadUserPermissionInChurch(userId, churchId)) ?? ({ church: { id: churchId, name: "" }, person: { id: "" }, apis: [] } as LoginUserChurch);
    luc.church ??= { id: churchId, name: "" };
    if (!luc.person?.id && repos.userChurch?.loadByUserId && repos.person?.load) {
      const uc = await repos.userChurch.loadByUserId(userId, churchId);
      if (uc?.personId) {
        const p = await repos.person.load(churchId, uc.personId);
        if (p) luc.person = { id: p.id, membershipStatus: p.membershipStatus };
      }
    }
    if (universal.length) EveryonePermissionHelper.mergeApis(luc.apis, universal);
    await UserHelper.replaceDomainAdminPermissions([luc]);
    await EveryonePermissionHelper.apply([luc], repos);
    UserHelper.addAllReportingPermissions([luc]);
    return luc.apis;
  }

  static sendWelcomeEmail(email: string, code: string, _appName: string, _appUrl: string): Promise<void> {
    const appName = "ChurchApps";
    const appUrl = Environment.b1AdminRoot;

    const contents =
      "<h2>Welcome to " + appName + "</h2>" +
      "<p>Enter this verification code in the app to finish creating your account:</p>" +
      `<p style="font-size: 28px; font-weight: bold; letter-spacing: 6px; text-align: center; font-family: monospace; padding: 16px; background: #f3f4f6; border-radius: 6px;">${code}</p>` +
      "<p style=\"color: #6b7280; font-size: 14px;\">This code expires in 15 minutes. If you did not request an account, you can safely ignore this email.</p>";
    return TransactionalEmailHelper.sendTransactional(Environment.supportEmail, email, appName, appUrl, "Welcome to " + appName + ".", contents);
  }

  static sendInviteEmail(email: string, personName: string, contextName: string, churchName: string, loginLink: string, actionLabel: string, inviterEmail?: string): Promise<void> {
    const appName = churchName || "ChurchApps";
    const appUrl = Environment.b1AdminRoot;
    const subject = "You've been added to " + contextName.replace(/[\r\n]/g, " ");
    const contents =
      "<h2>Hello " + this.escapeHtml(personName) + ",</h2>" +
      "<p>You have been added to <strong>" + this.escapeHtml(contextName) + "</strong> at " + this.escapeHtml(appName) + ".</p>" +
      "<p>Click the button below to " + actionLabel.toLowerCase() + " and get started.</p>" +
      `<p><a href="${appUrl}${loginLink}" class="btn btn-primary">${actionLabel}</a></p>` +
      (actionLabel === "Set Your Password" ? "<p style=\"color: #6b7280; font-size: 14px;\">This link expires in 7 days.</p>" : "");
    return TransactionalEmailHelper.sendTransactional(Environment.supportEmail, email, appName, appUrl, subject, contents, "EmailTemplate.html", inviterEmail || undefined);
  }

  public static escapeHtml(value: string): string {
    return (value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  static sendForgotEmail(email: string, code: string, _appName: string, _appUrl: string): Promise<void> {
    const appName = "ChurchApps";
    const appUrl = Environment.b1AdminRoot;

    const contents =
      "<h2>Reset Password</h2>" +
      "<p>Enter this verification code in the app to reset your password:</p>" +
      `<p style="font-size: 28px; font-weight: bold; letter-spacing: 6px; text-align: center; font-family: monospace; padding: 16px; background: #f3f4f6; border-radius: 6px;">${code}</p>` +
      "<p style=\"color: #6b7280; font-size: 14px;\">This code expires in 15 minutes. If you did not request a password reset, you can safely ignore this email.</p>";
    return TransactionalEmailHelper.sendTransactional(Environment.supportEmail, email, appName, appUrl, appName + " Password Reset", contents);
  }

  static sendLoginCodeEmail(email: string, code: string): Promise<void> {
    const appName = "ChurchApps";
    const appUrl = Environment.b1AdminRoot;

    const contents =
      "<h2>Sign-in Code</h2>" +
      "<p>Enter this code in the app to sign in:</p>" +
      `<p style="font-size: 28px; font-weight: bold; letter-spacing: 6px; text-align: center; font-family: monospace; padding: 16px; background: #f3f4f6; border-radius: 6px;">${code}</p>` +
      "<p style=\"color: #6b7280; font-size: 14px;\">This code expires in 10 minutes and works once. If you did not try to sign in, you can safely ignore this email.</p>";
    return TransactionalEmailHelper.sendTransactional(Environment.supportEmail, email, appName, appUrl, appName + " Sign-in Code", contents);
  }

  static sendEmailChangeCode(email: string, code: string): Promise<void> {
    const appName = "ChurchApps";
    const appUrl = Environment.b1AdminRoot;

    const contents =
      "<h2>Confirm Your New Email</h2>" +
      "<p>Enter this code in the app to start signing in with this address:</p>" +
      `<p style="font-size: 28px; font-weight: bold; letter-spacing: 6px; text-align: center; font-family: monospace; padding: 16px; background: #f3f4f6; border-radius: 6px;">${code}</p>` +
      "<p style=\"color: #6b7280; font-size: 14px;\">This code expires in 15 minutes. If you did not ask to change your email, ignore this message and don't share the code with anyone.</p>";
    return TransactionalEmailHelper.sendTransactional(Environment.supportEmail, email, appName, appUrl, appName + " Email Change Code", contents);
  }
}
