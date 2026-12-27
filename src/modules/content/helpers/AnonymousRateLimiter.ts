import type express from "express";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";

export interface RateBucket { key: string; max: number }

interface SourceIpContext { identity?: { sourceIp?: string }; http?: { sourceIp?: string } }
// serverless-http attaches the API Gateway event to the request; express's types don't know about it.
type GatewayRequest = express.Request & { apiGateway?: { event?: { requestContext?: SourceIpContext } }; requestContext?: SourceIpContext };

// The membership loginAttempt repo, described locally because content may not import the membership module.
interface LoginAttemptStore {
  loadCount(attemptKey: string, windowSeconds: number): Promise<number>;
  increment(attemptKey: string, windowSeconds: number): Promise<void>;
}

// DB-backed (membership loginAttempts table) so the count survives across Lambda containers.
export class AnonymousRateLimiter {
  static windowSeconds = 60 * 60;

  // API Gateway appends the real source IP last, so the last X-Forwarded-For hop is the unforgeable one.
  static getClientIp(req: express.Request): string {
    const gatewayReq = req as GatewayRequest;
    const ctx: SourceIpContext = gatewayReq?.apiGateway?.event?.requestContext ?? gatewayReq?.requestContext;
    const sourceIp = ctx?.identity?.sourceIp || ctx?.http?.sourceIp;
    if (sourceIp) return sourceIp;
    const hops = ((req?.headers?.["x-forwarded-for"] as string) || "").split(",").map((h) => h.trim()).filter((h) => h.length > 0);
    if (hops.length > 0) return hops[hops.length - 1];
    return req?.socket?.remoteAddress || "";
  }

  static isLoopback(ip: string): boolean {
    const host = (ip || "").replace(/^::ffff:/i, "").split("%")[0];
    return !host || host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.");
  }

  static ipBucket(req: express.Request, scope: string, max: number): RateBucket | null {
    const ip = this.getClientIp(req);
    if (this.isLoopback(ip)) return null;
    return { key: `${scope}:ip|${ip.slice(0, 120)}`, max };
  }

  static keyBucket(scope: string, value: string, max: number): RateBucket | null {
    const v = (value || "").trim().toLowerCase();
    if (!v) return null;
    return { key: `${scope}:key|${v.slice(0, 120)}`, max };
  }

  /** Whether the bucket is already full, without counting this request. Fails open. */
  static async isFull(bucket: RateBucket | null, windowSeconds: number = this.windowSeconds): Promise<boolean> {
    if (!bucket) return false;
    try {
      const repo = (await RepoManager.getRepos<{ loginAttempt: LoginAttemptStore }>("membership")).loginAttempt;
      return await repo.loadCount(bucket.key, windowSeconds) >= bucket.max;
    } catch (e) {
      console.error("AnonymousRateLimiter.isFull failed:", e);
      return false;
    }
  }

  /** Counts this request against every bucket; false when any bucket was already full. Fails open. */
  static async consume(buckets: (RateBucket | null)[], windowSeconds: number = this.windowSeconds): Promise<boolean> {
    const active = buckets.filter((b): b is RateBucket => !!b);
    if (active.length === 0) return true;
    try {
      const repo = (await RepoManager.getRepos<{ loginAttempt: LoginAttemptStore }>("membership")).loginAttempt;
      for (const b of active) {
        if (await repo.loadCount(b.key, windowSeconds) >= b.max) return false;
      }
      for (const b of active) await repo.increment(b.key, windowSeconds);
      return true;
    } catch (e) {
      console.error("AnonymousRateLimiter.consume failed:", e);
      return true;
    }
  }
}
