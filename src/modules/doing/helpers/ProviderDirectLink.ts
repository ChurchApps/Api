export interface DirectLink {
  url: string;
  headers?: Record<string, string>;
}

type Lookup = (url: string, init: RequestInit) => Promise<Response>;

const TOKEN_URLS: Record<string, (fileId: string) => string> = {
  googledrive: (fileId) => `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
  onedrive: (fileId) => `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`
};

// Drive has no pre-signed links, so the link is the alt=media url plus a short-lived bearer the player sends on that request.
// OneDrive's /content answers with a 302 to a pre-signed link, which goes out as a plain url.
export class ProviderDirectLink {
  static supports(providerId: string | undefined | null): boolean {
    return !!providerId && Object.prototype.hasOwnProperty.call(TOKEN_URLS, providerId);
  }

  static async resolve(providerId: string, fileId: string, accessToken: string, timeoutMs: number, lookup: Lookup = (url, init) => fetch(url, init)): Promise<DirectLink | null> {
    if (!this.supports(providerId)) return null;
    const url = TOKEN_URLS[providerId](fileId);
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (providerId !== "onedrive") return { url, headers };
    try {
      const res = await lookup(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      const location = res.headers.get("location");
      if (location) return { url: location };
    } catch (e) {
      console.error("onedrive link lookup failed", e);
    }
    return { url, headers };
  }
}
