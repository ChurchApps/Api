import { Plan, PlanItem } from "../models/index.js";

const LESSONS_API_BASE = "https://api.lessons.church";

export interface FeedFile {
  id?: string;
  name?: string;
  url?: string;
  seconds?: number;
  loop?: boolean;
  fileType?: string;
}

interface FeedAction {
  id?: string;
  actionType?: string;
  content?: string;
  files?: FeedFile[];
}

interface FeedSection {
  id?: string;
  name?: string;
  actions?: FeedAction[];
}

export interface FeedVenue {
  id?: string;
  name?: string;
  lessonName?: string;
  lessonImage?: string;
  sections?: FeedSection[];
}

export interface SignageFile {
  name?: string;
  url: string;
  seconds: number;
  loopVideo: boolean;
  mediaType?: "video" | "image" | "audio";
  providerId?: string;
  providerPath?: string;
  fileId?: string;
}

export interface SignageMessage {
  name: string;
  files: SignageFile[];
}

const SECTION_TYPES = new Set(["lessonSection", "section", "providerSection"]);
const ACTION_TYPES = new Set(["lessonAction", "action", "lessonAddOn", "addon"]);
const LINK_TYPES = new Set(["providerFile", "providerPresentation"]);

export class SignageFeedHelper {
  // `onFailure` runs when the feed could not be read, as opposed to the venue not existing.
  static async fetchVenueFeed(venueId: string, onFailure?: () => void): Promise<FeedVenue | null> {
    try {
      const url = `${LESSONS_API_BASE}/venues/public/feed/${venueId}`;
      const response = await fetch(url, { method: "GET", headers: { Accept: "application/json" } });
      if (!response.ok) {
        if (response.status !== 404) onFailure?.();
        return null;
      }
      return await response.json();
    } catch {
      onFailure?.();
      return null;
    }
  }

  // SignPresenter treats 0/loop as "fill the slot" — 3600 matches the lessons.church classroom feed convention.
  static convertFeedFiles(files: FeedFile[] | undefined): SignageFile[] {
    return (files || []).filter((f) => f.url).map((f) => {
      const loopVideo = !!f.loop;
      let seconds = f.seconds || 0;
      if (!seconds || loopVideo) seconds = 3600;
      const result: SignageFile = { name: f.name, url: f.url as string, seconds, loopVideo };
      const mediaType = this.mediaTypeFromFileType(f.fileType);
      if (mediaType) result.mediaType = mediaType;
      return result;
    });
  }

  // lessons.church sends a MIME type; its video links (externalVideos/download/<id>) have no extension to guess from.
  static mediaTypeFromFileType(fileType: string | undefined): SignageFile["mediaType"] | undefined {
    const kind = (fileType || "").toLowerCase().split("/")[0];
    return kind === "video" || kind === "image" || kind === "audio" ? kind : undefined;
  }

  static getSectionFiles(venueFeed: FeedVenue, sectionId: string): SignageFile[] {
    const section = (venueFeed.sections || []).find((s) => s.id === sectionId);
    if (!section) return [];
    const result: SignageFile[] = [];
    for (const action of section.actions || []) {
      const actionType = action.actionType?.toLowerCase();
      if (actionType === "play" || actionType === "add-on") result.push(...this.convertFeedFiles(action.files));
    }
    return result;
  }

  static getActionFiles(venueFeed: FeedVenue, actionId: string): SignageFile[] {
    for (const section of venueFeed.sections || []) {
      for (const action of section.actions || []) {
        if (action.id === actionId) return this.convertFeedFiles(action.files);
      }
    }
    return [];
  }

  // `resolved` holds files the caller already looked up for provider-linked items that carry no link (customized GO plans).
  private static getItemFiles(item: PlanItem, venueFeed: FeedVenue | null, resolved?: Map<PlanItem, SignageFile[]>): SignageFile[] {
    if (resolved?.has(item)) return resolved.get(item);
    if (ACTION_TYPES.has(item.itemType || "") && item.relatedId && venueFeed) return this.getActionFiles(venueFeed, item.relatedId);
    if (LINK_TYPES.has(item.itemType || "") && item.link) {
      return [{ name: item.label, url: item.link, seconds: item.seconds || 3600, loopVideo: false }];
    }
    return [];
  }

  static buildMessages(planItems: PlanItem[], venueFeed: FeedVenue | null, resolved?: Map<PlanItem, SignageFile[]>): SignageMessage[] {
    const messages: SignageMessage[] = [];
    const walk = (items: PlanItem[]) => {
      for (const item of items || []) {
        if (SECTION_TYPES.has(item.itemType || "")) {
          const childFiles = (item.children || []).flatMap((c) => this.getItemFiles(c, venueFeed, resolved));
          let files = childFiles;
          if (files.length === 0 && (item.children || []).length === 0) {
            if (resolved?.has(item)) files = resolved.get(item);
            else if (item.relatedId && venueFeed) files = this.getSectionFiles(venueFeed, item.relatedId);
          }
          if (files.length > 0) messages.push({ name: item.label || "Section", files });
        } else {
          const files = this.getItemFiles(item, venueFeed, resolved);
          if (files.length > 0) messages.push({ name: item.label || "Item", files });
          else walk(item.children || []);
        }
      }
    };
    walk(planItems);
    return messages;
  }

  static buildDefaultMessages(venueFeed: FeedVenue | null): SignageMessage[] {
    if (!venueFeed) return [];
    const messages: SignageMessage[] = [];
    for (const section of venueFeed.sections || []) {
      const files: SignageFile[] = [];
      for (const action of section.actions || []) {
        const actionType = action.actionType?.toLowerCase();
        if (actionType === "play" || actionType === "add-on") files.push(...this.convertFeedFiles(action.files));
      }
      if (files.length > 0) messages.push({ name: section.name || "Section", files });
    }
    return messages;
  }

  static buildTree(planItems: PlanItem[], parentId: string | null): PlanItem[] {
    const result: PlanItem[] = [];
    planItems.forEach((pi) => {
      if (pi.parentId === parentId) {
        pi.children = this.buildTree(planItems, pi.id || "");
        result.push(pi);
      }
    });
    return result;
  }

  static async buildPlanFeed(plan: Plan, planItems: PlanItem[], resolved?: Map<PlanItem, SignageFile[]>): Promise<{ messages: SignageMessage[]; venueFeed: FeedVenue | null; venueFailed: boolean }> {
    const venueId = this.getVenueId(plan, planItems);
    let venueFailed = false;
    const venueFeed = venueId ? await this.fetchVenueFeed(venueId, () => { venueFailed = true; }) : null;
    const tree = this.buildTree(planItems, null);
    const messages = tree.length > 0 ? this.buildMessages(tree, venueFeed, resolved) : this.buildDefaultMessages(venueFeed);
    return { messages, venueFeed, venueFailed };
  }

  static getVenueId(plan: Plan, planItems: PlanItem[]): string | null {
    const primaryLessonItem = planItems.find((pi) => pi.providerId && pi.providerPath);
    if (primaryLessonItem) {
      if (primaryLessonItem.providerId !== "lessonschurch") return null;
      // Customized plans store the full content path (/lessons/{program}/{study}/{lesson}/{venueId}); the venue id is the last segment.
      const venueId = (primaryLessonItem.providerPath || "").split("/").filter(Boolean).pop();
      return venueId || plan.contentId || null;
    }
    if (plan.providerId && plan.providerId !== "lessonschurch") return null;
    return plan.contentId || null;
  }
}
