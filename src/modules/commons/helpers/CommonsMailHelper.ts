import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { Asset, Report, Submission } from "../models/index.js";
import type { User } from "../../membership/models/index.js";
import type { Repos as MembershipRepos } from "../../membership/repositories/Repos.js";

const APP = "WorshipCommons";

// {songselect} is replaced with a SongSelect search URL for the submission's title.
const REJECT_REASONS: Record<string, string> = {
  quality: "It didn't meet the library's quality bar.",
  duplicate: "It looks like a duplicate of something already in the library.",
  licensing: "We couldn't confirm the licensing for this work.",
  ccli: 'This appears to be a song in the CCLI catalog, which cannot be released here. If it is licensed through CCLI, churches can find it on SongSelect: <a href="{songselect}">{songselect}</a>',
  ai: "The words or melody appear to be AI-generated. WorshipCommons only accepts songs written by people; AI-assisted recordings of a human-written song are fine.",
  offtopic: "It isn't a fit for the WorshipCommons library.",
  incomplete: "The submission was missing required information or files.",
  other: "A reviewer decided not to add it at this time."
};

const RESOLUTION_TEXT: Record<string, string> = {
  upheld: "We agreed with your report and acted on it.",
  dismissed: "We reviewed it and decided no action was needed.",
  duplicate: "We had already received this report and it is being handled there."
};

function reportedTitle(report: Report): string {
  return esc((report.contentText || "").trim()) || "the content you reported";
}

function rawTitle(sub: Submission): string {
  return (sub.payload?.name || "").trim() || "your submission";
}

function titleOf(sub: Submission): string {
  return esc(rawTitle(sub));
}

/** Reviewer notes, reasons, titles and file names are user text; the templates around them are ours. */
function esc(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// "your correction to <title>" for changes to a published song; a new song is just its title
const TYPE_PHRASES: Record<string, string> = { translation: "your translation", arrangement: "your arrangement", correction: "your correction to", additionalFile: "your file for", removal: "your removal request for" };

function whatOf(sub: Submission): string {
  const title = titleOf(sub);
  const phrase = TYPE_PHRASES[sub.type || ""];
  if (!phrase) return title;
  return sub.type === "translation" || sub.type === "arrangement" ? `${phrase} (${title})` : `${phrase} ${title}`;
}

function capitalize(v: string): string {
  return v ? `${v[0].toUpperCase()}${v.slice(1)}` : v;
}

function songSelectUrl(title: string): string {
  return `https://songselect.ccli.com/search/results?SearchText=${encodeURIComponent(title)}`;
}

function siteRoot(): string {
  return (Environment.worshipCommonsRoot || "").replace(/\/$/, "");
}

export class CommonsMailHelper {
  /** The four decisions a submitter hears about: received, approved, changes requested, rejected. */
  static notifyReceived(sub: Submission): Promise<void> {
    const what = whatOf(sub);
    return this.submitterMail(sub, `We received ${what}`, [`<p>We received <strong>${what}</strong> and a human reviewer will look at it, usually within a few days.</p>`]);
  }

  static notifyApproved(sub: Submission, assetId: string, declined: { name: string; reason: string }[] = []): Promise<void> {
    const title = titleOf(sub);
    const root = siteRoot();
    if (sub.type === "removal") return this.submitterMail(sub, `Your removal request for ${title} was approved`, [`<p><strong>${title}</strong> is no longer listed in the library. Its page and history are kept, so a reviewer can bring it back if you change your mind.</p>`]);
    const what = capitalize(whatOf(sub));
    const link = `<p><a href="${root}/songs/${assetId}">${root}/songs/${assetId}</a></p>`;
    const typed = !!TYPE_PHRASES[sub.type || ""];
    const paragraphs = [typed ? `<p>${what} is now live in the library.</p>${link}` : `<p><strong>${title}</strong> is now in the library.</p>${link}`];
    if (declined.length) paragraphs.push(`<p>Not included this time:</p><ul>${declined.map((d) => `<li><strong>${esc(d.name)}</strong> — ${esc(d.reason)}</li>`).join("")}</ul>`);
    return this.submitterMail(sub, typed ? `${what} was approved` : `${title} is live on WorshipCommons`, paragraphs);
  }

  static notifyChangesRequested(sub: Submission, note: string): Promise<void> {
    const what = whatOf(sub);
    const root = siteRoot();
    const id = encodeURIComponent(sub.id || "");
    // same place My songs' Continue button goes: new packages reopen in the wizard, changes to a live song on its edit page
    const draft = TYPE_PHRASES[sub.type || ""] && sub.type !== "translation" && sub.type !== "arrangement" ? `${root}/songs/${encodeURIComponent(sub.assetId || "")}/edit?draft=${id}` : `${root}/upload?draft=${id}`;
    return this.submitterMail(sub, `Changes requested: ${what}`, [
      `<p>A reviewer looked at <strong>${what}</strong> and asked for changes before it goes live:</p>`,
      `<p>${esc(note.trim())}</p>`,
      `<p>It is back in your drafts. Open it, make the changes, and send it again:</p>`,
      `<p><a href="${draft}">${draft}</a></p>`
    ]);
  }

  static notifyRejected(sub: Submission, reason: string, note?: string): Promise<void> {
    const title = titleOf(sub);
    const what = whatOf(sub);
    const why = (REJECT_REASONS[reason] || REJECT_REASONS.other).replace(/\{songselect\}/g, songSelectUrl(rawTitle(sub)));
    const paragraphs = [TYPE_PHRASES[sub.type || ""] ? `<p>A reviewer decided not to apply <strong>${what}</strong>.</p><p>${why}</p>` : `<p><strong>${title}</strong> didn't make the WorshipCommons library.</p><p>${why}</p>`];
    if (note?.trim()) paragraphs.push(`<p>${esc(note.trim())}</p>`);
    return this.submitterMail(sub, `An update on ${what}`, paragraphs);
  }

  /** One mail per writer listing the idle drafts about to be deleted. False when it did not go out, so the drafts are kept. */
  static async notifyDraftsExpiring(userId: string, drafts: Submission[], days: number): Promise<boolean> {
    const link = `${siteRoot()}/my-songs`;
    const one = drafts.length === 1;
    const subject = one ? `Your draft ${titleOf(drafts[0])} will be deleted in about ${days} days` : `${drafts.length} of your drafts will be deleted in about ${days} days`;
    const list = `<ul>${drafts.map((d) => `<li><strong>${titleOf(d)}</strong></li>`).join("")}</ul>`;
    const body = `<p>${one ? "This WorshipCommons draft has" : "These WorshipCommons drafts have"} not been changed in a while:</p>${list}<p>To keep ${one ? "it" : "them"}, open ${one ? "it" : "each one"} and make a change, or send it for review. Otherwise ${one ? "the draft and its" : "the drafts and their"} uploaded files will be deleted in about ${days} days.</p><p><a href="${link}">${link}</a></p><p>Questions? Email ${Environment.supportEmail}.</p>`;
    return this.mailWriter(userId, subject, body);
  }

  /** One shape for every decision mail: the decision, then where to track it and who to ask. */
  private static async submitterMail(sub: Submission, subject: string, paragraphs: string[]): Promise<void> {
    const root = siteRoot();
    const body = [...paragraphs, `<p>Track it at <a href="${root}/my-songs">${root}/my-songs</a>.</p>`, `<p>Questions? Email ${Environment.supportEmail}.</p>`].join("");
    await this.mailWriter(sub.submittedBy, subject, body);
  }

  static async notifyReviewerDigest(pending: number, stale = 0): Promise<void> {
    if (pending <= 0 || !Environment.supportEmail) return;
    const link = `${(Environment.b1AdminRoot || "").replace(/\/$/, "")}/admin?tab=commons`;
    const staleBit = stale > 0 ? ` (${stale} older than 72 hours)` : "";
    const subject = `${pending} WorshipCommons submissions waiting`;
    const contents = `<p>${pending} WorshipCommons submissions waiting${staleBit}.</p><p><a href="${link}">${link}</a></p>`;
    try {
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, APP, Environment.worshipCommonsRoot || "", subject, contents);
    } catch (e) {
      console.error("[CommonsMailHelper] reviewer digest failed:", e);
    }
  }

  /** Reporters may be anonymous, so these go to the address on the report itself. */
  static async notifyReportReceived(report: Report): Promise<void> {
    await this.mailTo(report.email, `We received your report (${report.id})`, `<p>We received your report about <strong>${reportedTitle(report)}</strong>.</p><p>Your reference is <strong>${report.id}</strong>. A reviewer will look at it and email you when it is resolved.</p><p>Questions? Email ${Environment.supportEmail}.</p>`);
  }

  static async notifyReportResolved(report: Report, resolution: string): Promise<void> {
    const what = RESOLUTION_TEXT[resolution] || RESOLUTION_TEXT.dismissed;
    let body = `<p>Your report about <strong>${reportedTitle(report)}</strong> (reference <strong>${report.id}</strong>) is resolved.</p><p>${what}</p>`;
    if (report.resolutionNote?.trim()) body += `<p>${esc(report.resolutionNote.trim())}</p>`;
    body += `<p>Questions? Email ${Environment.supportEmail}.</p>`;
    await this.mailTo(report.email, `Your report (${report.id}) is resolved`, body);
  }

  /** Every publisher of a song taken down by a report — reply-to-counter-notice is the appeal path. */
  static async notifyTakedown(asset: Asset, report: Report, publisherIds: (string | undefined)[] = [asset.publisherUserId]): Promise<void> {
    const title = esc((asset.name || "").trim()) || "your song";
    const why = report.reason === "copyright" ? "a copyright report" : "a policy report";
    for (const id of publisherIds) await this.mailWriter(id, `${title} was taken down from WorshipCommons`, `<p><strong>${title}</strong> is no longer available on WorshipCommons after ${why}.</p><p>If you believe this is a mistake, reply to this email with a counter-notice explaining why you have the right to publish it.</p><p>Questions? Email ${Environment.supportEmail}.</p>`);
  }

  /** Instant internal ping so the team sees each new submission the moment it lands. */
  static async notifySubmittedInternal(title: string): Promise<void> {
    try {
      const safe = title.replace(/</g, "&lt;");
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, APP, Environment.worshipCommonsRoot || "", `New WorshipCommons submission: ${safe}`, `<p><strong>${safe}</strong> was just submitted for review.</p><p>It is waiting in the review queue.</p>`);
    } catch (e) {
      console.error("[CommonsMailHelper] internal submission ping failed:", e);
    }
  }

  /** Support hears about writer activity that usually means a fake account or gamed numbers. */
  static async notifyWriterFlag(email: string, name: string, what: string): Promise<void> {
    try {
      const who = esc(name ? `${name} (${email})` : email);
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, APP, Environment.worshipCommonsRoot || "", `WorshipCommons writer flagged: ${who}`, `<p><strong>${who}</strong> had ${esc(what)}.</p><p>This often means a fake account or gamed numbers. Their milestone emails are on hold until the Mautic flag tag is removed.</p>`);
    } catch (e) {
      console.error("[CommonsMailHelper] writer flag ping failed:", e);
    }
  }

  /** True once the mail was handed off. */
  private static async mailWriter(userId: string | undefined, subject: string, contents: string): Promise<boolean> {
    try {
      if (!userId) return false;
      const repos = await RepoManager.getRepos<MembershipRepos>("membership");
      const users: User[] = await repos.user.loadByIds([userId]);
      return await this.mailTo(users?.[0]?.email, subject, contents);
    } catch (e) {
      console.error("[CommonsMailHelper] writer email failed:", e);
      return false;
    }
  }

  private static async mailTo(email: string | undefined, subject: string, contents: string): Promise<boolean> {
    try {
      if (!email) return false;
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, email, APP, Environment.worshipCommonsRoot || "", subject, contents);
      return true;
    } catch (e) {
      console.error("[CommonsMailHelper] email failed:", e);
      return false;
    }
  }
}
