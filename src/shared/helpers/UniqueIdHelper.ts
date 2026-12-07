import crypto from "crypto";

export class UniqueIdHelper {
  static shortId(): string {
    return crypto.randomUUID().replace(/-/g, "").substring(0, 8);
  }

  static secret(): string {
    return crypto.randomBytes(32).toString("hex");
  }

  static uuid(): string {
    return crypto.randomUUID();
  }

  static timestampId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 8);
    return `${timestamp}${random}`;
  }

  static churchScopedId(_churchId: string): string {
    const id = this.shortId();
    // Church scoping handled at database level
    return id;
  }

  static isMissing(value: unknown): boolean {
    return value === undefined || value === null || value === "";
  }
}
