// One version of a church's customization pack. Each publish inserts a new row with version + 1.
export class ChurchCustomization {
  public id?: string;
  public churchId?: string;
  public packId?: string;
  public name?: string;
  public status?: string; // "draft" | "published" | "archived"
  public version?: number;
  public manifestJson?: string;
  public enabled?: boolean;
  public sort?: number;
  public updatedBy?: string | null;
  public updatedAt?: Date | null;
}
