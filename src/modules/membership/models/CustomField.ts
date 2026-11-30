// A custom field on any ChurchApps object (entityType), keyed by a stable slug (keyName).
// source: "ui" (Settings), "manifest" (a customization pack, packId) or "legacy" (copied from personFields).
export class CustomField {
  public id?: string;
  public churchId?: string;
  public entityType?: string;
  public keyName?: string;
  public name?: string;
  public fieldType?: string;
  public configJson?: string | null;
  public config?: Record<string, unknown> | null;
  public source?: string;
  public packId?: string | null;
  public archived?: boolean;
  public sort?: number;
}
