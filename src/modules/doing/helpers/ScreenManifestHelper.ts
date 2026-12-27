import crypto from "crypto";
import { navigateToPath, ContentProviderAuthData, InstructionItem, Instructions } from "@churchapps/content-providers";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { slowRequestThreshold } from "../../../shared/helpers/SlowRequestLogger.js";
import { Plan, PlanItem, PlanType, PlaylistItem, ScheduleEntry, ScreenGroup } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import { CustomProviderResolver } from "./CustomProviderResolver.js";
import { ProviderAuthHelper } from "./ProviderAuthHelper.js";
import { ProviderDirectLink } from "./ProviderDirectLink.js";
import { ScreenScheduleHelper } from "./ScreenScheduleHelper.js";
import { SignageFeedHelper, SignageFile } from "./SignageFeedHelper.js";

export interface ManifestItem {
  cacheKey: string;
  // Changes when the file behind an unchanged address is replaced. cacheKey stays the same, so older TVs are unaffected.
  version?: string;
  title: string;
  mediaType: "video" | "image" | "audio";
  seconds: number;
  loopVideo: boolean;
  thumbnail?: string;
  url?: string;
  headers?: Record<string, string>;
  expiresAt?: string;
  resolve: "url" | "lan";
  providerId?: string;
  providerPath?: string;
  fileId?: string;
}

export interface ManifestOccurrence {
  id: string;
  title: string;
  start: string;
  end: string;
  endBehavior: string;
  items: ManifestItem[];
  // What the entry points at, so a TV only reuses its saved files for the same content.
  source?: string;
  // Some or all of the content could not be looked up; the TV keeps what it already has.
  unresolved?: boolean;
}

export interface ScreenManifest {
  timeZone: string;
  screenGroupName: string;
  generatedAt: string;
  rev: string;
  validUntil: string;
  fallbackTitle: string | null;
  fallback: ManifestItem[] | null;
  occurrences: ManifestOccurrence[];
  // Set when a provider could not be reached. TVs that don't handle `unresolved` need this to know not to drop files.
  incomplete?: boolean;
}

interface EntryContent {
  title: string;
  items: ManifestItem[];
  // A lookup failed, as opposed to the content being empty.
  failed?: boolean;
  // The plan currently behind a plan type, which changes every week.
  planId?: string;
}

interface ProviderFile {
  id?: string;
  title?: string;
  mediaType?: "video" | "image" | "audio";
  thumbnail?: string;
  url?: string;
  seconds?: number;
  loopVideo?: boolean;
}

interface Provider {
  readonly name?: string;
  readonly requiresAuth: boolean | (() => boolean);
  browse?(path?: string | null, auth?: ContentProviderAuthData | null): Promise<{ type: string; title?: string; path?: string }[]>;
  getPresentations?(path: string, auth?: ContentProviderAuthData | null): Promise<{ allFiles?: unknown[] } | null>;
  getPlaylist?(path: string, auth?: ContentProviderAuthData | null, resolution?: number): Promise<unknown[] | null>;
  getInstructions?(path: string, auth?: ContentProviderAuthData | null): Promise<Instructions | null>;
}

interface BuildContext {
  repos: Repos;
  churchId: string;
  providers: Map<string, Promise<Provider | null>>;
  files: Map<string, Promise<ProviderFile[] | null>>;
  instructions: Map<string, Promise<Instructions | null>>;
  folderTitles: Map<string, Promise<{ title: string; listed: boolean }>>;
  auth: Map<string, Promise<ContentProviderAuthData | null>>;
  timings: Map<string, StepTiming>;
  counts: { entries: number; occurrences: number; items: number };
}

interface StepTiming {
  calls: number;
  done: number;
  maxMs: number;
}

const CACHE_MS = 5 * 60 * 1000;

export class ScreenManifestHelper {
  private static cache = new Map<string, { expires: number; manifest: ScreenManifest }>();
  // A build still running at this mark logs what it is waiting on, since a Lambda timeout (30 s) never reaches the SLOW line.
  static pendingLogMs = 20000;
  // A OneDrive link lookup that never answers held whole builds to the Lambda timeout; past this the item keeps the bearer url.
  static linkTimeoutMs = 8000;

  // A slow build logs `SLOW_MANIFEST <ms>ms ...` with per-step call counts and the slowest call, keyed by step and provider id only.
  static async build(repos: Repos, churchId: string, screenGroupId: string, now = new Date(), includeUnresolved = false): Promise<ScreenManifest | null> {
    const ctx: BuildContext = { repos, churchId, providers: new Map(), files: new Map(), instructions: new Map(), folderTitles: new Map(), auth: new Map(), timings: new Map(), counts: { entries: 0, occurrences: 0, items: 0 } };
    const start = Date.now();
    const pending = setTimeout(() => console.log(`SLOW_MANIFEST_PENDING ${Date.now() - start}ms waiting=${this.describeWaiting(ctx)} done=${this.describeSteps(ctx)}`), this.pendingLogMs);
    pending.unref?.();
    try {
      const manifest = await this.buildManifest(ctx, screenGroupId, now, includeUnresolved);
      const ms = Date.now() - start;
      if (ms >= slowRequestThreshold()) {
        const { entries, occurrences, items } = ctx.counts;
        console.log(`SLOW_MANIFEST ${ms}ms entries=${entries} occurrences=${occurrences} items=${items} ${this.describeSteps(ctx)}`);
      }
      return manifest;
    } finally {
      clearTimeout(pending);
    }
  }

  // Only the step name and a provider id go into the key, so no church, group, path or file id can reach the log.
  private static timed<T>(ctx: BuildContext, step: string, providerId: string | null, work: () => Promise<T>): Promise<T> {
    const key = providerId === null ? step : `${step}:${/^[a-z0-9_-]{1,40}$/i.test(providerId) ? providerId : "other"}`;
    if (!ctx.timings.has(key)) ctx.timings.set(key, { calls: 0, done: 0, maxMs: 0 });
    const timing = ctx.timings.get(key);
    timing.calls++;
    const start = Date.now();
    return work().finally(() => {
      timing.done++;
      timing.maxMs = Math.max(timing.maxMs, Date.now() - start);
    });
  }

  private static describeSteps(ctx: BuildContext): string {
    const steps = [...ctx.timings].filter(([, t]) => t.done > 0).map(([key, t]) => `${key}=${t.done}x/${t.maxMs}ms`);
    return steps.join(" ") || "none";
  }

  private static describeWaiting(ctx: BuildContext): string {
    const waiting = [...ctx.timings].filter(([, t]) => t.calls > t.done).map(([key, t]) => `${key}=${t.calls - t.done}`);
    return waiting.join(",") || "none";
  }

  private static async buildManifest(ctx: BuildContext, screenGroupId: string, now: Date, includeUnresolved: boolean): Promise<ScreenManifest | null> {
    const { repos, churchId } = ctx;
    // Independent reads; each is a storage round trip.
    const [group, timeZone, entries]: [ScreenGroup, string, ScheduleEntry[]] = await Promise.all([
      this.timed(ctx, "db:group", null, async () => repos.screenGroup.convertToModel(churchId, await repos.screenGroup.load(churchId, screenGroupId))),
      this.timed(ctx, "timeZone", null, () => this.churchTimeZone(churchId)),
      this.timed(ctx, "db:entries", null, async () => repos.scheduleEntry.convertAllToModel(churchId, await repos.scheduleEntry.loadByScreenGroupId(churchId, screenGroupId)))
    ]);
    if (!group) return null;
    const expanded = ScreenScheduleHelper.expand(entries, now, timeZone);

    const uniqueEntries = [...new Set(expanded.map((o) => o.entry))];
    const [fallbackContent, contents] = await Promise.all([
      group.defaultPlaylistId ? this.playlistContent(ctx, group.defaultPlaylistId) : null,
      Promise.all(uniqueEntries.map((entry) => this.entryContent(ctx, entry)))
    ]);
    const fallback = fallbackContent?.items || null;
    const fallbackTitle = fallbackContent?.title || null;
    const contentByEntry = new Map<string, EntryContent>(uniqueEntries.map((entry, i) => [entry.id, contents[i]]));
    const segments = ScreenScheduleHelper.buildTimeline(expanded.filter((o) => {
      const content = contentByEntry.get(o.entry.id);
      return content?.items.length || (includeUnresolved && content?.failed);
    }));

    const occurrences: ManifestOccurrence[] = segments.map((s) => ({
      id: s.id,
      title: contentByEntry.get(s.entry.id).title,
      start: s.start.toISOString(),
      end: s.end.toISOString(),
      endBehavior: ScreenScheduleHelper.playbackEndBehavior(s.entry.endBehavior),
      items: contentByEntry.get(s.entry.id).items,
      source: this.sourceOf(s.entry, contentByEntry.get(s.entry.id)),
      ...(contentByEntry.get(s.entry.id).failed ? { unresolved: true } : {})
    }));
    ctx.counts = { entries: uniqueEntries.length, occurrences: occurrences.length, items: new Set([...(fallback || []), ...occurrences.flatMap((o) => o.items)]).size };
    const rev = crypto.createHash("sha1").update(JSON.stringify({ timeZone, screenGroupName: group.name, fallbackTitle, fallback, occurrences })).digest("hex");
    return {
      timeZone,
      screenGroupName: group.name || "",
      generatedAt: now.toISOString(),
      rev,
      validUntil: new Date(now.getTime() + ScreenScheduleHelper.WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      fallbackTitle,
      fallback,
      occurrences,
      ...(contents.some((c) => c.failed) ? { incomplete: true } : {})
    };
  }

  private static sourceOf(entry: ScheduleEntry, content: EntryContent): string {
    return [entry.targetType, entry.targetId || entry.providerId, entry.targetType === "providerFolder" ? entry.providerPath : content.planId].filter(Boolean).join(":");
  }

  // Churches created after the timeZone backfill have none set, so fall back to the campus zone before New York.
  // FreePlayAdmin reads this too, so the calendar and the TV agree on what a wall-clock time means.
  static async churchTimeZone(churchId: string): Promise<string> {
    const gateway = getMembershipModuleGateway();
    const church = await gateway.loadChurch(churchId);
    return ScreenScheduleHelper.validTimeZone(church?.timeZone || (await gateway.loadCampusTimeZone(churchId)));
  }

  // DB-only hash of everything in FreePlayAdmin / B1 Admin that affects this group's manifest, plus
  // whether the group schedules any live provider folders (which refresh more often while active).
  // Used by the TV's lightweight heartbeat to detect admin edits without calling any 3rd-party providers.
  static async configState(repos: Repos, churchId: string, screenGroupId: string, syncRequestedAt?: string | null): Promise<{ configHash: string; hasProviderFolder: boolean }> {
    const group: ScreenGroup = repos.screenGroup.convertToModel(churchId, await repos.screenGroup.load(churchId, screenGroupId));
    if (!group) {
      const configHash = syncRequestedAt
        ? crypto.createHash("sha1").update(JSON.stringify({ empty: true, syncRequestedAt })).digest("hex")
        : "empty";
      return { configHash, hasProviderFolder: false };
    }
    const [timeZone, entries] = await Promise.all([
      this.churchTimeZone(churchId),
      repos.scheduleEntry.loadByScreenGroupId(churchId, screenGroupId).then((rows) => repos.scheduleEntry.convertAllToModel(churchId, rows) as ScheduleEntry[])
    ]);
    const sortedEntries = [...entries].sort((a, b) => (a.id || "").localeCompare(b.id || ""));
    const hasProviderFolder = sortedEntries.some((e) => e.enabled !== false && e.targetType === "providerFolder");
    const playlistIds = [
      ...new Set([
        ...(group.defaultPlaylistId ? [group.defaultPlaylistId] : []),
        ...sortedEntries.filter((e) => e.targetType === "playlist" && e.targetId).map((e) => e.targetId)
      ])
    ].sort();
    const planTypeIds = [
      ...new Set(
        sortedEntries.filter((e) => e.targetType === "planType" && e.targetId).map((e) => e.targetId)
      )
    ].sort();

    const [playlists, planTypes] = await Promise.all([
      Promise.all(playlistIds.map(async (id) => {
        const pl = repos.playlist.convertToModel(churchId, await repos.playlist.load(churchId, id));
        return pl ? { id: pl.id, name: pl.name, updatedAt: pl.updatedAt, items: pl.items } : { id, missing: true };
      })),
      Promise.all(planTypeIds.map(async (id) => {
        const planType: PlanType = await repos.planType.load(churchId, id);
        const plan = (await repos.plan.loadCurrentByPlanTypeId(id)) as Plan;
        const owned = plan && plan.churchId === churchId;
        const planItems = owned ? ((await repos.planItem.loadForPlan(churchId, plan.id)) as PlanItem[]) : [];
        return {
          id,
          name: planType?.name || "",
          ministryId: planType?.ministryId || null,
          plan: owned ? {
            id: plan.id,
            serviceDate: plan.serviceDate,
            contentType: plan.contentType,
            contentId: plan.contentId,
            providerId: plan.providerId,
            providerPlanId: plan.providerPlanId,
            items: planItems.map((pi) => ({
              id: pi.id,
              parentId: pi.parentId,
              sort: pi.sort,
              itemType: pi.itemType,
              relatedId: pi.relatedId,
              label: pi.label,
              seconds: pi.seconds,
              link: pi.link,
              providerId: pi.providerId,
              providerPath: pi.providerPath,
              providerContentPath: pi.providerContentPath
            }))
          } : null
        };
      }))
    ]);

    const configHash = crypto.createHash("sha1").update(JSON.stringify({
      timeZone,
      group: { id: group.id, name: group.name, defaultPlaylistId: group.defaultPlaylistId || null },
      entries: sortedEntries.map((e) => ({
        id: e.id,
        targetType: e.targetType,
        targetId: e.targetId || null,
        providerId: e.providerId || null,
        providerPath: e.providerPath || null,
        start: e.start,
        end: e.end,
        recurrenceRule: e.recurrenceRule || null,
        exceptionDates: e.exceptionDates || [],
        endBehavior: e.endBehavior || "loop",
        enabled: e.enabled !== false
      })),
      playlists,
      planTypes,
      ...(syncRequestedAt ? { syncRequestedAt } : {})
    })).digest("hex");

    return { configHash, hasProviderFolder };
  }

  static async configHash(repos: Repos, churchId: string, screenGroupId: string, syncRequestedAt?: string | null): Promise<string> {
    return (await this.configState(repos, churchId, screenGroupId, syncRequestedAt)).configHash;
  }

  // Warm-instance cache so the media route can find an item without re-querying providers per file.
  static async buildCached(repos: Repos, deviceKey: string, churchId: string, screenGroupId: string, forceFresh = false, includeUnresolved = false): Promise<ScreenManifest | null> {
    const now = Date.now();
    const cached = this.cache.get(deviceKey);
    if (!forceFresh && cached && cached.expires > now) return cached.manifest;
    const manifest = await this.build(repos, churchId, screenGroupId, new Date(), includeUnresolved);
    for (const [key, value] of this.cache) if (value.expires <= now) this.cache.delete(key);
    if (manifest) this.cache.set(deviceKey, { expires: now + CACHE_MS, manifest });
    return manifest;
  }

  // Drive and OneDrive links need the church's login; ProviderDirectLink turns them into links the TV can play (refreshed on every manifest).
  private static async directDownload(ctx: BuildContext, providerId: string, fileId: string, ministryId: string | null): Promise<{ url: string; headers?: Record<string, string> } | null> {
    if (!ProviderDirectLink.supports(providerId)) return null;
    const auth = await this.providerAuth(ctx, providerId, ministryId);
    if (!auth) return null;
    return ProviderDirectLink.resolve(providerId, fileId, auth.access_token, this.linkTimeoutMs, (url, init) => this.timed(ctx, "link", providerId, () => fetch(url, init)));
  }

  private static async directLink(ctx: BuildContext, providerId: string | undefined, fileId: string | undefined, ministryId: string | null) {
    return providerId && fileId && ProviderDirectLink.supports(providerId) ? this.directDownload(ctx, providerId, fileId, ministryId) : null;
  }

  // One lookup per provider and ministry per build; every file in a Drive playlist used to re-read the auth row.
  // B1Admin links GO per ministry, so a plan's provider uses its ministry's login, falling back to the church-level one.
  private static providerAuth(ctx: BuildContext, providerId: string, ministryId: string | null): Promise<ContentProviderAuthData | null> {
    const key = `${providerId}|${ministryId || ""}`;
    if (!ctx.auth.has(key)) ctx.auth.set(key, this.timed(ctx, "auth", providerId, () => ProviderAuthHelper.getAuth(ctx.repos, ctx.churchId, ministryId, providerId)));
    return ctx.auth.get(key);
  }

  private static resolveProvider(ctx: BuildContext, providerId: string): Promise<Provider | null> {
    if (!ctx.providers.has(providerId)) {
      ctx.providers.set(providerId, CustomProviderResolver.resolveProvider(ctx.churchId, providerId) as Promise<Provider | null>);
    }
    return ctx.providers.get(providerId)!;
  }

  private static requiresAuth(provider: Provider): boolean {
    return typeof provider.requiresAuth === "function" ? provider.requiresAuth() : provider.requiresAuth;
  }

  private static async providerNeedsAuth(ctx: BuildContext, providerId: string): Promise<boolean> {
    const provider = await this.resolveProvider(ctx, providerId);
    return !!provider && this.requiresAuth(provider);
  }

  private static providerFiles(ctx: BuildContext, providerId: string, path: string, ministryId: string | null): Promise<ProviderFile[] | null> {
    const key = `${providerId}|${ministryId || ""}|${path}`;
    if (!ctx.files.has(key)) ctx.files.set(key, this.timed(ctx, "files", providerId, () => this.loadProviderFiles(ctx, providerId, path, ministryId)));
    return ctx.files.get(key);
  }

  private static async loadProviderFiles(ctx: BuildContext, providerId: string, path: string, ministryId: string | null): Promise<ProviderFile[] | null> {
    try {
      const provider = await this.resolveProvider(ctx, providerId);
      if (!provider) return null;
      const needsAuth = this.requiresAuth(provider);
      const auth = needsAuth ? await this.providerAuth(ctx, providerId, ministryId) : null;
      if (needsAuth && !auth) return null;
      if (provider.getPlaylist) return (await provider.getPlaylist(path, auth)) as ProviderFile[] | null;
      if (provider.getPresentations) return ((await provider.getPresentations(path, auth))?.allFiles || null) as ProviderFile[] | null;
      return null;
    } catch (e) {
      console.error(`Screen manifest: ${providerId} playlist lookup failed`, e);
      return null;
    }
  }

  private static providerInstructions(ctx: BuildContext, providerId: string, path: string, ministryId: string | null): Promise<Instructions | null> {
    const key = `${providerId}|${ministryId || ""}|${path}`;
    if (!ctx.instructions.has(key)) ctx.instructions.set(key, this.timed(ctx, "instructions", providerId, () => this.loadProviderInstructions(ctx, providerId, path, ministryId)));
    return ctx.instructions.get(key);
  }

  private static async loadProviderInstructions(ctx: BuildContext, providerId: string, path: string, ministryId: string | null): Promise<Instructions | null> {
    try {
      const provider = await this.resolveProvider(ctx, providerId);
      if (!provider?.getInstructions) return null;
      const needsAuth = this.requiresAuth(provider);
      const auth = needsAuth ? await this.providerAuth(ctx, providerId, ministryId) : null;
      if (needsAuth && !auth) return null;
      return await provider.getInstructions(path, auth);
    } catch (e) {
      console.error(`Screen manifest: ${providerId} instructions lookup failed`, e);
      return null;
    }
  }

  // Customizing a GO plan copies the lesson into plan items that point back at the provider (providerPath + providerContentPath)
  // with no link, since GO media needs the church's login. Look each one up here so it plays alongside items the user added.
  private static async providerItemFiles(ctx: BuildContext, planItems: PlanItem[], ministryId: string | null): Promise<{ resolved: Map<PlanItem, SignageFile[]>; failed: boolean }> {
    const resolved = new Map<PlanItem, SignageFile[]>();
    let failed = false;
    const linked = planItems.filter((pi) => !pi.link && pi.providerId && pi.providerId !== "lessonschurch" && pi.providerPath && pi.providerContentPath && ScreenScheduleHelper.resolveType(pi.providerId) === "url");
    await Promise.all(linked.map(async (pi) => {
      const instructions = await this.providerInstructions(ctx, pi.providerId, pi.providerPath, ministryId);
      if (!instructions) failed = true;
      const node = instructions ? navigateToPath(instructions, pi.providerContentPath) : null;
      if (!node) return;
      const files: SignageFile[] = [];
      const walk = (item: InstructionItem) => {
        if (item.downloadUrl && (item.itemType === "file" || !item.children?.length)) {
          files.push({ name: item.label, url: item.downloadUrl, seconds: item.seconds || 0, loopVideo: false, mediaType: item.mediaType as SignageFile["mediaType"], providerId: pi.providerId, providerPath: pi.providerPath, fileId: item.id || item.relatedId });
        }
        (item.children || []).forEach(walk);
      };
      walk(node);
      if (files.length > 0) resolved.set(pi, files);
    }));
    return { resolved, failed };
  }

  // Auth-provider urls are short-lived links, so only stable urls take part in the cache key.
  private static async toItem(
    ctx: BuildContext,
    file: ProviderFile, providerId: string | undefined, providerPath: string | undefined, fileId: string | undefined, keyUrl: string | undefined,
    ministryId: string | null = null,
    directLink = this.directLink(ctx, providerId, fileId, ministryId)
  ): Promise<ManifestItem> {
    const resolve = ScreenScheduleHelper.resolveType(providerId);
    const mediaType = file.mediaType || ScreenScheduleHelper.mediaTypeFromUrl(file.url);
    const ephemeralUrl = resolve === "url" && !!providerId && !!fileId && await this.providerNeedsAuth(ctx, providerId);
    const direct = await directLink;
    return {
      cacheKey: ScreenScheduleHelper.cacheKey(providerId, fileId, ephemeralUrl ? undefined : keyUrl),
      version: ephemeralUrl ? undefined : ScreenScheduleHelper.fileVersion(keyUrl),
      title: file.title || "",
      mediaType,
      seconds: file.seconds || (mediaType === "image" ? 10 : 0),
      loopVideo: !!file.loopVideo,
      thumbnail: file.thumbnail || undefined,
      url: direct?.url || file.url,
      headers: direct?.headers,
      resolve,
      providerId,
      providerPath,
      fileId
    };
  }

  private static async playlistContent(ctx: BuildContext, playlistId: string): Promise<EntryContent | null> {
    const playlist = await this.timed(ctx, "db:playlist", null, async () => ctx.repos.playlist.convertToModel(ctx.churchId, await ctx.repos.playlist.load(ctx.churchId, playlistId)));
    if (!playlist) return null;
    const result = await Promise.all(((playlist.items || []) as PlaylistItem[]).map(async (item) => {
      const fileId = item.fileId || item.id;
      let url = item.url;
      // The file's link does not depend on the folder listing below, so look it up at the same time.
      const direct = this.directLink(ctx, item.providerId, fileId, null);
      direct.catch((): undefined => undefined); // toItem awaits it and reports a failure; the listing may finish later
      if (item.providerId && item.providerPath && ScreenScheduleHelper.resolveType(item.providerId) === "url" && await this.providerNeedsAuth(ctx, item.providerId)) {
        const match = (await this.providerFiles(ctx, item.providerId, item.providerPath, null))?.find((f) => f.id === fileId);
        if (match?.url) url = match.url;
      }
      return this.toItem(ctx, { ...item, url }, item.providerId, item.providerPath, fileId, item.url, null, direct);
    }));
    return { title: playlist.name || "", items: result };
  }

  private static async planTypeTitle(ctx: BuildContext, planType: PlanType | null): Promise<string> {
    if (!planType) return "";
    const ministry = planType.ministryId ? await getMembershipModuleGateway().loadGroup(ctx.churchId, planType.ministryId) : null;
    return ministry?.name ? `${ministry.name} — ${planType.name || ""}` : planType.name || "";
  }

  private static async planTypeContent(ctx: BuildContext, planTypeId: string): Promise<EntryContent> {
    const { planType, title, plan, planItems } = await this.timed(ctx, "db:plan", null, async () => {
      const planType: PlanType = await ctx.repos.planType.load(ctx.churchId, planTypeId);
      const title = await this.planTypeTitle(ctx, planType);
      const plan = (await ctx.repos.plan.loadCurrentByPlanTypeId(planTypeId)) as Plan;
      const planItems = plan && plan.churchId === ctx.churchId ? ((await ctx.repos.planItem.loadForPlan(ctx.churchId, plan.id)) as PlanItem[]) : [];
      return { planType, title, plan, planItems };
    });
    const ministryId = planType?.ministryId || null;
    if (!plan || plan.churchId !== ctx.churchId) return { title, items: [] };
    const planId = plan.id;
    const { resolved: providerFiles, failed: itemsFailed } = await this.providerItemFiles(ctx, planItems, ministryId);
    const { messages, venueFailed } = await this.timed(ctx, "planFeed", null, () => SignageFeedHelper.buildPlanFeed(plan, planItems, providerFiles));
    // A linked non-Lessons plan (GO Curriculum) has no items and no venue feed, so play the provider's lesson with the ministry's login.
    // Only this authenticated path does it; the anonymous signage feed must not hand out licensed media urls.
    if (messages.length === 0 && plan.providerId && plan.providerPlanId && plan.providerId !== "lessonschurch") return { title, planId, ...(await this.folderItems(ctx, plan.providerId, plan.providerPlanId, ministryId)) };
    const items = await Promise.all(messages.flatMap((m) => m.files.map((f) => {
      const file: ProviderFile = { title: f.name || m.name, url: f.url, seconds: f.seconds, loopVideo: f.loopVideo, mediaType: f.mediaType };
      return this.toItem(ctx, file, f.providerId, f.providerPath, f.fileId, f.url, ministryId);
    })));
    return { title, items, planId, failed: itemsFailed || venueFailed };
  }

  // A schedule entry stores only the folder's path, so look its name up from the parent listing.
  // Falls back to "provider › last segment", the label FreePlayAdmin's calendar shows; LAN providers can't be browsed from the cloud.
  private static folderTitle(ctx: BuildContext, providerId: string, path: string): Promise<{ title: string; listed: boolean }> {
    const key = `${providerId}|${path}`;
    if (!ctx.folderTitles.has(key)) ctx.folderTitles.set(key, this.timed(ctx, "title", providerId, () => this.loadFolderTitle(ctx, providerId, path)));
    return ctx.folderTitles.get(key);
  }

  // `listed` is true when the provider answered and still has the folder.
  private static async loadFolderTitle(ctx: BuildContext, providerId: string, path: string): Promise<{ title: string; listed: boolean }> {
    const provider = await this.resolveProvider(ctx, providerId);
    const segments = path.split("/").filter(Boolean);
    const last = segments[segments.length - 1];
    let fallback = provider?.name || providerId;
    if (last) {
      try {
        fallback = `${fallback} › ${decodeURIComponent(last)}`;
      } catch {
        fallback = `${fallback} › ${last}`;
      }
    }
    if (!provider?.browse || !last || ScreenScheduleHelper.resolveType(providerId) === "lan") return { title: fallback, listed: false };
    try {
      const needsAuth = this.requiresAuth(provider);
      const auth = needsAuth ? await this.providerAuth(ctx, providerId, null) : null;
      if (needsAuth && !auth) return { title: fallback, listed: false };
      const parentPath = segments.length > 1 ? "/" + segments.slice(0, -1).join("/") : null;
      const normalized = "/" + segments.join("/");
      const folder = ((await provider.browse(parentPath, auth)) || []).find((f) => f.type === "folder" && "/" + (f.path || "").split("/").filter(Boolean).join("/") === normalized);
      return { title: folder?.title || fallback, listed: !!folder };
    } catch (e) {
      console.error(`Screen manifest: ${providerId} folder name lookup failed`, e);
      return { title: fallback, listed: false };
    }
  }

  // The cloud can't reach a LAN provider, so its folder ships as one reference item (no fileId) the TV expands locally.
  private static async folderItems(ctx: BuildContext, providerId: string, path: string, ministryId: string | null = null): Promise<{ items: ManifestItem[]; failed: boolean }> {
    if (ScreenScheduleHelper.resolveType(providerId) === "lan") {
      return { items: [{ cacheKey: ScreenScheduleHelper.cacheKey(providerId, path, ""), title: path, mediaType: "video", seconds: 0, loopVideo: false, resolve: "lan", providerId, providerPath: path }], failed: false };
    }
    const files = await this.providerFiles(ctx, providerId, path, ministryId);
    const items = await Promise.all((files || []).filter((f) => f.url).map((f) => this.toItem(ctx, f, providerId, path, f.id, f.url, ministryId)));
    return { items, failed: !files };
  }

  private static async entryContent(ctx: BuildContext, entry: ScheduleEntry): Promise<EntryContent> {
    if (entry.targetType === "playlist" && entry.targetId) return (await this.playlistContent(ctx, entry.targetId)) || { title: "", items: [] };
    if (entry.targetType === "planType" && entry.targetId) return this.planTypeContent(ctx, entry.targetId);
    if (entry.targetType === "providerFolder" && entry.providerId && entry.providerPath) {
      const [{ title, listed }, { items, failed }] = await Promise.all([this.folderTitle(ctx, entry.providerId, entry.providerPath), this.folderItems(ctx, entry.providerId, entry.providerPath)]);
      // Providers answer null both for an emptied folder and for a failed request. Seeing the folder in its parent
      // listing, plus a second empty answer, means the church really emptied it.
      const emptied = failed && listed && !(await this.loadProviderFiles(ctx, entry.providerId, entry.providerPath, null))?.length;
      return { title, items, failed: failed && !emptied };
    }
    return { title: "", items: [] };
  }
}
