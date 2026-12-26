import type { AccessInfo } from "./types";

/**
 * Identifies the data scope currently visible to the browser.
 *
 * Expiry timestamps are deliberately excluded because they change while a
 * session is renewed without changing which library or share is visible.
 */
export function authScopeKey(
  role: AccessInfo["role"] | null | undefined,
  access: AccessInfo | null | undefined,
  profileId: string | null | undefined,
): string {
  return [
    profileId ?? "",
    role ?? "anonymous",
    access?.shareId ?? "",
    access?.allowOriginalDownload ? "originals" : "previews",
  ].join("\u0000");
}
