import type { IStorageProvider, PresignedPostData, S3ObjectOptions } from "@churchapps/apihelper";
import type { StorageProviderRepo } from "../repositories/StorageProviderRepo.js";
import { StorageResolver } from "./StorageResolver.js";

// Files attached to form answers ("File Upload" questions, rules in shared/helpers/FormFileRules). They live only in a
// church's own Google Drive, Dropbox or OneDrive, never on the ChurchApps default store and never on S3-compatible storage
// (which needs a public-read bucket). They are never shared publicly; staff who manage the form open them through a link
// minted on demand.
export const FORM_FILE_PROVIDERS = ["googledrive", "dropbox", "onedrive"];

// origin = the site the browser will upload from. Only Google Drive needs it.
export interface UploadUrlOptions extends S3ObjectOptions { origin?: string }

// The provider methods form files need, on top of IStorageProvider. Only the three connected-storage providers implement them.
export interface PrivateUploadProvider extends IStorageProvider {
  getPrivateUploadUrl(key: string, contentType: string, size: number, options?: UploadUrlOptions): Promise<PresignedPostData | null>;
  getPrivateFileInfo(key: string): Promise<{ externalId: string; size: number } | null>;
  readStart(externalId: string, bytes: number): Promise<Buffer>;
  getPrivateOpenUrl(externalId: string): Promise<string | null>;
}

export class FormFileStorage {
  // The church's storage when it can hold form files, else null.
  static async resolve(storageProviderRepo: StorageProviderRepo, churchId: string): Promise<{ name: string; provider: PrivateUploadProvider } | null> {
    const storage = await StorageResolver.forChurch(storageProviderRepo, churchId);
    if (!FORM_FILE_PROVIDERS.includes(storage.name)) return null;
    return { name: storage.name, provider: storage.provider as PrivateUploadProvider };
  }
}
