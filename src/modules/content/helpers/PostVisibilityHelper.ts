import type { Post, Setting } from "../models/index.js";
import { canViewPage, PUBLIC_VISIBILITY, type PageViewer } from "./PageVisibilityHelper.js";

export const POST_VISIBILITY_KEY = "postVisibility";

/** Restricted posts only: post id -> "members" | "staff". */
export type PostVisibilityMap = Record<string, string>;

interface SettingRepos {
  setting: {
    loadByKeyNames: (churchId: string, keyNames: string[]) => Promise<Setting[]>;
    save: (setting: Setting) => Promise<Setting>;
  };
}

// Who can read each blog post, kept in one content setting per church.
export class PostVisibilityHelper {
  static normalize(value: unknown): string {
    return value === "members" || value === "staff" ? value : PUBLIC_VISIBILITY;
  }

  static async loadMap(repos: SettingRepos, churchId: string): Promise<PostVisibilityMap> {
    const rows = await repos.setting.loadByKeyNames(churchId, [POST_VISIBILITY_KEY]);
    try {
      const parsed: unknown = JSON.parse(rows?.[0]?.value || "{}");
      if (!parsed || typeof parsed !== "object") return {};
      return Object.fromEntries(Object.entries(parsed).filter(([, v]) => this.normalize(v) !== PUBLIC_VISIBILITY));
    } catch {
      return {};
    }
  }

  static async saveMap(repos: SettingRepos, churchId: string, map: PostVisibilityMap): Promise<void> {
    await repos.setting.save({ churchId, keyName: POST_VISIBILITY_KEY, value: JSON.stringify(map), public: 0 } as unknown as Setting);
  }

  static canView(postId: string, map: PostVisibilityMap, churchId: string, au?: PageViewer | null): boolean {
    return canViewPage({ churchId, visibility: map[postId] }, au);
  }

  static hiddenIds(map: PostVisibilityMap, churchId: string, au?: PageViewer | null): string[] {
    return Object.keys(map).filter((id) => !this.canView(id, map, churchId, au));
  }

  static attach(posts: Post[], map: PostVisibilityMap): Post[] {
    posts.forEach((p) => { p.visibility = map[p.id] || PUBLIC_VISIBILITY; });
    return posts;
  }
}
