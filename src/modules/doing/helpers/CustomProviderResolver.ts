import crypto from "crypto";
import {
  DEFAULT_MANIFEST_INDEX_URL,
  fetchProviderConfig,
  getProvider,
  getProviderConfig,
  ContentProviderConfig,
  IProvider,
  ProviderManifest
} from "@churchapps/content-providers";

export const CUSTOM_CONTENT_PROVIDERS_SETTING_KEY = "customContentProviders";

export interface CustomContentProviderEntry {
  id: string;
  name: string;
  url: string;
}

interface RemoteIndexEntry {
  id: string;
  url: string;
  sha256?: string;
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const SETTING_CACHE_TTL_MS = 60 * 1000;
const PROVIDER_CACHE_TTL_MS = 5 * 60 * 1000;
const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

function parseIPv4Octets(hostname: string): number[] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isPrivateOrReservedIPv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

/** Rejects loopback, RFC1918, link-local/metadata IPs, raw IPv6 literals, and local hostnames. */
export function isSafeRemoteHost(hostWithOptionalPort: string): boolean {
  const raw = hostWithOptionalPort.trim().toLowerCase();
  if (!raw || raw === "lan") return false;

  // Reject any IPv6 literal (e.g. [::1], ::1, fe80::1, ::ffff:127.0.0.1)
  if (raw.startsWith("[") || raw.includes("::") || (raw.match(/:/g) || []).length > 1) return false;

  const hostname = raw.split(":")[0];
  if (!hostname || hostname === "localhost") return false;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return false;

  // Reject single-label numeric/hex/octal IP representations (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(hostname)) return false;

  const octets = parseIPv4Octets(hostname);
  if (octets) return !isPrivateOrReservedIPv4(octets);

  // Require at least one dot for a public DNS hostname
  if (!hostname.includes(".")) return false;
  return true;
}

/** Validates that a manifest URL is public HTTPS with no credentials and a safe remote host. */
export function isSafeManifestUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return isSafeRemoteHost(parsed.hostname);
}

/** Ensures a loaded manifest cannot make cloud-side requests to LAN or private/metadata hosts. */
function isSafeCloudManifest(manifest: ProviderManifest): boolean {
  if (manifest.networkDiscovery) return false;
  if (manifest.authTypes?.includes("network_discovery")) return false;
  if (!Array.isArray(manifest.hosts) || manifest.hosts.length === 0) return false;
  return manifest.hosts.every((host) => isSafeRemoteHost(host));
}

/** Provider secrets are the platform's own (setProviderSecret), so a church's manifest may not name any. */
function readsPlatformSecrets(manifest: ProviderManifest): boolean {
  return (Array.isArray(manifest.secrets) && manifest.secrets.length > 0) || !!manifest.auth?.clientSecret;
}

export function parseCustomProvidersSetting(raw?: string | null): CustomContentProviderEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CustomContentProviderEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const url = typeof item.url === "string" ? item.url.trim() : "";
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
      if (!id || !isSafeManifestUrl(url) || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name, url });
    }
    return out;
  } catch {
    return [];
  }
}

function setBounded<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number): void {
  const now = Date.now();
  if (cache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(k);
    }
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  cache.set(key, { expiresAt: now + ttlMs, value });
}

export class CustomProviderResolver {
  private static churchEntriesCache = new Map<string, CacheEntry<CustomContentProviderEntry[]>>();
  private static providerCache = new Map<string, CacheEntry<IProvider | null>>();
  private static officialIndexCache: CacheEntry<RemoteIndexEntry[]> | null = null;
  private static inflight = new Map<string, Promise<IProvider | null>>();

  static clearCaches(): void {
    this.churchEntriesCache.clear();
    this.providerCache.clear();
    this.officialIndexCache = null;
    this.inflight.clear();
  }

  private static async loadChurchEntries(churchId: string): Promise<CustomContentProviderEntry[]> {
    const now = Date.now();
    const cached = this.churchEntriesCache.get(churchId);
    if (cached && cached.expiresAt > now) return cached.value;

    try {
      const { getMembershipModuleGateway } = await import("../../../shared/modules/index.js");
      const gateway = getMembershipModuleGateway();
      if (typeof gateway?.loadSetting !== "function") return [];
      const raw = await gateway.loadSetting(churchId, CUSTOM_CONTENT_PROVIDERS_SETTING_KEY);
      const entries = parseCustomProvidersSetting(raw);
      setBounded(this.churchEntriesCache, churchId, entries, SETTING_CACHE_TTL_MS);
      return entries;
    } catch {
      return [];
    }
  }

  private static async loadOfficialIndexEntries(): Promise<RemoteIndexEntry[]> {
    const now = Date.now();
    if (this.officialIndexCache && this.officialIndexCache.expiresAt > now) return this.officialIndexCache.value;
    if (!DEFAULT_MANIFEST_INDEX_URL || !isSafeManifestUrl(DEFAULT_MANIFEST_INDEX_URL)) return [];

    try {
      const res = await fetch(DEFAULT_MANIFEST_INDEX_URL, { headers: { Accept: "application/json" } });
      if (!res.ok) return [];
      const data = await res.json();
      const rawList = Array.isArray(data?.providers) ? data.providers : [];
      const entries: RemoteIndexEntry[] = [];
      for (const item of rawList) {
        const rawPath = typeof item?.manifest === "string" ? item.manifest : typeof item?.url === "string" ? item.url : "";
        if (!item || typeof item !== "object" || typeof item.id !== "string" || !rawPath) continue;
        try {
          const resolvedUrl = new URL(rawPath, DEFAULT_MANIFEST_INDEX_URL).toString();
          if (!isSafeManifestUrl(resolvedUrl)) continue;
          entries.push({ id: item.id, url: resolvedUrl, sha256: typeof item.sha256 === "string" ? item.sha256 : undefined });
        } catch {
          // Ignore malformed index entries
        }
      }
      this.officialIndexCache = { expiresAt: now + INDEX_CACHE_TTL_MS, value: entries };
      return entries;
    } catch {
      return [];
    }
  }

  private static async loadIsolatedProvider(cacheKey: string, expectedProviderId: string, url: string, opts: { allowUnverified: boolean; churchScoped?: boolean; sha256?: string }): Promise<IProvider | null> {
    if (typeof fetchProviderConfig !== "function") return null;
    if (!isSafeManifestUrl(url)) return null;

    const now = Date.now();
    const cached = this.providerCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.value;

    const existingInflight = this.inflight.get(cacheKey);
    if (existingInflight) return existingInflight;

    const promise = (async (): Promise<IProvider | null> => {
      try {
        // Always register: false so church-scoped or remote manifests never mutate the global process registry.
        const verify = opts.sha256
          ? (body: string, fetchedUrl: string) => {
            if (fetchedUrl !== url) return true;
            return crypto.createHash("sha256").update(body).digest("hex").toLowerCase() === opts.sha256!.toLowerCase();
          }
          : undefined;
        const loaded = await fetchProviderConfig(url, {
          verify,
          allowUnverified: !verify && opts.allowUnverified,
          register: false
        });
        if (!loaded || loaded.manifest.id !== expectedProviderId) {
          setBounded(this.providerCache, cacheKey, null, SETTING_CACHE_TTL_MS);
          return null;
        }
        if (!isSafeCloudManifest(loaded.manifest) || (opts.churchScoped && readsPlatformSecrets(loaded.manifest))) {
          setBounded(this.providerCache, cacheKey, null, PROVIDER_CACHE_TTL_MS);
          return null;
        }
        const provider = loaded.provider as unknown as IProvider;
        setBounded(this.providerCache, cacheKey, provider, PROVIDER_CACHE_TTL_MS);
        return provider;
      } catch (e) {
        console.warn(`[CustomProviderResolver] failed to load manifest for ${expectedProviderId}:`, e instanceof Error ? e.message : e);
        setBounded(this.providerCache, cacheKey, null, SETTING_CACHE_TTL_MS);
        return null;
      }
    })().finally(() => {
      this.inflight.delete(cacheKey);
    });

    this.inflight.set(cacheKey, promise);
    return promise;
  }

  /**
   * Resolves a provider by ID in order:
   * 1. Bundled built-in provider (fast path)
   * 2. Church-scoped custom provider saved in MembershipApi settings (`customContentProviders`)
   * 3. Official remote manifest index (`DEFAULT_MANIFEST_INDEX_URL`)
   */
  static async resolveProvider(churchId: string | null | undefined, providerId: string): Promise<IProvider | null> {
    if (!providerId) return null;

    const builtIn = getProvider(providerId);
    if (builtIn) return builtIn;

    if (typeof fetchProviderConfig !== "function") return null;

    if (churchId) {
      const entries = await this.loadChurchEntries(churchId);
      const match = entries.find((e) => e.id === providerId);
      if (match) {
        const provider = await this.loadIsolatedProvider(`church:${churchId}|${providerId}|${match.url}`, providerId, match.url, { allowUnverified: true, churchScoped: true });
        if (provider) return provider;
      }
    }

    const officialEntries = await this.loadOfficialIndexEntries();
    const officialMatch = officialEntries.find((e) => e.id === providerId);
    if (officialMatch) {
      return this.loadIsolatedProvider(`official:${providerId}|${officialMatch.url}`, providerId, officialMatch.url, {
        allowUnverified: false,
        sha256: officialMatch.sha256
      });
    }

    return null;
  }

  static async resolveProviderConfig(churchId: string | null | undefined, providerId: string): Promise<ContentProviderConfig | null> {
    if (!providerId) return null;

    const builtIn = getProviderConfig(providerId);
    if (builtIn) return builtIn;

    const provider = await this.resolveProvider(churchId, providerId);
    return provider?.config || null;
  }
}
