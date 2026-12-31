// Arrangement and sermon audio are served straight into an <audio> element (and sermon audio into the
// podcast feed), which never sends the JWT. They are already stored public-read on the default tier and
// shared "anyone: reader" by the BYOS providers.
const PUBLIC_CONTENT_TYPES = ["website", "arrangement", "sermon"];
// Image folders the Api writes under a church id (person photos, logos and user images,
// sermon and playlist thumbnails, gallery uploads). They are public-read on S3 as well.
const PUBLIC_CHURCH_FOLDERS = ["membership", "settings", "streamingLive", "gallery"];

// Staff-only records: never public, downloaded only through a signed link (see PersonFileStorage).
const PRIVATE_CONTENT_TYPES = ["person"];

// The contentType column compares case-, accent- and trailing-space-insensitively, so "Person" finds person rows.
export function isPrivateFile(file: { contentType?: string } | null | undefined): boolean {
  const contentType = (file?.contentType || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
  return PRIVATE_CONTENT_TYPES.includes(contentType);
}

// Files attached to form answers and chat messages. Only the form's or the chat's own routes may list, open or change
// them (see FormFileStorage and ChatFileRules).
const FORM_CONTENT_TYPES = ["formsubmission", "chatmessage"];

export function isFormFile(file: { contentType?: string } | null | undefined): boolean {
  const contentType = (file?.contentType || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
  return FORM_CONTENT_TYPES.includes(contentType);
}

export function isPublicFile(file: { contentType?: string } | null | undefined): boolean {
  return PUBLIC_CONTENT_TYPES.includes(file?.contentType || "");
}

export function isPublicDiskFilePath(urlPath: string): boolean {
  const raw = (urlPath || "").split("?")[0];
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { return false; }
  if (decoded.includes("..")) return false;
  const parts = decoded.split("/").filter(Boolean);
  if (parts[0] === "content") parts.shift();
  // The commons library is a public catalog; only its pending (unreviewed) submissions stay private.
  if (parts[0] === "commons") return parts.length > 1 && parts[1] !== "pending";
  if (parts[0] === "stockPhotos") return parts.length > 1;
  if (parts.length >= 3 && PUBLIC_CHURCH_FOLDERS.includes(parts[1])) return true;
  if (parts.length === 3 && parts[1] === "files") return true;
  if (parts.length === 5 && parts[1] === "files" && PUBLIC_CONTENT_TYPES.includes(parts[2])) return true;
  return false;
}
