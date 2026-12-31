import type { RecurringEventSource } from "../helpers/RecurrenceHelper.js";
import { RepoManager } from "../infrastructure/RepoManager.js";
import { civilDate, civilISO, CivilOccurrence } from "../helpers/CivilDate.js";
import { FormFileRules, FORM_FILE_CONTENT_TYPE, FORM_FILE_MAX_BYTES } from "../helpers/FormFileRules.js";
import { ChatFileRules, CHAT_FILE_CONTENT_TYPE } from "../helpers/ChatFileRules.js";
import type { Repos as ContentRepos } from "../../modules/content/repositories/index.js";
import type { ContentDatabase } from "../../modules/content/db/DatabaseTypes.js";
import type { RegistrationCharge, RegistrationCreditResult } from "../../modules/content/helpers/RegistrationCreditHelper.js";
import type express from "express";
import type { PresignedPostData } from "@churchapps/apihelper";
import type { Event, EventBooking, EventRsvp, File, Link, Registration, RegistrationMember } from "../../modules/content/models/index.js";
import type { PersonMerge, PersonMergeCounts } from "../infrastructure/PersonReferenceMover.js";

// Gateway: the only seam through which other modules read content data.
export interface ContentModuleGateway {
  loadRegistrationsByPerson(churchId: string, personId: string): Promise<Registration[]>;
  loadRegistrationMembersByPerson(churchId: string, personId: string): Promise<RegistrationMember[]>;
  loadEventRsvpsByPerson(churchId: string, personId: string): Promise<EventRsvp[]>;
  loadEventBookingsByPerson(churchId: string, personId: string): Promise<EventBooking[]>;
  // Documents and links kept on the person's record (files.contentType "person", links.category "personLink").
  loadPersonDocuments(churchId: string, personId: string): Promise<{ files: File[]; links: Link[] }>;
  loadEvent(churchId: string, eventId: string): Promise<Event | null>;
  // Events of a group that collect registration answers through a form.
  loadEventsForGroup(churchId: string, groupId: string): Promise<{ id: string; title: string; start: Date; groupId: string; formId: string }[]>;
  // Expand a recurring event's occurrences in the window to civil-local dates.
  expandEventOccurrences(event: RecurringEventSource, from: Date, to: Date): Promise<CivilOccurrence[]>;
  // Cascade-delete all content owned by a non-primary site (membership calls this on site delete).
  deleteSiteContent(churchId: string, siteId: string): Promise<void>;
  // "File Upload" form answers, kept privately in the church's connected Google Drive, Dropbox or OneDrive (FormFileStorage).
  // null when the church has no eligible storage connected.
  getFormUploadUrl(churchId: string, key: string, mimeType: string, size: number, origin?: string): Promise<PresignedPostData | null>;
  // Finds the uploaded object by key and checks its size and first bytes; a bad file is removed.
  verifyFormUpload(churchId: string, key: string, fileName: string): Promise<FormUploadCheck>;
  saveFormFile(churchId: string, submissionId: string, key: string, fileName: string, verified: VerifiedFormUpload): Promise<void>;
  getFormFileUrl(churchId: string, submissionId: string, questionId: string): Promise<string | null>;
  deleteFormFiles(churchId: string, submissionId: string, questionId?: string): Promise<void>;
  // Rate limit for signed-out uploads: per IP and per form. false when either bucket is full.
  consumeFormUploadRate(req: express.Request, formId: string): Promise<boolean>;
  // Chat attachments (ChatFileRules), in the same connected storage. On Google Drive they are shared by link, because
  // members cannot open the church's private Drive files; the caller checks who may read the conversation.
  getChatUploadUrl(churchId: string, key: string, mimeType: string, size: number, origin?: string): Promise<PresignedPostData | null>;
  verifyChatUpload(churchId: string, key: string, fileName: string): Promise<FormUploadCheck>;
  saveChatFile(churchId: string, conversationId: string, key: string, fileName: string, verified: VerifiedFormUpload): Promise<File>;
  loadChatFile(churchId: string, fileId: string): Promise<File | null>;
  getChatFileUrl(file: File): Promise<string | null>;
  // All of a conversation's files, or only the given ids and only those the given person uploaded.
  deleteChatFiles(churchId: string, conversationId: string, fileIds?: string[], uploaderPersonId?: string): Promise<void>;
  consumeChatUploadRate(personId: string): Promise<boolean>;
  // Credits an online payment to its registration, once however often it is reported, and finishes the sign-up it paid for.
  creditRegistrationPayment(churchId: string, charge: RegistrationCharge): Promise<RegistrationCreditResult>;
  hasRegistrationPayment(churchId: string, transactionIds: string[]): Promise<boolean>;
  // Person merge: repoints every content row from the removed person to the kept one. Runs in the merge's transaction.
  mergePerson(merge: PersonMerge, households?: { winner: string; loser: string }): Promise<PersonMergeCounts>;
}

export interface VerifiedFormUpload { provider: string; externalId: string; size: number }
export type FormUploadCheck = VerifiedFormUpload | { error: "storage_not_connected" | "file_not_found" | "invalid_file" };

class ContentModuleGatewayDb implements ContentModuleGateway {
  private async repos() {
    return RepoManager.getRepos<ContentRepos>("content");
  }

  public async loadRegistrationsByPerson(churchId: string, personId: string) {
    return (await this.repos()).registration.loadForPerson(churchId, personId);
  }

  // Lazy-load so importers of this gateway don't transitively pull Environment at module scope.
  private async db() {
    const { KyselyPool } = await import("../infrastructure/KyselyPool.js");
    return KyselyPool.getDb<ContentDatabase>("content");
  }

  public async loadRegistrationMembersByPerson(churchId: string, personId: string) {
    return (await this.db()).selectFrom("registrationMembers").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async loadEventRsvpsByPerson(churchId: string, personId: string) {
    return (await this.db()).selectFrom("eventRsvps").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async loadEventBookingsByPerson(churchId: string, personId: string) {
    return (await this.db()).selectFrom("eventBookings").selectAll()
      .where("churchId", "=", churchId)
      .where("requestedBy", "=", personId)
      .execute();
  }

  public async loadPersonDocuments(churchId: string, personId: string) {
    const db = await this.db();
    const [files, links] = await Promise.all([
      db.selectFrom("files").select(["id", "fileName", "fileType", "size", "dateModified"]).where("churchId", "=", churchId).where("contentType", "=", "person").where("contentId", "=", personId).execute(),
      db.selectFrom("links").select(["id", "text", "url"]).where("churchId", "=", churchId).where("category", "=", "personLink").where("linkData", "=", personId).execute()
    ]);
    return { files: files as File[], links: links as Link[] };
  }

  public async loadEvent(churchId: string, eventId: string) {
    const row = await (await this.db()).selectFrom("events").selectAll()
      .where("churchId", "=", churchId)
      .where("id", "=", eventId)
      .executeTakeFirst();
    return row ?? null;
  }

  public async loadEventsForGroup(churchId: string, groupId: string) {
    return (await this.db()).selectFrom("events").select(["id", "title", "start", "groupId", "formId"])
      .where("churchId", "=", churchId)
      .where("groupId", "=", groupId)
      .where("formId", "is not", null)
      .where("formId", "<>", "")
      .orderBy("start", "desc")
      .execute();
  }

  public async expandEventOccurrences(event: RecurringEventSource, from: Date, to: Date): Promise<CivilOccurrence[]> {
    const { RecurrenceHelper } = await import("../helpers/RecurrenceHelper.js");
    const occurrences = RecurrenceHelper.getOccurrences(event, from, to);
    return occurrences.map(({ start }) => ({ startLocalDate: civilDate(start), startLocalISO: civilISO(start) }));
  }

  public async deleteSiteContent(churchId: string, siteId: string): Promise<void> {
    // Guard: '' is the primary/shared sentinel — never cascade it.
    if (!siteId) throw new Error("deleteSiteContent requires a non-empty siteId");
    // Lazy-load so importers of this gateway don't transitively pull Environment at module scope.
    const { KyselyPool } = await import("../infrastructure/KyselyPool.js");
    const pool = KyselyPool.getDb<ContentDatabase>("content");

    // Destructive multi-table cascade — one transaction so a mid-sequence failure rolls back cleanly.
    await pool.transaction().execute(async (db) => {
      // 1. Pages owned by the site → their sections/elements/history/posts.
      const pageRows = await db.selectFrom("pages").select("id").where("churchId", "=", churchId).where("siteId", "=", siteId).execute();
      const pageIds = pageRows.map((r) => r.id);
      if (pageIds.length > 0) {
        const sectionRows = await db.selectFrom("sections").select("id").where("churchId", "=", churchId).where("pageId", "in", pageIds).execute();
        const sectionIds = sectionRows.map((r) => r.id);
        if (sectionIds.length > 0) {
          await db.deleteFrom("elements").where("churchId", "=", churchId).where("sectionId", "in", sectionIds).execute();
          await db.deleteFrom("sections").where("churchId", "=", churchId).where("id", "in", sectionIds).execute();
        }
        await db.deleteFrom("pageHistory").where("churchId", "=", churchId).where("pageId", "in", pageIds).execute();
        await db.deleteFrom("pages").where("churchId", "=", churchId).where("id", "in", pageIds).execute();
      }

      // 2. Blocks owned by the site → their sections/elements/history.
      const blockRows = await db.selectFrom("blocks").select("id").where("churchId", "=", churchId).where("siteId", "=", siteId).execute();
      const blockIds = blockRows.map((r) => r.id);
      if (blockIds.length > 0) {
        const blockSectionRows = await db.selectFrom("sections").select("id").where("churchId", "=", churchId).where("blockId", "in", blockIds).execute();
        const blockSectionIds = blockSectionRows.map((r) => r.id);
        await db.deleteFrom("elements").where("churchId", "=", churchId)
          .where((eb) => eb.or([
            eb("blockId", "in", blockIds),
            eb("sectionId", "in", blockSectionIds.length > 0 ? blockSectionIds : [""])
          ])).execute();
        if (blockSectionIds.length > 0) {
          await db.deleteFrom("sections").where("churchId", "=", churchId).where("id", "in", blockSectionIds).execute();
        }
        await db.deleteFrom("pageHistory").where("churchId", "=", churchId).where("blockId", "in", blockIds).execute();
        await db.deleteFrom("blocks").where("churchId", "=", churchId).where("id", "in", blockIds).execute();
      }

      // 3. Site-scoped links + globalStyles.
      await db.deleteFrom("links").where("churchId", "=", churchId).where("siteId", "=", siteId).execute();
      await db.deleteFrom("globalStyles").where("churchId", "=", churchId).where("siteId", "=", siteId).execute();
    });
  }

  private async formFiles() {
    const [{ FormFileStorage }, { StorageResolver }] = await Promise.all([
      import("../../modules/content/helpers/FormFileStorage.js"),
      import("../../modules/content/helpers/StorageResolver.js")
    ]);
    return { FormFileStorage, StorageResolver, repos: await this.repos() };
  }

  private async connectedUploadUrl(churchId: string, key: string, mimeType: string, size: number, origin?: string) {
    const { FormFileStorage, repos } = await this.formFiles();
    const storage = await FormFileStorage.resolve(repos.storageProvider, churchId);
    if (!storage) return null;
    return storage.provider.getPrivateUploadUrl(key, mimeType, size, { origin });
  }

  private async verifyConnectedUpload(churchId: string, key: string, fileName: string, shareByLink: boolean): Promise<FormUploadCheck> {
    const { FormFileStorage, repos } = await this.formFiles();
    const storage = await FormFileStorage.resolve(repos.storageProvider, churchId);
    if (!storage) return { error: "storage_not_connected" };
    const info = await storage.provider.getPrivateFileInfo(key);
    if (!info) return { error: "file_not_found" };
    const valid = info.size > 0 && info.size <= FORM_FILE_MAX_BYTES && FormFileRules.checkMagic(await storage.provider.readStart(info.externalId, 8), fileName);
    if (!valid) {
      await storage.provider.remove(info.externalId);
      return { error: "invalid_file" };
    }
    if (shareByLink && storage.name === "googledrive") await storage.provider.confirmUpload(info.externalId);
    return { provider: storage.name, externalId: info.externalId, size: info.size };
  }

  private async saveConnectedFile(contentType: string, churchId: string, contentId: string, key: string, fileName: string, verified: VerifiedFormUpload) {
    const { repos } = await this.formFiles();
    return repos.file.save({
      churchId,
      contentType,
      contentId,
      fileName,
      contentPath: key,
      fileType: FormFileRules.mimeTypeFor(fileName),
      size: verified.size,
      provider: verified.provider,
      externalId: verified.externalId
    });
  }

  private async deleteConnectedFiles(churchId: string, contentType: string, contentId: string, matches: (file: File) => boolean) {
    const { StorageResolver, repos } = await this.formFiles();
    const files = await repos.file.loadForContent(churchId, contentType, contentId);
    for (const file of files.filter(matches)) {
      try {
        const storage = await StorageResolver.forFile(repos.storageProvider, file);
        if (storage && file.externalId) await storage.provider.remove(file.externalId);
      } catch (e) {
        console.error("Connected storage file removal failed (row deleted anyway):", e);
      }
      await repos.file.delete(churchId, file.id);
    }
  }

  public async getFormUploadUrl(churchId: string, key: string, mimeType: string, size: number, origin?: string) {
    return this.connectedUploadUrl(churchId, key, mimeType, size, origin);
  }

  public async verifyFormUpload(churchId: string, key: string, fileName: string) {
    return this.verifyConnectedUpload(churchId, key, fileName, false);
  }

  public async saveFormFile(churchId: string, submissionId: string, key: string, fileName: string, verified: VerifiedFormUpload) {
    await this.saveConnectedFile(FORM_FILE_CONTENT_TYPE, churchId, submissionId, key, fileName, verified);
  }

  public async getFormFileUrl(churchId: string, submissionId: string, questionId: string) {
    const { StorageResolver, repos } = await this.formFiles();
    const files = await repos.file.loadForContent(churchId, FORM_FILE_CONTENT_TYPE, submissionId);
    const file = files.find((f) => FormFileRules.questionIdOf(f.contentPath) === questionId);
    if (!file?.externalId) return null;
    const storage = await StorageResolver.forFile(repos.storageProvider, file);
    const provider = storage?.provider as { getPrivateOpenUrl?: (id: string) => Promise<string | null> } | undefined;
    return provider?.getPrivateOpenUrl ? provider.getPrivateOpenUrl(file.externalId) : null;
  }

  public async deleteFormFiles(churchId: string, submissionId: string, questionId?: string) {
    await this.deleteConnectedFiles(churchId, FORM_FILE_CONTENT_TYPE, submissionId, (f) => !questionId || FormFileRules.questionIdOf(f.contentPath) === questionId);
  }

  public async getChatUploadUrl(churchId: string, key: string, mimeType: string, size: number, origin?: string) {
    return this.connectedUploadUrl(churchId, key, mimeType, size, origin);
  }

  public async verifyChatUpload(churchId: string, key: string, fileName: string) {
    return this.verifyConnectedUpload(churchId, key, fileName, true);
  }

  public async saveChatFile(churchId: string, conversationId: string, key: string, fileName: string, verified: VerifiedFormUpload) {
    return this.saveConnectedFile(CHAT_FILE_CONTENT_TYPE, churchId, conversationId, key, fileName, verified);
  }

  public async loadChatFile(churchId: string, fileId: string) {
    const file = await (await this.repos()).file.load(churchId, fileId);
    return file?.contentType === CHAT_FILE_CONTENT_TYPE ? file : null;
  }

  public async getChatFileUrl(file: File) {
    if (!file.externalId) return null;
    const { StorageResolver, repos } = await this.formFiles();
    const storage = await StorageResolver.forFile(repos.storageProvider, file);
    return (await storage?.provider.getDownloadUrl?.(file.externalId)) ?? null;
  }

  public async deleteChatFiles(churchId: string, conversationId: string, fileIds?: string[], uploaderPersonId?: string) {
    await this.deleteConnectedFiles(churchId, CHAT_FILE_CONTENT_TYPE, conversationId, (f) =>
      (!fileIds || fileIds.includes(f.id)) && (!uploaderPersonId || ChatFileRules.uploaderOf(f.contentPath) === uploaderPersonId));
  }

  public async consumeChatUploadRate(personId: string) {
    const { AnonymousRateLimiter } = await import("../../modules/content/helpers/AnonymousRateLimiter.js");
    return AnonymousRateLimiter.consume([AnonymousRateLimiter.keyBucket("chatUpload", personId, 60)]);
  }

  public async creditRegistrationPayment(churchId: string, charge: RegistrationCharge): Promise<RegistrationCreditResult> {
    const { RegistrationCreditHelper } = await import("../../modules/content/helpers/RegistrationCreditHelper.js");
    const repos = await RepoManager.getRepos<ContentRepos>("content");
    const { result, registration } = await RegistrationCreditHelper.credit(repos, churchId, charge);
    if (result === "credited" && charge.kind === "signup") await RegistrationCreditHelper.completeSignup(repos, churchId, registration);
    return result;
  }

  // Whether any of these gateway transactions paid for a registration.
  public async hasRegistrationPayment(churchId: string, transactionIds: string[]): Promise<boolean> {
    if (transactionIds.length === 0) return false;
    const row = await (await this.db()).selectFrom("registrationPayments").select("id")
      .where("churchId", "=", churchId)
      .where("transactionId", "in", transactionIds)
      .where("kind", "=", "charge")
      .executeTakeFirst();
    return !!row;
  }

  public async consumeFormUploadRate(req: express.Request, formId: string) {
    const { AnonymousRateLimiter } = await import("../../modules/content/helpers/AnonymousRateLimiter.js");
    return AnonymousRateLimiter.consume([AnonymousRateLimiter.ipBucket(req, "formUpload", 20), AnonymousRateLimiter.keyBucket("formUpload", formId, 200)]);
  }

  public async mergePerson(merge: PersonMerge, households?: { winner: string; loser: string }) {
    const { mergeContentPerson } = await import("../../modules/content/helpers/PersonMerge.js");
    return mergeContentPerson(merge, households);
  }
}

let _instance: ContentModuleGateway;
export const getContentModuleGateway = (): ContentModuleGateway => (_instance ??= new ContentModuleGatewayDb());
