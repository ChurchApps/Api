import { controller, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { GroupEmailOptOutHelper } from "../helpers/GroupEmailOptOutHelper.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { withDemoChurch } from "../../../shared/infrastructure/demo/ChurchStore.js";
import type { MembershipRepos } from "../helpers/ForeignRepos.js";

type UnsubscribeRequest = express.Request<{ churchId: string; personId: string; token: string }>;

const escapeHtml = (v: string) => (v || "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const page = (title: string, msg: string, extra = "") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>` +
  `<body style="font-family:sans-serif;max-width:480px;margin:60px auto;padding:0 20px;text-align:center;"><h2>${title}</h2><p style="color:#555;">${msg}</p>${extra}</body></html>`;
const button = (action: string, label: string) =>
  `<form method="post" action="?action=${action}"><button type="submit" style="background-color:#0288d1;border:0;border-radius:5px;color:white;cursor:pointer;font-size:16px;padding:10px 24px;">${label}</button></form>`;

// Pages behind the Unsubscribe link in group email. The signed token in the path is the authorization.
@controller("/messaging/unsubscribe")
export class UnsubscribeController extends MessagingBaseController {
  // Only asks: link scanners open every link in an email, so a GET must not change anything.
  // authz-exempt: signed token in the path
  @httpGet("/:churchId/:personId/:token")
  public async confirm(req: UnsubscribeRequest, res: express.Response): Promise<void> {
    await this.respond(req, res, async (church) => page("Unsubscribe?", `Stop getting group email from ${church}? You will still get receipts, reminders and account email.`, button("unsubscribe", "Unsubscribe")));
  }

  // The button on the page, and the one-click button in mail apps (no action in that request).
  // authz-exempt: signed token in the path
  @httpPost("/:churchId/:personId/:token")
  public async apply(req: UnsubscribeRequest, res: express.Response): Promise<void> {
    await this.respond(req, res, async (church) => {
      const resubscribe = req.query.action === "subscribe";
      // authz-exempt: respond has verified the signed token for this church and person
      if (!(await GroupEmailOptOutHelper.set(req.params.churchId, req.params.personId, resubscribe))) return null;
      return resubscribe
        ? page("You're subscribed", `You will get group email from ${church} again.`)
        : page("You're unsubscribed", `You won't get group email from ${church} any more.`, button("subscribe", "Subscribe again"));
    });
  }

  private async respond(req: UnsubscribeRequest, res: express.Response, action: (church: string) => Promise<string | null>): Promise<void> {
    // authz-exempt: nothing runs for this church until the signed token is verified below
    const { churchId, personId, token } = req.params;
    const expired = page("Link not valid", "This link is no longer valid. Reply to the email and ask to be taken off the list.");
    try {
      if (!GroupEmailOptOutHelper.verify(churchId, personId, token)) { res.status(400).send(expired); return; }
      const html = await withDemoChurch(churchId, async () => {
        const membership = await RepoManager.getRepos<MembershipRepos>("membership");
        const church = await membership.church.loadById(churchId);
        return action(escapeHtml(church?.name || "this church"));
      });
      res.status(html ? 200 : 404).send(html || expired);
    } catch (e) {
      console.error("[unsubscribe] failed:", e);
      res.status(500).send(page("Something went wrong", "Please try again in a few minutes."));
    }
  }
}
